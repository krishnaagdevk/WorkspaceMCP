import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  applyInsertLines,
  applyPatchHunks,
  applyPatchHunksDetailed,
  applyReplaceRange,
  applySurgicalEdit,
  EditHistoryStore,
  parseBeginPatch,
} from "./editing.js";
import { WorkspaceFilesystem } from "./filesystem.js";
import { captureDirectorySnapshot, revertEditBatch } from "./undoExecutor.js";
import { contentSha256 } from "../filesystem/contentHash.js";

describe("applySurgicalEdit", () => {
  it("replaces a unique exact match", () => {
    const res = applySurgicalEdit("const a = 1;\nconst b = 2;\n", "const a = 1;", "const a = 10;");
    assert.equal(res.newContent, "const a = 10;\nconst b = 2;\n");
    assert.equal(res.replacements, 1);
  });

  it("rejects ambiguous matches unless replaceAll is true", () => {
    assert.throws(
      () => applySurgicalEdit("foo\nbar\nfoo\n", "foo", "baz", false),
      /matched 2 locations/,
    );
    const res = applySurgicalEdit("foo\nbar\nfoo\n", "foo", "baz", true);
    assert.equal(res.newContent, "baz\nbar\nbaz\n");
    assert.equal(res.replacements, 2);
  });

  it("falls back to line-trimmed match when indentation drifts", () => {
    const res = applySurgicalEdit(
      "  function hi() {\n    return 1;\n  }\n",
      "function hi() {\nreturn 1;\n}",
      "  function hi() {\n    return 2;\n  }",
    );
    assert.equal(res.newContent, "  function hi() {\n    return 2;\n  }\n");
  });

  it("includes closest candidate line numbers when old_string is not found", () => {
    assert.throws(
      () =>
        applySurgicalEdit(
          "line1\nfunction targetFn() {\n  return 1;\n}\n",
          "function targetFn() {\n  return 999;\n}",
          "noop",
        ),
      /Closest window \(lines 2-4\)/,
    );
  });
});

describe("parseBeginPatch & applyPatchHunks", () => {
  it("parses and applies update, add, and delete directives", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ export function sum",
      " export function sum(a: number, b: number) {",
      "-  return a - b;",
      "+  return a + b;",
      " }",
      "*** Add File: src/b.ts",
      "+export const ok = true;",
      "*** Delete File: src/old.ts",
      "*** End Patch",
    ].join("\n");

    const ops = parseBeginPatch(patch);
    assert.equal(ops.length, 3);
    assert.equal(ops[0].type, "update");
    assert.equal(ops[1].type, "add");
    assert.equal(ops[2].type, "delete");

    if (ops[0].type === "update") {
      const updated = applyPatchHunks(
        "export function sum(a: number, b: number) {\n  return a - b;\n}\n",
        ops[0].hunks,
      );
      assert.equal(updated, "export function sum(a: number, b: number) {\n  return a + b;\n}\n");
    }
  });

  it("parses *** Move to: directive on update operations", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/oldName.ts",
      "*** Move to: src/nested/newName.ts",
      "@@",
      "-export const x = 1;",
      "+export const x = 2;",
      "*** End Patch",
    ].join("\n");

    const ops = parseBeginPatch(patch);
    assert.equal(ops.length, 1);
    assert.equal(ops[0].type, "update");
    if (ops[0].type === "update") {
      assert.equal(ops[0].path, "src/oldName.ts");
      assert.equal(ops[0].moveTo, "src/nested/newName.ts");
      const updated = applyPatchHunks("export const x = 1;\n", ops[0].hunks);
      assert.equal(updated, "export const x = 2;\n");
    }
  });
});

