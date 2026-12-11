import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CommandProgressInfo, CommandRunResult } from "./commandRunner.js";
import { runShellCommand } from "./commandRunner.js";
import type { ExecutionLimits } from "../config/executionLimitsDefaults.js";
import { parseStructuredFailures, type StructuredFailure } from "./testParsers.js";

export type ProjectKind =
  | "node-npm"
  | "node-pnpm"
  | "node-yarn"
  | "node-bun"
  | "python-pytest"
  | "go"
  | "rust"
  | "java-maven"
  | "java-gradle"
  | "unknown";

export interface DetectedProject {
  kind: ProjectKind;
  packageManager?: string;
}

export async function detectProject(workspaceRoot: string): Promise<DetectedProject> {
  const has = async (rel: string) => {
    try {
      await fs.access(path.join(workspaceRoot, rel));
      return true;
    } catch {
      return false;
    }
  };

  if (await has("Cargo.toml")) {
    return { kind: "rust", packageManager: "cargo" };
  }
  if (await has("go.mod")) {
    return { kind: "go", packageManager: "go" };
  }
  if (await has("pom.xml")) {
    return { kind: "java-maven", packageManager: "maven" };
  }
  if ((await has("build.gradle")) || (await has("build.gradle.kts"))) {
    return { kind: "java-gradle", packageManager: "gradle" };
  }
  if ((await has("pyproject.toml")) || (await has("pytest.ini")) || (await has("setup.py"))) {
    return { kind: "python-pytest", packageManager: "pytest" };
  }

  if (await has("package.json")) {
    if (await has("pnpm-lock.yaml")) {
      return { kind: "node-pnpm", packageManager: "pnpm" };
    }
    if (await has("yarn.lock")) {
      return { kind: "node-yarn", packageManager: "yarn" };
    }
    if ((await has("bun.lock")) || (await has("bun.lockb"))) {
      return { kind: "node-bun", packageManager: "bun" };
    }
    return { kind: "node-npm", packageManager: "npm" };
  }

  return { kind: "unknown" };
}

export async function resolveTestCommand(
  workspaceRoot: string,
  explicitCommand?: string,
  testScript?: string,
): Promise<string> {
  if (explicitCommand?.trim()) {
    return explicitCommand.trim();
  }

  const project = await detectProject(workspaceRoot);
  const rawScript = testScript?.trim() || "test";
  if (!/^[A-Za-z0-9_.:-]+$/.test(rawScript)) {
    throw new Error(
      "Invalid test script name: only alphanumeric characters, '_', '.', ':', and '-' are allowed.",
    );
  }
  const script = rawScript;

  switch (project.kind) {
    case "node-npm":
      return `npm run ${script}`;
    case "node-pnpm":
      return `pnpm run ${script}`;
    case "node-yarn":
      return `yarn run ${script}`;
    case "node-bun":
      return `bun run ${script}`;
    case "python-pytest":
      return "python -m pytest";
    case "go":
      return "go test ./...";
    case "rust":
      return "cargo test";
    case "java-maven":
      return "mvn test";
    case "java-gradle":
      return process.platform === "win32" ? "gradlew.bat test" : "./gradlew test";
    default:
      return "npm test";
  }
}

export interface TestSummary {
  passed?: number;
  failed?: number;
  skipped?: number;
  failedTests?: string[];
  failures?: StructuredFailure[];
}

export function buildTargetedTestCommand(
  baseCommand: string,
  kind: ProjectKind,
  opts: { file?: string; testName?: string },
): string {
  const file = opts.file?.trim();
  const testName = opts.testName?.trim();
  if (!file && !testName) {
    return baseCommand;
  }
  if (kind === "python-pytest") {
    const target = file && testName ? `${file}::${testName}` : (file ?? "");
    const kFlag = !file && testName ? ` -k ${JSON.stringify(testName)}` : "";
    return `${baseCommand}${target ? ` ${target}` : ""}${kFlag}`;
  }
  if (kind === "go") {
    const runFlag = testName ? ` -run ${JSON.stringify(testName)}` : "";
    const pkg = file ? ` ${file}` : "";
    return `go test${pkg || " ./..."}${runFlag}`;
  }
  if (kind.startsWith("node-")) {
    const sep = baseCommand.startsWith("npm ") ? " --" : "";
    const fileArg = file ? ` ${file}` : "";
    const nameArg = testName ? ` --test-name-pattern=${JSON.stringify(testName)}` : "";
    return `${baseCommand}${sep}${fileArg}${nameArg}`;
  }
  return baseCommand;
}

