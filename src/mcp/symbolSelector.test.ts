import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { selectSymbolForReplacement, type FlatSymbolEntry } from "./symbolSelector.js";

describe("selectSymbolForReplacement", () => {
  const symbols: FlatSymbolEntry[] = [
    { name: "Foo", kind: "Class", startLine: 1, startCharacter: 1, endLine: 20, endCharacter: 1 },
    {
      name: "run",
      kind: "Method",
      containerName: "Foo",
      startLine: 5,
      startCharacter: 3,
      endLine: 10,
      endCharacter: 3,
    },
    {
      name: "run",
      kind: "Function",
      startLine: 25,
      startCharacter: 1,
      endLine: 30,
      endCharacter: 1,
    },
  ];

  it("selects unique symbol by exact name and kind", () => {
    const res = selectSymbolForReplacement(symbols, "Foo");
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.symbol.startLine, 1);
    }

    const byKind = selectSymbolForReplacement(symbols, "run", "Function");
    assert.equal(byKind.ok, true);
    if (byKind.ok) {
      assert.equal(byKind.symbol.startLine, 25);
    }
  });

  it("fails with candidate list on ambiguous or missing symbol", () => {
    const amb = selectSymbolForReplacement(symbols, "run");
    assert.equal(amb.ok, false);
    if (!amb.ok) {
      assert.match(amb.error, /matched 2 symbols/);
      assert.match(amb.error, /L5-10/);
    }

    const missing = selectSymbolForReplacement(symbols, "Fo");
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.match(missing.error, /Candidates:/);
      assert.match(missing.error, /Foo/);
    }
  });
});