describe("EditHistoryStore", () => {
  it("pops latest or path-specific snapshots and notifies listeners", () => {
    const store = new EditHistoryStore();
    let changes = 0;
    const sub = store.onDidChange(() => changes++);
    store.record({
      path: "a.ts",
      previousContent: "1",
      existed: true,
      tool: "edit_file",
      timestamp: 1,
    });
    store.record({
      path: "b.ts",
      previousContent: "2",
      existed: true,
      tool: "edit_file",
      timestamp: 2,
    });

    assert.equal(store.size, 2);
    assert.equal(store.peekLatest()?.path, "b.ts");

    const poppedA = store.popLatest("a.ts");
    assert.equal(poppedA?.previousContent, "1");
    const poppedB = store.popLatest();
    assert.equal(poppedB?.path, "b.ts");
    assert.equal(store.size, 0);
    assert.equal(changes, 4);
    sub.dispose();
  });

  it("pops an entire batchId together and persists across reloads", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-history-"));
    const storageFile = path.join(dir, "edit-history.json");
    try {
      const store1 = new EditHistoryStore(30, storageFile);
      store1.record({
        path: "single.ts",
        previousContent: "0",
        existed: true,
        tool: "edit_file",
        timestamp: 1,
      });
      store1.recordBatch([
        {
          path: "a.ts",
          previousContent: "a0",
          existed: true,
          tool: "apply_patch",
          timestamp: 2,
          batchId: "b1",
        },
        {
          path: "b.ts",
          previousContent: null,
          existed: false,
          tool: "apply_patch",
          timestamp: 2,
          batchId: "b1",
        },
      ]);
      await store1.flushPersistence();

      const store2 = new EditHistoryStore(30, storageFile);
      assert.equal(store2.size, 3);

      const batch = store2.popLatestBatch();
      assert.equal(batch.length, 2);
      assert.deepEqual(
        batch.map((s) => s.path),
        ["b.ts", "a.ts"],
      );
      assert.equal(store2.size, 1);
      await store2.flushPersistence();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("captures directory snapshots for undo", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-dir-snap-"));
    try {
      await fs.mkdir(path.join(dir, "pkg", "nested"), { recursive: true });
      await fs.writeFile(path.join(dir, "pkg", "a.txt"), "hello", "utf8");
      await fs.writeFile(path.join(dir, "pkg", "nested", "b.bin"), Buffer.from([1, 2, 3]));

      const fsApi = await WorkspaceFilesystem.create(dir);
      const snap = await captureDirectorySnapshot(fsApi, "pkg");
      assert.ok(snap);
      assert.deepEqual(snap.deletedDirectories.sort(), ["pkg", "pkg/nested"]);
      assert.equal(snap.deletedFiles.length, 2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("supports redo stack, persistence, and clears redo on new edit", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-redo-"));
    const storageFile = path.join(dir, "edit-history.json");
    try {
      const store1 = new EditHistoryStore(30, storageFile);
      store1.record({
        path: "a.ts",
        previousContent: "v1",
        existed: true,
        tool: "edit_file",
        timestamp: 1,
      });
      const undone = store1.popLatestBatch();
      assert.equal(undone.length, 1);

      store1.pushRedoBatch([
        { path: "a.ts", previousContent: "v2", existed: true, tool: "edit_file", timestamp: 2 },
      ]);
      await store1.flushPersistence();

      const store2 = new EditHistoryStore(30, storageFile);
      assert.equal(store2.size, 0);
      assert.equal(store2.redoSize, 1);
      assert.equal(store2.peekLatestRedo()?.previousContent, "v2");

      const redone = store2.popLatestRedoBatch();
      assert.equal(redone.length, 1);
      assert.equal(store2.redoSize, 0);

      // New edit clears any pending redo entries
      store2.pushRedoBatch([
        { path: "a.ts", previousContent: "v2", existed: true, tool: "edit_file", timestamp: 3 },
      ]);
      assert.equal(store2.redoSize, 1);
      store2.record({
        path: "b.ts",
        previousContent: "x",
        existed: true,
        tool: "edit_file",
        timestamp: 4,
      });
      assert.equal(store2.redoSize, 0);
      await store2.flushPersistence();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("hash-guards undo and restores binary snapshots accurately", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-undo-guard-"));
    try {
      const fsApi = await WorkspaceFilesystem.create(dir);
      const mockSecurity = {
        resolvePath: async (p: string) => ({ fs: fsApi, relativePath: p, displayPath: p }),
      } as never;

      // 1. Hash guard rejects manual post-AI edits
      await fs.writeFile(path.join(dir, "code.ts"), "manual edit", "utf8");
      await assert.rejects(
        () =>
          revertEditBatch(mockSecurity, [
            {
              path: "code.ts",
              previousContent: "before",
              expectedHashAfter: contentSha256("ai edit"),
              existed: true,
              tool: "edit_file",
              timestamp: 1,
            },
          ]),
        /modified after the AI edit/,
      );

      // 2. Binary snapshot restore preserves exact bytes
      const bin = Buffer.from([0x00, 0xfe, 0x01, 0x99, 0x00, 0x42]);
      const { inverseSnapshots } = await revertEditBatch(mockSecurity, [
        {
          path: "deleted.bin",
          previousContent: null,
          previousContentBase64: bin.toString("base64"),
          existed: true,
          tool: "delete_file",
          timestamp: 2,
        },
      ]);
      const restored = await fs.readFile(path.join(dir, "deleted.bin"));
      assert.deepEqual(restored, bin);
      assert.equal(inverseSnapshots.length, 1);
      assert.equal(inverseSnapshots[0].existed, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("evicts oldest snapshots when total byte budget is exceeded", () => {
    const store = new EditHistoryStore(30, undefined, 500);
    store.record({
      path: "a.ts",
      previousContent: "x".repeat(250),
      existed: true,
      tool: "edit_file",
      timestamp: 1,
    });
    store.record({
      path: "b.ts",
      previousContent: "y".repeat(250),
      existed: true,
      tool: "edit_file",
      timestamp: 2,
    });
    assert.equal(store.size, 1);
    assert.equal(store.peekLatest()?.path, "b.ts");
  });
});

describe("hardened editing & patch safety", () => {
  it("strips read_file line-number prefixes and retries edit_file", () => {
    const src = "const a = 1;\nconst b = 2;\n";
    const res = applySurgicalEdit(
      src,
      "1: const a = 1;\n2: const b = 2;",
      "1: const a = 10;\n2: const b = 2;",
    );
    assert.equal(res.prefixesStripped, true);
    assert.equal(res.newContent, "const a = 10;\nconst b = 2;\n");
  });

  it("handles CRLF, empty old_string, identical old/new, and mismatch window hint", () => {
    assert.throws(() => applySurgicalEdit("a\n", "", "b"), /must not be empty/);
    assert.throws(() => applySurgicalEdit("a\n", "a", "a"), /must be different/);

    const crlf = "line1\r\nline2\r\nline3\r\n";
    const edited = applySurgicalEdit(crlf, "line2", "LINE2");
    assert.equal(edited.newContent, "line1\r\nLINE2\r\nline3\r\n");

    assert.throws(
      () => applySurgicalEdit("alpha\nbeta\ngamma\n", "alpha\nWRONG\ngamma", "x"),
      /Closest window \(lines 1-3\)/,
    );
  });

  it("hardens applyPatchHunks against multiple matches, unicode/eol, and + only hunks", () => {
    // Multiple matches throw with line numbers
    assert.throws(
      () =>
        applyPatchHunks("dup\na\ndup\nb\n", [
          {
            lines: [
              { kind: "-", text: "dup" },
              { kind: "+", text: "x" },
            ],
          },
        ]),
      /matched multiple locations/,
    );

    // Pure-addition hunk without contextHeader throws
    assert.throws(
      () => applyPatchHunks("a\n", [{ lines: [{ kind: "+", text: "b" }] }]),
      /requires an @@ contextHeader/,
    );

    // Unicode normalization + trailing newline preservation
    const res = applyPatchHunksDetailed("const s = \u201Chello\u201D;\r\n", [
      {
        lines: [
          { kind: "-", text: 'const s = "hello";' },
          { kind: "+", text: 'const s = "world";' },
        ],
      },
    ]);
    assert.deepEqual(res.matchLevels, ["unicode"]);
    assert.equal(res.content, 'const s = "world";\r\n');

    // Add File preserves trailing newline
    const ops = parseBeginPatch(
      "*** Begin Patch\n*** Add File: foo.ts\n+export const x = 1;\n*** End Patch",
    );
    assert.equal(ops[0].type, "add");
    if (ops[0].type === "add") {
      assert.equal(ops[0].content, "export const x = 1;\n");
    }
  });

  it("supports applyInsertLines and applyReplaceRange with mismatch checks and CRLF", () => {
    const ins = applyInsertLines("a\r\nb\r\n", 1, "inserted");
    assert.equal(ins.newContent, "a\r\ninserted\r\nb\r\n");

    const rep = applyReplaceRange("a\nb\nc\n", 2, 2, "B", "b");
    assert.equal(rep.newContent, "a\nB\nc\n");

    assert.throws(
      () => applyReplaceRange("a\nb\nc\n", 2, 2, "B", "wrong"),
      /expected_old_text did not match/,
    );
  });
});
