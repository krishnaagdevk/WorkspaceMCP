import * as fs from "node:fs/promises";
import * as path from "node:path";
import { detectChecks, type CheckName } from "./checkDetector.js";
import type { CommandRunResult } from "./commandRunner.js";
import { redactSecrets } from "./outputRedaction.js";
import { parseStructuredFailures, type StructuredFailure } from "./testParsers.js";

export type CheckStageStatus = "passed" | "failed" | "running" | "timed_out";
export type RunChecksStatus = CheckStageStatus | "not_run";

export interface CheckStageResult {
  name: CheckName;
  command?: string;
  status: CheckStageStatus;
  success: boolean;
  durationMs: number;
  failures?: StructuredFailure[];
  output_tail?: string;
  backgroundProcessId?: string;
  hint?: string;
}

export interface RunChecksResult {
  kind: string;
  status: RunChecksStatus;
  allPassed: boolean;
  summary: string;
  stages: CheckStageResult[];
  failures_total: number;
  files_changed_since_last_run: boolean;
  next_step: string;
  budget: {
    failures_returned: number;
    failures_total: number;
    max_failures: number;
  };
  missing?: CheckName[];
}

export interface RunChecksOptions {
  root: string;
  cwd: string;
  which?: CheckName[];
  only?: "all" | "failed";
  continueOnFailure?: boolean;
  timeoutMs?: number;
  isCloudflarePublic?: boolean;
  runner: (
    command: string,
    cwd: string,
    timeoutMs: number,
  ) => Promise<CommandRunResult & { backgroundJobId?: string; nextStep?: string }>;
  startBackground?: (command: string, cwd: string) => { processId: string };
  beforeRun?: (selected: Array<{ name: CheckName; command: string }>) => Promise<void>;
}

const lastFailedByKey = new Map<string, CheckName[]>();
const lastSnapshotByKey = new Map<string, string>();

