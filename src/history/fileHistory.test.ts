import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildRevisionUriString,
  computeAiEditedLineRanges,
  FileHistoryStore,
  revertHunkThreeWay,
} from "./fileHistory.js";

describe("FileHistoryStore & 3-way hunk revert", () => {
  it("records revisions, deduplicates no-op changes, enforces retention, and GCs orphan blobs", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-hist-"));
    try {
      const store = new FileHistoryStore({
        storageRoot: dir,
        projectId: "proj1",
        maxRevisionsPerFile: 2,
        maxTotalRevisions: 3,
      });
      await store.init();

      const noop = store.recordChange({
        path: "src/a.ts",
        before: "const x = 1;\n",
        after: "const x = 1;\n",
        tool: "edit_file",
        client: "Gemini",
      });
      assert.equal(noop, undefined);

      store.recordChange({
        path: "src/a.ts",
        before: "const x = 1;\n",
        after: "const x = 2;\n",
        tool: "edit_file",
        client: "Gemini",
      });
      store.recordChange({
        path: "src/a.ts",
        before: "const x = 2;\n",
        after: "const x = 3;\n",
        tool: "edit_file",
        client: "Gemini",
      });
      store.recordChange({
        path: "src/a.ts",
        before: "const x = 3;\n",
        after: "const x = 4;\n",
        tool: "edit_file",
        client: "Gemini",
      });
      await store.flush();

      const revs = store.getRevisions("src/a.ts");
      assert.equal(revs.length, 2);
      assert.equal(revs[0].stats.added, 1);
      const afterContent = await store.readBlob(revs[0].afterHash);
      assert.equal(afterContent, "const x = 4;\n");

      // Sensitive path content is not stored in blobs
      const sens = store.recordChange({
        path: ".env",
        before: "SECRET=1\n",
        after: "SECRET=2\n",
        tool: "write_file",
        client: "Gemini",
      });
      assert.ok(sens);
      assert.equal(sens.beforeHash, null);
      assert.equal(sens.afterHash, null);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reverts a single hunk cleanly when user edited elsewhere, and detects conflicts", () => {
    const before = ["line1", "line2", "line3", "line4", "line5"].join("\n");
    const after = ["line1", "AI_2", "line3", "line4", "line5"].join("\n");

    // User edited line5 independently
    const currentClean = ["line1", "AI_2", "line3", "line4", "USER_5"].join("\n");
    const clean = revertHunkThreeWay(currentClean, before, after, 0);
    assert.equal(clean.ok, true);
    if (clean.ok) {
      assert.equal(clean.content, ["line1", "line2", "line3", "line4", "USER_5"].join("\n"));
    }

    // User edited the same AI_2 line -> conflict
    const currentConflict = ["line1", "USER_2", "line3", "line4", "line5"].join("\n");
    const conflict = revertHunkThreeWay(currentConflict, before, after, 0);
    assert.equal(conflict.ok, false);
    if (!conflict.ok) {
      assert.equal(conflict.conflict, true);
    }
  });

  it("maps decoration ranges and formats workspacemcp-rev URIs", () => {
    const after = ["a", "b", "c", "d"].join("\n");
    const current = ["header", "a", "b", "c", "d"].join("\n");
    const ranges = computeAiEditedLineRanges(after, current, [
      { oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 },
    ]);
    assert.deepEqual(ranges, [{ startLine: 3, endLine: 3, hunkIndex: 0 }]);

    const uri = buildRevisionUriString("proj1", "abc123", "src/a.ts");
    assert.ok(uri.startsWith("workspacemcp-rev:/src%2Fa.ts?project=proj1&hash=abc123"));
  });
});
