import type { ProcessManager } from "./processManager.js";
import { redactSecrets } from "./outputRedaction.js";

export interface JobRunOptions {
  key: string;
  command: string;
  cwd: string;
  shell?: string;
  syncBudgetMs: number;
  maxLifetimeMs: number;
}

export interface JobFinishedResult {
  kind: "done";
  jobId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  success: boolean;
}

export interface JobRunningResult {
  kind: "running";
  status: "running";
  job_id: string;
  elapsed_ms: number;
  output_tail: string;
  next_step: string;
}

export type JobRunOutcome = JobFinishedResult | JobRunningResult;

interface TrackedJob {
  jobId: string;
  key: string;
  command: string;
  cwd: string;
  startedAt: number;
  maxLifetimeMs: number;
  timedOut: boolean;
  stdoutOffset: number;
  stderrOffset: number;
  lifetimeTimer?: ReturnType<typeof setTimeout>;
  donePromise: Promise<JobFinishedResult>;
}

const FINISHED_JOB_TTL_MS = 10 * 60_000;

function tailText(stdout: string, stderr: string, maxChars = 4000): string {
  const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
  if (!combined) {
    return "";
  }
  const clipped = combined.length > maxChars ? combined.slice(-maxChars) : combined;
  return redactSecrets(clipped);
}

/**
 * Manages bounded-sync execution of commands/tests/checks with automatic
 * background promotion to a pollable job_id when syncBudgetMs is exceeded.
 */
export class JobManager {
  private readonly jobsById = new Map<string, TrackedJob>();
  private readonly activeKeyToId = new Map<string, string>();

  constructor(private readonly processes: ProcessManager) {}

  disposeAll(): void {
    for (const job of this.jobsById.values()) {
      if (job.lifetimeTimer) {
        clearTimeout(job.lifetimeTimer);
        job.lifetimeTimer = undefined;
      }
    }
    this.jobsById.clear();
    this.activeKeyToId.clear();
  }

  private getOrStartJob(options: JobRunOptions): TrackedJob {
    const existingId = this.activeKeyToId.get(options.key);
    if (existingId) {
      const existingJob = this.jobsById.get(existingId);
      const summary = this.processes.getSummary(existingId);
      if (existingJob && summary?.status === "running") {
        return existingJob;
      }
      this.activeKeyToId.delete(options.key);
    }

    const started = this.processes.startProcess(options.command, options.cwd, options.shell);
    const jobId = started.processId;
    const startedAt = Date.now();

    const job: TrackedJob = {
      jobId,
      key: options.key,
      command: options.command,
      cwd: options.cwd,
      startedAt,
      maxLifetimeMs: options.maxLifetimeMs,
      timedOut: false,
      stdoutOffset: 0,
      stderrOffset: 0,
      donePromise: Promise.resolve({
        kind: "done",
        jobId,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: 0,
        timedOut: false,
        success: false,
      }),
    };

    if (options.maxLifetimeMs > 0) {
      job.lifetimeTimer = setTimeout(() => {
        job.timedOut = true;
        void this.processes.stopProcess(jobId, true).catch(() => undefined);
      }, options.maxLifetimeMs);
      job.lifetimeTimer.unref?.();
    }

    job.donePromise = this.waitForProcessCompletion(job).finally(() => {
      if (job.lifetimeTimer) {
        clearTimeout(job.lifetimeTimer);
        job.lifetimeTimer = undefined;
      }
      if (this.activeKeyToId.get(options.key) === jobId) {
        this.activeKeyToId.delete(options.key);
      }
      // Keep finished jobs pollable briefly, then drop so jobsById cannot grow forever.
      const evict = setTimeout(() => this.jobsById.delete(jobId), FINISHED_JOB_TTL_MS);
      evict.unref?.();
    });

    this.jobsById.set(jobId, job);
    this.activeKeyToId.set(options.key, jobId);
    return job;
  }

