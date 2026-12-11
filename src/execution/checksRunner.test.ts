import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { detectChecks } from "./checkDetector.js";
import { executeChecks } from "./checksRunner.js";

test("LB-P2-T02: detects type-check, tsc, test:unit and .workspacemcp/checks.json overrides", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-checks-"));
  try {
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "demo",
        scripts: {
          "type-check": "tsc --noEmit",
          "test:unit": "node --test",
        },
      }),
    );
    const detected = await detectChecks(dir);
    assert.equal(detected.checks[0]?.name, "typecheck");
    assert.equal(detected.checks[0]?.command, "npm run type-check");
    assert.equal(detected.checks[1]?.name, "test");
    assert.equal(detected.checks[1]?.command, "npm run test:unit");

    await fs.mkdir(path.join(dir, ".workspacemcp"), { recursive: true });
    await fs.writeFile(
      path.join(dir, ".workspacemcp", "checks.json"),
      JSON.stringify({ typecheck: "npx tsc -p tsconfig.json" }),
    );
    const overridden = await detectChecks(dir);
    assert.equal(overridden.checks[0]?.command, "npx tsc -p tsconfig.json");
    assert.equal(overridden.checks[0]?.source, ".workspacemcp/checks.json");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("LB-P2-T02: passing output is under 600 chars and failing output with file/line is under 4000 chars", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-checks-run-"));
  try {
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "demo",
        scripts: { typecheck: "tsc", test: "node --test" },
      }),
    );
    await fs.writeFile(path.join(dir, "index.ts"), "export const a = 1;\n");

    const passRes = await executeChecks({
      root: dir,
      cwd: dir,
      runner: async (cmd, cwd) => ({
        command: cmd,
        cwd,
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        timedOut: false,
        cancelled: false,
        durationMs: 12,
        success: true,
        stdoutTruncated: false,
        stderrTruncated: false,
        error: null,
      }),
    });
    assert.equal(passRes.allPassed, true);
    assert.equal(passRes.files_changed_since_last_run, true);
    assert.ok(
      JSON.stringify(passRes).length < 600,
      `Pass output too large: ${JSON.stringify(passRes).length}`,
    );

    // Second run with no file changes
    const failLines = Array.from(
      { length: 15 },
      (_, i) => `src/f${i}.ts(${i + 1},3): error TS2322: Bad type`,
    ).join("\n");
    const failRes = await executeChecks({
      root: dir,
      cwd: dir,
      runner: async (cmd, cwd) => ({
        command: cmd,
        cwd,
        exitCode: cmd.includes("typecheck") ? 1 : 0,
        stdout: cmd.includes("typecheck") ? failLines : "ok",
        stderr: "",
        timedOut: false,
        cancelled: false,
        durationMs: 25,
        success: !cmd.includes("typecheck"),
        stdoutTruncated: false,
        stderrTruncated: false,
        error: null,
      }),
    });
    assert.equal(failRes.status, "failed");
    assert.equal(failRes.files_changed_since_last_run, false);
    assert.equal(failRes.failures_total, 15);
    assert.equal(failRes.budget.failures_returned, 10);
    assert.ok(JSON.stringify(failRes).length < 4000);
    assert.equal(failRes.stages[0]?.failures?.[0]?.file, "src/f0.ts");
    assert.equal(failRes.stages[0]?.failures?.[0]?.line, 1);

    // only: "failed" reruns only typecheck
    const ran: string[] = [];
    await executeChecks({
      root: dir,
      cwd: dir,
      only: "failed",
      runner: async (cmd, cwd) => {
        ran.push(cmd);
        return {
          command: cmd,
          cwd,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          timedOut: false,
          cancelled: false,
          durationMs: 5,
          success: true,
          stdoutTruncated: false,
          stderrTruncated: false,
          error: null,
        };
      },
    });
    assert.deepEqual(ran, ["npm run typecheck"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