export function parseTestSummary(stdout: string, stderr: string): TestSummary | undefined {
  const combined = `${stdout}\n${stderr}`;
  const summary: TestSummary = {};
  const failedTests: string[] = [];

  // Node test runner: "ℹ pass 96" / "ℹ fail 1" / "ℹ skipped 0"
  const nodePass = combined.match(/ℹ\s+pass\s+(\d+)/);
  const nodeFail = combined.match(/ℹ\s+fail\s+(\d+)/);
  const nodeSkip = combined.match(/ℹ\s+skipped\s+(\d+)/);
  if (nodePass || nodeFail) {
    if (nodePass) summary.passed = Number(nodePass[1]);
    if (nodeFail) summary.failed = Number(nodeFail[1]);
    if (nodeSkip) summary.skipped = Number(nodeSkip[1]);
  }

  // pytest: "12 passed, 1 failed, 2 skipped"
  const pyPass = combined.match(/(\d+)\s+passed\b/);
  const pyFail = combined.match(/(\d+)\s+failed\b/);
  const pySkip = combined.match(/(\d+)\s+skipped\b/);
  if (summary.passed === undefined && (pyPass || pyFail)) {
    if (pyPass) summary.passed = Number(pyPass[1]);
    if (pyFail) summary.failed = Number(pyFail[1]);
    if (pySkip) summary.skipped = Number(pySkip[1]);
  }

  // cargo test: "test result: ok. 12 passed; 0 failed; 1 ignored"
  const cargoMatch = combined.match(
    /test result:.*?(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored/,
  );
  if (summary.passed === undefined && cargoMatch) {
    summary.passed = Number(cargoMatch[1]);
    summary.failed = Number(cargoMatch[2]);
    summary.skipped = Number(cargoMatch[3]);
  }

  // Collect failing test names from Go / Node / pytest / Jest
  for (const line of combined.split(/\r?\n/)) {
    const trimmed = line.trim();
    const goFail = trimmed.match(/^---\s+FAIL:\s+(\S+)/);
    const pyFailedLine = trimmed.match(/^FAILED\s+(.+?)(?:\s+-|$)/);
    const nodeFailLine = trimmed.match(/^✖\s+(.+?)\s+\([\d.]+ms\)$/);
    const name = goFail?.[1] ?? pyFailedLine?.[1] ?? nodeFailLine?.[1];
    if (name && failedTests.length < 25) {
      failedTests.push(name);
    }
  }
  if (failedTests.length > 0) {
    summary.failedTests = failedTests;
  }
  const structured = parseStructuredFailures(stdout, stderr);
  if (structured.length > 0) {
    summary.failures = structured;
  }

  return Object.keys(summary).length > 0 ? summary : undefined;
}

export async function runTests(options: {
  workspaceRoot: string;
  cwd: string;
  command?: string;
  test?: string;
  timeoutMs: number;
  limits: ExecutionLimits;
  signal?: AbortSignal;
  onProgress?: (info: CommandProgressInfo) => void;
}): Promise<CommandRunResult & { command: string; summary?: TestSummary }> {
  const command = await resolveTestCommand(options.workspaceRoot, options.command, options.test);
  const result = await runShellCommand({
    command,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    limits: options.limits,
    signal: options.signal,
    onProgress: options.onProgress,
  });
  const summary = parseTestSummary(result.stdout, result.stderr);
  return { ...result, command, ...(summary ? { summary } : {}) };
}
