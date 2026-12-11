import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FileRevision } from "./fileHistory.js";
import { computeNetChanges } from "./sessionReview.js";

let seq = 0;
function rev(
  path: string,
  beforeHash: string | null,
  afterHash: string | null,
  extra: Partial<FileRevision> = {},
): FileRevision {
  seq++;
  return {
    id: `r${seq}`,
    seq,
    path,
    tool: "edit_file",
    client: "Claude",
    timestamp: 1000 + seq,
    beforeHash,
    afterHash,
    stats: { added: 1, removed: 0 },
    hunks: [],
    ...extra,
  };
}

describe("computeNetChanges", () => {
  it("collapses several edits of one file into first-before to last-after", () => {
    const list = [rev("a.ts", "h0", "h1"), rev("a.ts", "h1", "h2", { tool: "apply_patch" })];
    const [change] = computeNetChanges(list);
    assert.equal(change.beforeHash, "h0");
    assert.equal(change.afterHash, "h2");
    assert.equal(change.revisions, 2);
    assert.deepEqual(change.tools.sort(), ["apply_patch", "edit_file"]);
    assert.equal(change.kind, "modified");
  });

  it("drops files whose edits cancel out", () => {
    assert.equal(computeNetChanges([rev("b.ts", "h0", "h1"), rev("b.ts", "h1", "h0")]).length, 0);
  });

  it("classifies added and deleted files", () => {
    const changes = computeNetChanges([rev("new.ts", null, "n1"), rev("old.ts", "o1", null)]);
    assert.equal(changes.find((c) => c.path === "new.ts")?.kind, "added");
    assert.equal(changes.find((c) => c.path === "old.ts")?.kind, "deleted");
  });

  it("ignores revisions at or before the accepted baseline", () => {
    const first = rev("c.ts", "h0", "h1");
    const second = rev("c.ts", "h1", "h2");
    const [change] = computeNetChanges([first, second], first.seq);
    assert.equal(change.beforeHash, "h1");
    assert.equal(change.revisions, 1);
    assert.equal(computeNetChanges([first, second], second.seq).length, 0);
  });
});