  private async waitForProcessCompletion(job: TrackedJob): Promise<JobFinishedResult> {
    // Poll using ProcessManager's waitForOutput with an unmatchable pattern or short intervals until status !== "running"
    while (true) {
      const summary = this.processes.getSummary(job.jobId);
      if (!summary || summary.status !== "running") {
        const out = this.processes.readOutput(job.jobId);
        return {
          kind: "done",
          jobId: job.jobId,
          exitCode: summary?.exitCode ?? null,
          stdout: out.stdout,
          stderr: out.stderr,
          durationMs: Date.now() - job.startedAt,
          timedOut: job.timedOut,
          success: !job.timedOut && out.status === "exited" && summary?.exitCode === 0,
        };
      }
      // Wait for process exit or 200ms tick
      await this.processes
        .waitForOutput(job.jobId, {
          pattern: "__WORKSPACEMCP_NEVER_MATCH_JOB_SENTINEL__",
          timeoutMs: 250,
        })
        .catch(() => undefined);
    }
  }

  async runWithBudget(options: JobRunOptions): Promise<JobRunOutcome> {
    const job = this.getOrStartJob(options);
    const budgetMs = Math.max(100, options.syncBudgetMs);

    const budgetPromise = new Promise<"timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), budgetMs);
      timer.unref?.();
    });

    const race = await Promise.race([job.donePromise, budgetPromise]);
    if (race !== "timeout") {
      return race;
    }

    const out = this.processes.readOutput(job.jobId);
    return {
      kind: "running",
      status: "running",
      job_id: job.jobId,
      elapsed_ms: Date.now() - job.startedAt,
      output_tail: tailText(out.stdout, out.stderr),
      next_step: `Call wait_for_process_output with job_id "${job.jobId}".`,
    };
  }

  async pollJob(
    jobId: string,
    waitMs = 25_000,
  ): Promise<{
    job_id: string;
    status: "running" | "done" | "failed" | "timed_out";
    exitCode: number | null;
    stdout: string;
    stderr: string;
    elapsed_ms: number;
    next_step?: string;
  }> {
    const summary = this.processes.getSummary(jobId);
    if (!summary) {
      throw new Error("PROCESS_NOT_FOUND");
    }

    const job = this.jobsById.get(jobId);
    const startedAt = job?.startedAt ?? Date.parse(summary.startedAt);
    const maxWait = Math.min(Math.max(100, waitMs), 25_000);
    const deadline = Date.now() + maxWait;

    while (Date.now() < deadline) {
      const cur = this.processes.getSummary(jobId);
      if (!cur || cur.status !== "running") {
        break;
      }
      const out = this.processes.readOutput(jobId);
      const prevOut = job?.stdoutOffset ?? 0;
      const prevErr = job?.stderrOffset ?? 0;
      if (out.stdout.length > prevOut || out.stderr.length > prevErr) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    const finalSummary = this.processes.getSummary(jobId);
    const out = this.processes.readOutput(jobId);
    const prevOut = job?.stdoutOffset ?? 0;
    const prevErr = job?.stderrOffset ?? 0;
    const deltaStdout = redactSecrets(out.stdout.slice(prevOut));
    const deltaStderr = redactSecrets(out.stderr.slice(prevErr));

    if (job) {
      job.stdoutOffset = out.stdout.length;
      job.stderrOffset = out.stderr.length;
    }

    const stillRunning = finalSummary?.status === "running";
    const exitCode = finalSummary?.exitCode ?? null;
    const status = stillRunning
      ? "running"
      : job?.timedOut
        ? "timed_out"
        : out.status === "exited" && exitCode === 0
          ? "done"
          : "failed";

    return {
      job_id: jobId,
      status,
      exitCode,
      stdout: deltaStdout,
      stderr: deltaStderr,
      elapsed_ms: Date.now() - startedAt,
      ...(stillRunning
        ? { next_step: `Call wait_for_process_output with job_id "${jobId}" to continue polling.` }
        : {}),
    };
  }
}
