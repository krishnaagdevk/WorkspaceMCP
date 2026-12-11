import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ContextEngine } from "./contextEngine.js";
import { buildHandoffPrompt } from "./handoffPrompt.js";

describe("ContextEngine & buildHandoffPrompt", () => {
  it("persists context, decisions, and recent file touches across instances", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-ctx-"));
    const workspaceRoot = path.join(dir, "my-app");
    const storageDir = path.join(dir, "storage");
    try {
      const engine1 = new ContextEngine(storageDir, true, () => [workspaceRoot]);
      await engine1.updateContext(
        {
          projectSummary: "Auth service",
          currentObjective: "Add OAuth PKCE",
          activeTask: "Wire token refresh",
          taskStatus: "in_progress",
          todos: ["Add refresh tests"],
        },
        "Claude",
      );
      await engine1.addDecision(
        { title: "Use PKCE S256", reason: "Required for public clients" },
        "Claude",
      );
      engine1.recordFileTouch("src/auth/oauth.ts", "edit_file", "Claude");
      engine1.recordFileTouch("src/auth/token.ts", "write_file", "Claude");
      engine1.recordFileTouch("src/auth/oauth.ts", "edit_file", "Claude");
      await engine1.flush();

      const engine2 = new ContextEngine(storageDir, true, () => [workspaceRoot]);
      const loaded = await engine2.getContext();
      assert.equal(loaded.currentObjective, "Add OAuth PKCE");
      assert.equal(loaded.activeTask, "Wire token refresh");
      assert.equal(loaded.decisions.length, 1);
      assert.equal(loaded.decisions[0].title, "Use PKCE S256");
      assert.deepEqual(
        loaded.recentFiles?.map((f) => f.path),
        ["src/auth/oauth.ts", "src/auth/token.ts"],
      );

      const prompt = buildHandoffPrompt(loaded, {
        gitBranch: "feat/oauth",
        gitStatus: "M src/auth/oauth.ts",
      });
      assert.ok(prompt.includes("# Project Handoff: my-app"));
      assert.ok(prompt.includes("Add OAuth PKCE"));
      assert.ok(prompt.includes("Wire token refresh [in_progress]"));
      assert.ok(prompt.includes("Use PKCE S256"));
      assert.ok(prompt.includes("`src/auth/oauth.ts` via `edit_file` (Claude)"));
      assert.ok(prompt.includes("feat/oauth"));

      const cleared = await engine2.clearContext();
      assert.equal(cleared.decisions.length, 0);
      assert.equal(cleared.recentFiles?.length ?? 0, 0);

      // Incremental todosAdd / todosDone + secret redaction
      await engine2.updateContext(
        {
          projectSummary: "Token sk-1234567890abcdefghijklmno should redact",
          todosAdd: ["Task A", "Task B"],
        },
        "Gemini",
      );
      const afterDone = await engine2.updateContext({ todosDone: ["task a"] }, "Gemini");
      assert.deepEqual(afterDone.todos, ["Task B"]);
      assert.ok(!afterDone.projectSummary?.includes("sk-1234567890abcdefghijklmno"));

      // Corrupt JSON recovery
      const contextDir = path.join(storageDir, "context");
      const files = await fs.readdir(contextDir);
      await fs.writeFile(path.join(contextDir, files[0]), "{corrupt json", "utf8");
      const recovered = await engine2.getContext();
      assert.deepEqual(recovered.todos, []);

      // Check gate recording
      engine2.recordCheckResult(true, "abc123");
      await engine2.flush();
      const withCheck = await engine2.getContext();
      assert.equal(withCheck.lastCheck?.success, true);
      assert.equal(withCheck.lastCheck?.gitHead, "abc123");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("supports v1 migration, revision conflicts, corrupt JSON backup, and budgeted query", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-ctx-v2-"));
    try {
      let corruptNotified = false;
      const engine = new ContextEngine(
        dir,
        true,
        () => [dir],
        () => {
          corruptNotified = true;
        },
      );
      const id = engine.projectId();
      const storeDir = path.join(dir, "context");
      await fs.mkdir(storeDir, { recursive: true });
      const file = path.join(storeDir, `${id}.json`);

      // Write a v1 context file (no revision, decisions without tags/status)
      await fs.writeFile(
        file,
        JSON.stringify({
          projectId: id,
          workspaceRoots: [dir],
          projectSummary: "Legacy v1 summary",
          decisions: [{ id: "d1", title: "Use SQLite", date: "2026-01-01" }],
          importantFiles: [],
          knownIssues: [],
          todos: ["t1"],
          lastUpdated: "2026-01-01T00:00:00Z",
          history: [],
        }),
      );

      const loaded = await engine.getContext();
      assert.equal(loaded.revision, 1);
      assert.equal(loaded.projectSummary, "Legacy v1 summary");
      assert.equal(loaded.decisions[0]?.status, "accepted");
      assert.deepEqual(loaded.decisions[0]?.tags, []);

      // Update with expectedRevision: 1 succeeds and bumps to 2, creating .v1-backup
      const updated = await engine.updateContext(
        { expectedRevision: 1, activeTask: "T1" },
        "Claude",
      );
      assert.equal(updated.revision, 2);
      await fs.access(`${file}.v1-backup`);

      // Stale expectedRevision: 1 throws CONTEXT_CONFLICT
      await assert.rejects(
        () => engine.updateContext({ expectedRevision: 1, activeTask: "T2" }, "Gemini"),
        (err: unknown) =>
          err instanceof Error &&
          "code" in err &&
          (err as { code: string }).code === "CONTEXT_CONFLICT",
      );

      // Decision tags & supersedes
      await engine.addDecision({ title: "Use Postgres", tags: ["db"], supersedes: "d1" }, "Claude");
      const afterDec = await engine.getContext();
      assert.equal(afterDec.decisions.find((d) => d.id === "d1")?.status, "superseded");
      assert.equal(afterDec.decisions.find((d) => d.title === "Use Postgres")?.status, "accepted");

      // Query under 4000 chars
      const qRes = await engine.queryContext({ tags: ["db"] });
      assert.ok(JSON.stringify(qRes).length < 4000);
      assert.equal((qRes.decisions as Array<{ title: string }>).length, 1);

      // Corrupt JSON creates .corrupt-* backup and notifies
      await fs.writeFile(file, "{broken json", "utf8");
      const fresh = await engine.getContext();
      assert.equal(corruptNotified, true);
      assert.equal(fresh.revision, 0);
      const files = await fs.readdir(storeDir);
      assert.ok(files.some((f) => f.includes(".corrupt-")));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
