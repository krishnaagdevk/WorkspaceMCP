import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildReadRequiredError, ReadTracker } from "./readTracker.js";

describe("ReadTracker", () => {
  it("returns never_read, ok, and stale appropriately", () => {
    const tracker = new ReadTracker(10);
    assert.equal(tracker.check("src/a.ts", "h1"), "never_read");

    tracker.recordRead("src/a.ts", "h1");
    assert.equal(tracker.check("src/a.ts", "h1"), "ok");
    assert.equal(tracker.check("src/a.ts", "h2"), "stale");
  });

  it("evicts least recently used entries at maxEntries", () => {
    const tracker = new ReadTracker(2);
    tracker.recordRead("a.ts", "ha");
    tracker.recordRead("b.ts", "hb");
    // Touch a.ts so b.ts is LRU
    assert.equal(tracker.check("a.ts", "ha"), "ok");

    tracker.recordRead("c.ts", "hc");
    assert.equal(tracker.size, 2);
    assert.equal(tracker.check("a.ts", "ha"), "ok");
    assert.equal(tracker.check("b.ts", "hb"), "never_read");
    assert.equal(tracker.check("c.ts", "hc"), "ok");
  });

  it("builds recovery error with sha256 and no file content preview", () => {
    const err = buildReadRequiredError("src/x.ts", "stale", "line1\nline2", "abc123");
    assert.equal(err.code, "READ_REQUIRED");
    assert.match(err.message, /sha256: abc123/);
    assert.doesNotMatch(err.message, /line1/);
    assert.doesNotMatch(err.message, /line2/);
  });
});