async function computeFastTreeSnapshot(dir: string): Promise<string> {
  const entries: string[] = [];
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > 3 || entries.length > 250) {
      return;
    }
    let dirents;
    try {
      dirents = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.name === "node_modules" || d.name === ".git" || d.name === "dist" || d.name === "out") {
        continue;
      }
      const full = path.join(current, d.name);
      if (d.isDirectory()) {
        await walk(full, depth + 1);
      } else if (d.isFile()) {
        try {
          const st = await fs.stat(full);
          entries.push(`${path.relative(dir, full)}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {
          // ignore
        }
      }
    }
  }
  await walk(dir, 0);
  entries.sort();
  return entries.join("|");
}

function buildOutputTail(stdout: string, stderr: string, maxChars = 1200): string {
  const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
  if (!combined) {
    return "";
  }
  const lines = combined.split(/\r?\n/);
  const tailLines = lines.slice(-25).join("\n");
  const clipped = tailLines.length > maxChars ? tailLines.slice(-maxChars) : tailLines;
  return redactSecrets(clipped);
}

/**
 * Runs detected project checks in sequence with structured failure parsing
 * and optional Cloudflare 90s background fallback.
 */
export async function executeChecks(options: RunChecksOptions): Promise<RunChecksResult> {
  const detected = await detectChecks(options.root, options.cwd);
  const stateKey = `${path.resolve(options.root)}::${path.resolve(options.cwd)}`;

  const prevSnapshot = lastSnapshotByKey.get(stateKey);
  const currentSnapshot = await computeFastTreeSnapshot(options.cwd);
  lastSnapshotByKey.set(stateKey, currentSnapshot);
  const filesChanged = prevSnapshot === undefined ? true : prevSnapshot !== currentSnapshot;

  let selected =
    options.which && options.which.length > 0
      ? detected.checks.filter((c) => options.which!.includes(c.name))
      : detected.checks;

  if (options.only === "failed") {
    const prevFailed = lastFailedByKey.get(stateKey) ?? [];
    if (prevFailed.length > 0) {
      selected = selected.filter((c) => prevFailed.includes(c.name));
    }
  }

  const missing: CheckName[] =
    options.which && options.which.length > 0
      ? options.which.filter((w) => !selected.some((s) => s.name === w))
      : [];

  if (options.beforeRun && selected.length > 0) {
    await options.beforeRun(selected);
  }

  const stages: CheckStageResult[] = [];
  const timeoutMs = options.timeoutMs ?? 90_000;
  const seenFailureKeys = new Set<string>();
  let totalFailures = 0;
  let returnedFailures = 0;
  const MAX_RETURNED_FAILURES = 10;

  for (const check of selected) {
    if (options.isCloudflarePublic && timeoutMs > 90_000 && options.startBackground) {
      const started = options.startBackground(check.command, options.cwd);
      stages.push({
        name: check.name,
        command: check.command,
        status: "running",
        success: false,
        durationMs: 0,
        backgroundProcessId: started.processId,
        hint: "Started in background via start_process because timeout exceeded Cloudflare 90s limit. Poll with wait_for_process_output.",
      });
      continue;
    }

    const res = await options.runner(check.command, options.cwd, Math.min(timeoutMs, 180_000));
    if (res.backgroundJobId) {
      stages.push({
        name: check.name,
        command: check.command,
        status: "running",
        success: false,
        durationMs: res.durationMs,
        backgroundProcessId: res.backgroundJobId,
        hint: res.nextStep,
      });
      break;
    }
    const status: CheckStageStatus = res.timedOut ? "timed_out" : res.success ? "passed" : "failed";
    const parsedFailures = res.success ? [] : parseStructuredFailures(res.stdout, res.stderr);
    const dedupedStageFailures: StructuredFailure[] = [];
    for (const f of parsedFailures) {
      const dedupeKey = `${f.file ?? ""}::${f.line ?? ""}::${f.message}`;
      if (seenFailureKeys.has(dedupeKey)) {
        continue;
      }
      seenFailureKeys.add(dedupeKey);
      totalFailures++;
      if (returnedFailures < MAX_RETURNED_FAILURES) {
        dedupedStageFailures.push({
          ...f,
          message: f.message.length > 290 ? `${f.message.slice(0, 287)}...` : f.message,
        });
        returnedFailures++;
      }
    }

    const output_tail =
      status === "passed" || dedupedStageFailures.length > 0
        ? undefined
        : buildOutputTail(res.stdout, res.stderr, 1000);

    stages.push({
      name: check.name,
      ...(status !== "passed" ? { command: check.command } : {}),
      status,
      success: status === "passed",
      durationMs: res.durationMs,
      ...(dedupedStageFailures.length > 0 ? { failures: dedupedStageFailures } : {}),
      ...(output_tail ? { output_tail } : {}),
    });

    if (status !== "passed" && !options.continueOnFailure) {
      break;
    }
  }

  const failedNames = stages
    .filter((s) => s.status === "failed" || s.status === "timed_out")
    .map((s) => s.name);
  lastFailedByKey.set(stateKey, failedNames);

  const allPassed =
    stages.length > 0 && missing.length === 0 && stages.every((s) => s.status === "passed");

  let overallStatus: RunChecksStatus;
  if (stages.length === 0) {
    overallStatus = "not_run";
  } else if (stages.some((s) => s.status === "failed")) {
    overallStatus = "failed";
  } else if (stages.some((s) => s.status === "timed_out")) {
    overallStatus = "timed_out";
  } else if (stages.some((s) => s.status === "running")) {
    overallStatus = "running";
  } else if (missing.length > 0) {
    overallStatus = "not_run";
  } else {
    overallStatus = "passed";
  }

  const summary =
    stages.length === 0
      ? "no checks run"
      : stages
          .map((s) => {
            if (s.status === "failed" && s.failures && s.failures.length > 0) {
              return `${s.name} failed (${s.failures.length})`;
            }
            return `${s.name} ${s.status}`;
          })
          .join(", ");

  const nextStep =
    overallStatus === "passed"
      ? "All checks passed. Summarize changes and update project context."
      : overallStatus === "running"
        ? "Poll the background job with wait_for_process_output."
        : overallStatus === "not_run"
          ? "No checks detected. Add scripts to package.json or .workspacemcp/checks.json, or run a command."
          : "Fix the reported failures and rerun run_checks (use only: 'failed' to retest failed stages).";

  return {
    kind: detected.kind,
    status: overallStatus,
    allPassed,
    summary,
    stages,
    failures_total: totalFailures,
    files_changed_since_last_run: filesChanged,
    next_step: nextStep,
    budget: {
      failures_returned: returnedFailures,
      failures_total: totalFailures,
      max_failures: MAX_RETURNED_FAILURES,
    },
    ...(missing.length > 0 ? { missing } : {}),
  };
}
