import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildBudgetInfo,
  clampMaxChars,
  sliceGitDiffByFiles,
  sliceHeadTailChars,
  slicePagedChars,
} from "./budget.js";

describe("budget helpers", () => {
  it("clamps max_chars to 64,000 and builds budget info", () => {
    assert.equal(clampMaxChars(undefined, 8000), 8000);
    assert.equal(clampMaxChars(200_000, 8000), 64_000);
    const b = buildBudgetInfo({ usedChars: 400, limitChars: 8000, truncated: false });
    assert.equal(b.approx_tokens, 100);
    assert.equal(b.truncated, false);
  });

  it("preserves head and tail when command output exceeds limit", () => {
    const big = "HEAD_" + "x".repeat(10_000) + "_TAIL";
    const res = sliceHeadTailChars(big, 1000);
    assert.equal(res.truncated, true);
    assert.ok(res.text.startsWith("HEAD_"));
    assert.ok(res.text.endsWith("_TAIL"));
    assert.ok(res.text.length <= 1050);
  });

  it("pages through large multi-file git diffs without gaps", () => {
    const files = Array.from(
      { length: 10 },
      (_, i) => `diff --git a/src/f${i}.ts b/src/f${i}.ts\n+line_${i}_${"a".repeat(400)}\n`,
    );
    const fullDiff = files.join("");

    const seen: string[] = [];
    let offset = 0;
    while (true) {
      const page = sliceGitDiffByFiles(fullDiff, offset, 2000);
      for (let i = 0; i < 10; i++) {
        if (page.text.includes(`+line_${i}_`)) {
          seen.push(`f${i}`);
        }
      }
      if (!page.truncated || page.nextOffset === undefined) {
        break;
      }
      offset = page.nextOffset;
    }
    assert.equal(seen.length, 10);
  });

  it("pages raw text with slicePagedChars", () => {
    const text = "0123456789";
    const p1 = slicePagedChars(text, 0, 4);
    assert.equal(p1.text, "0123");
    assert.equal(p1.nextOffset, 4);
    const p2 = slicePagedChars(text, p1.nextOffset!, 10);
    assert.equal(p2.text, "456789");
    assert.equal(p2.truncated, false);
  });
});
