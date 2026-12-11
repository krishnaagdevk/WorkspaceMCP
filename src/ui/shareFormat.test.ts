import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  cleanTerminalOutput,
  formatProblemsForChat,
  formatTerminalForChat,
  stripAnsi,
} from "./shareFormat.js";

describe("shareFormat", () => {
  test("stripAnsi removes colour codes", () => {
    assert.equal(stripAnsi("\u001b[31mFAIL\u001b[0m ok"), "FAIL ok");
  });

  test("cleanTerminalOutput trims, collapses blanks, keeps tail", () => {
    const raw = "\n\na  \r\n\n\n\nb\nc\nd\n\n";
    assert.deepEqual(cleanTerminalOutput(raw), { text: "a\n\nb\nc\nd", truncated: 0 });
    assert.deepEqual(cleanTerminalOutput("1\n2\n3\n4", 2), { text: "3\n4", truncated: 2 });
  });

  test("formatTerminalForChat fences output and survives embedded fences", () => {
    const out = formatTerminalForChat("err ``` here", { terminalName: "pwsh" });
    assert.match(out, /terminal \(pwsh\)/);
    assert.match(out, /````text/);
  });

  test("formatProblemsForChat groups by file, errors first", () => {
    const out = formatProblemsForChat([
      { file: "b.ts", line: 3, column: 1, severity: "warning", message: "w" },
      {
        file: "a.ts",
        line: 9,
        column: 2,
        severity: "error",
        message: "boom",
        source: "ts",
        code: "2322",
        snippet: "const x: number = 'a';",
      },
    ]);
    assert.match(out, /1 error\(s\)\*\* and \*\*1 warning/);
    assert.ok(out.indexOf("a.ts") < out.indexOf("b.ts"));
    assert.match(out, /Line 9:2/);
    assert.match(out, /const x: number/);
  });
});
