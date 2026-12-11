import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseStructuredFailures } from "./testParsers.js";

describe("parseStructuredFailures", () => {
  it("parses tsc, node:test, jest, pytest, go test, and cargo test failures", () => {
    const tscOut = `src/app.ts(12,5): error TS2322: Type 'number' is not assignable to type 'string'.`;
    const tsc = parseStructuredFailures(tscOut, "");
    assert.equal(tsc.length, 1);
    assert.equal(tsc[0].file, "src/app.ts");
    assert.equal(tsc[0].line, 12);
    assert.equal(tsc[0].column, 5);

    const nodeOut = `✖ adds numbers (2.1ms)\n  AssertionError: expected 4`;
    const nodeRes = parseStructuredFailures(nodeOut, "");
    assert.equal(nodeRes[0].test, "adds numbers");

    const jestOut = `  ● Math › adds\n    Expected: 4\n    Received: 5\n      at Object.<anonymous> (src/math.test.ts:10:5)`;
    const jestRes = parseStructuredFailures(jestOut, "");
    assert.equal(jestRes[0].file, "src/math.test.ts");
    assert.equal(jestRes[0].expected, "4");
    assert.equal(jestRes[0].actual, "5");

    const pyOut = `FAILED tests/test_math.py::test_add - assert 1 == 2`;
    const pyRes = parseStructuredFailures(pyOut, "");
    assert.equal(pyRes[0].file, "tests/test_math.py");
    assert.equal(pyRes[0].test, "test_add");

    const goOut = `--- FAIL: TestAdd (0.00s)\n    math_test.go:14: got 3, want 4`;
    const goRes = parseStructuredFailures(goOut, "");
    assert.equal(goRes[0].test, "TestAdd");
    assert.equal(goRes[0].file, "math_test.go");
    assert.equal(goRes[0].line, 14);

    const cargoOut = `---- tests::it_works stdout ----\nthread 'tests::it_works' panicked at src/lib.rs:9:5:\nassertion failed`;
    const cargoRes = parseStructuredFailures(cargoOut, "");
    assert.equal(cargoRes[0].test, "tests::it_works");
    assert.equal(cargoRes[0].file, "src/lib.rs");
    assert.equal(cargoRes[0].line, 9);
  });

  it("caps failures at 30 and truncates long messages to 500 chars", () => {
    const many = Array.from(
      { length: 40 },
      (_, i) => `src/f${i}.ts(1,1): error TS1000: ${"x".repeat(600)}`,
    ).join("\n");
    const parsed = parseStructuredFailures(many, "");
    assert.equal(parsed.length, 30);
    assert.ok(parsed[0].message.length <= 500);
  });
});
