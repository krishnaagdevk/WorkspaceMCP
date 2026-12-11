export interface StructuredFailure {
  file?: string;
  line?: number;
  column?: number;
  test?: string;
  message: string;
  expected?: string;
  actual?: string;
}

const MAX_FAILURES = 30;
const MAX_MSG_CHARS = 290;

function clipMessage(msg: string): string {
  const trimmed = msg.trim();
  return trimmed.length > MAX_MSG_CHARS ? `${trimmed.slice(0, MAX_MSG_CHARS - 1)}…` : trimmed;
}

/**
 * Parses compiler (tsc/eslint) and test runner (node:test, Jest/Vitest, pytest, go test, cargo test)
 * output into structured failure objects (capped at 30).
 */
export function parseStructuredFailures(stdout: string, stderr: string): StructuredFailure[] {
  const combined = `${stdout}\n${stderr}`;
  const lines = combined.split(/\r?\n/);
  const failures: StructuredFailure[] = [];

  const pushFailure = (f: StructuredFailure) => {
    if (failures.length >= MAX_FAILURES) {
      return;
    }
    failures.push({ ...f, message: clipMessage(f.message) });
  };

  for (let i = 0; i < lines.length && failures.length < MAX_FAILURES; i++) {
    const line = lines[i];

    // tsc: src/foo.ts(12,5): error TS2322: Type 'string' is not assignable...
    const tscMatch = line.match(/^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+:\s*.+)$/);
    if (tscMatch) {
      pushFailure({
        file: tscMatch[1].trim(),
        line: Number(tscMatch[2]),
        column: Number(tscMatch[3]),
        message: tscMatch[4],
      });
      continue;
    }

    // eslint / unix: src/foo.ts:12:5: error ...
    const eslintMatch = line.match(/^([^\s:][^:]*):(\d+):(\d+):\s+(?:error|Error)\s+(.+)$/);
    if (eslintMatch) {
      pushFailure({
        file: eslintMatch[1],
        line: Number(eslintMatch[2]),
        column: Number(eslintMatch[3]),
        message: eslintMatch[4],
      });
      continue;
    }

    // node:test spec: "✖ test name (12.3ms)" or TAP: "not ok 1 - test name"
    const nodeSpec = line.match(/^\s*✖\s+(.+?)\s+\([\d.]+ms\)$/);
    const nodeTap = line.match(/^not ok\s+\d+\s+-\s+(.+)$/);
    if (nodeSpec || nodeTap) {
      const testName = (nodeSpec?.[1] ?? nodeTap?.[1] ?? "").trim();
      const snippet = lines
        .slice(i + 1, i + 6)
        .join(" ")
        .trim();
      pushFailure({
        test: testName,
        message: snippet || `Test failed: ${testName}`,
      });
      continue;
    }

    // Jest / Vitest: "● Suite › test name" or "FAIL src/foo.test.ts"
    const jestMatch = line.match(/^\s*●\s+(.+)$/);
    if (jestMatch) {
      const testName = jestMatch[1].trim();
      const expectedLine = lines.slice(i + 1, i + 10).find((l) => /^\s*Expected:/i.test(l));
      const actualLine = lines.slice(i + 1, i + 10).find((l) => /^\s*Received:/i.test(l));
      const locLine = lines.slice(i + 1, i + 12).find((l) => /\((.+?):(\d+):(\d+)\)/.test(l));
      const loc = locLine?.match(/\((.+?):(\d+):(\d+)\)/);
      pushFailure({
        test: testName,
        file: loc?.[1],
        line: loc ? Number(loc[2]) : undefined,
        column: loc ? Number(loc[3]) : undefined,
        expected: expectedLine?.replace(/^\s*Expected:\s*/i, "").trim(),
        actual: actualLine?.replace(/^\s*Received:\s*/i, "").trim(),
        message:
          lines
            .slice(i + 1, i + 5)
            .join(" ")
            .trim() || testName,
      });
      continue;
    }

    // pytest: "FAILED tests/test_a.py::test_foo - AssertionError: ..."
    const pyMatch = line.match(/^FAILED\s+([^\s:]+)::(\S+)(?:\s+-\s+(.+))?$/);
    if (pyMatch) {
      pushFailure({
        file: pyMatch[1],
        test: pyMatch[2],
        message: pyMatch[3] ?? `FAILED ${pyMatch[2]}`,
      });
      continue;
    }

    // go test: "--- FAIL: TestFoo (0.01s)"
    const goMatch = line.match(/^---\s+FAIL:\s+(\S+)\s+\([\d.]+s\)$/);
    if (goMatch) {
      const detailLine = lines.slice(i + 1, i + 5).find((l) => /\.go:\d+:/.test(l));
      const goLoc = detailLine?.match(/^\s*([^:\s]+\.go):(\d+):\s*(.+)$/);
      pushFailure({
        test: goMatch[1],
        file: goLoc?.[1],
        line: goLoc ? Number(goLoc[2]) : undefined,
        message: goLoc?.[3] ?? `Go test failed: ${goMatch[1]}`,
      });
      continue;
    }

    // cargo test: "---- tests::it_works stdout ----" followed by panicked at file:line:col
    const cargoMatch = line.match(/^----\s+(\S+)\s+stdout\s+----$/);
    if (cargoMatch) {
      const panicLine = lines.slice(i + 1, i + 6).find((l) => /panicked at/.test(l));
      const loc = panicLine?.match(/([^:\s]+\.rs):(\d+):(\d+)/);
      pushFailure({
        test: cargoMatch[1],
        file: loc?.[1],
        line: loc ? Number(loc[2]) : undefined,
        column: loc ? Number(loc[3]) : undefined,
        message: panicLine ?? `Rust test failed: ${cargoMatch[1]}`,
      });
      continue;
    }
  }

  return failures;
}
