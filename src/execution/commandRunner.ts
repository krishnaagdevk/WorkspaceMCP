import { spawn } from "node:child_process";
import { throwIfDeadlineAborted } from "../core/deadline.js";
import type { ExecutionLimits } from "../config/executionLimitsDefaults.js";
import { buildChildEnv, resolveShellInvocation } from "./env.js";
import { redactSecrets, truncateTailBiased } from "./outputRedaction.js";
import { killProcessTree } from "./processTree.js";

export interface CommandRunResult {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  error: string | null;
}

export interface CommandProgressInfo {
  bytes: number;
  elapsedMs: number;
}

export interface RunCommandOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  shell?: string;
  limits: ExecutionLimits;
  signal?: AbortSignal;
  onProgress?: (info: CommandProgressInfo) => void;
}

const MAX_QUEUED_COMMANDS = 20;
let activeCommands = 0;
const commandWaiters: Array<() => void> = [];

export function getActiveCommandCount(): number {
  return activeCommands;
}

function acquireCommandSlot(maxConcurrent: number, signal?: AbortSignal): Promise<boolean> {
  if (activeCommands < maxConcurrent) {
    activeCommands++;
    return Promise.resolve(true);
  }
  if (commandWaiters.length >= MAX_QUEUED_COMMANDS) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      const idx = commandWaiters.indexOf(grant);
      if (idx !== -1) {
        commandWaiters.splice(idx, 1);
      }
      resolve(false);
    };
    const grant = () => {
      signal?.removeEventListener("abort", onAbort);
      activeCommands++;
      resolve(true);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    commandWaiters.push(grant);
  });
}

function releaseCommandSlot(): void {
  activeCommands = Math.max(0, activeCommands - 1);
  const next = commandWaiters.shift();
  if (next) {
    next();
  }
}

export async function runShellCommand(options: RunCommandOptions): Promise<CommandRunResult> {
  const { command, cwd, timeoutMs, shell, limits, signal, onProgress } = options;
  const started = Date.now();

  if (signal?.aborted) {
    return {
      success: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      error: "Command cancelled by client.",
    };
  }

  const acquired = await acquireCommandSlot(limits.maxConcurrentCommands, signal);
  if (!acquired) {
    return {
      success: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - started,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      error: signal?.aborted
        ? "Command cancelled by client."
        : "Too many concurrent commands queued. Try again shortly.",
    };
  }

  try {
    return await runShellCommandInner(
      command,
      cwd,
      timeoutMs,
      shell,
      limits,
      started,
      signal,
      onProgress,
    );
  } finally {
    releaseCommandSlot();
  }
}

async function runShellCommandInner(
  command: string,
  cwd: string,
  timeoutMs: number,
  shell: string | undefined,
  limits: ExecutionLimits,
  started: number,
  signal?: AbortSignal,
  onProgress?: (info: CommandProgressInfo) => void,
): Promise<CommandRunResult> {
  const { executable, args } = resolveShellInvocation(command, shell);

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;

    throwIfDeadlineAborted(signal);
    const child = spawn(executable, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: buildChildEnv(),
      shell: false,
    });

    const killChild = () => {
      killProcessTree(child);
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    let lastProgressAt = 0;
    const append = (stream: "out" | "err", chunk: Buffer) => {
      const str = chunk.toString("utf8");
      if (stream === "out") {
        stdoutBytes += chunk.length;
        if (stdoutBytes <= limits.maxStdoutBytes * 2) {
          stdout += str;
        }
      } else {
        stderrBytes += chunk.length;
        if (stderrBytes <= limits.maxStderrBytes * 2) {
          stderr += str;
        }
      }
      if (onProgress) {
        const now = Date.now();
        if (now - lastProgressAt >= 1500) {
          lastProgressAt = now;
          try {
            onProgress({ bytes: stdoutBytes + stderrBytes, elapsedMs: now - started });
          } catch {
            // ignore progress callback errors
          }
        }
      }
    };

    child.stdout?.on("data", (d: Buffer) => append("out", d));
    child.stderr?.on("data", (d: Buffer) => append("err", d));

    const finish = (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (exitGraceTimer) {
        clearTimeout(exitGraceTimer);
      }
      signal?.removeEventListener("abort", onAbort);
      const out = finalizeOutput(stdout, stderr, limits);
      const exitCode = timedOut || cancelled ? null : code;
      resolve({
        success: !timedOut && !cancelled && code === 0,
        exitCode,
        stdout: out.stdout,
        stderr: out.stderr,
        durationMs: Date.now() - started,
        timedOut,
        stdoutTruncated: out.stdoutTruncated,
        stderrTruncated: out.stderrTruncated,
        error: cancelled ? "Command cancelled by client." : timedOut ? "Command timed out." : null,
      });
    };

    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (exitGraceTimer) {
        clearTimeout(exitGraceTimer);
      }
      signal?.removeEventListener("abort", onAbort);
      const out = finalizeOutput(stdout, stderr, limits);
      resolve({
        success: false,
        exitCode: null,
        stdout: out.stdout,
        stderr: out.stderr,
        durationMs: Date.now() - started,
        timedOut: false,
        stdoutTruncated: out.stdoutTruncated,
        stderrTruncated: out.stderrTruncated,
        error: err.message.includes("ENOENT") ? "Command or shell not found." : err.message,
      });
    });

    child.on("exit", (code) => {
      if (settled || exitGraceTimer) {
        return;
      }
      exitGraceTimer = setTimeout(() => {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // ignore
        }
        finish(code);
      }, 1_500);
      exitGraceTimer.unref?.();
    });

    child.on("close", (code) => {
      finish(code);
    });
  });
}

function finalizeOutput(
  stdout: string,
  stderr: string,
  limits: ExecutionLimits,
): { stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean } {
  const sOut = truncateTailBiased(redactSecrets(stdout), limits.maxStdoutBytes);
  const sErr = truncateTailBiased(redactSecrets(stderr), limits.maxStderrBytes);
  return {
    stdout: sOut.text,
    stderr: sErr.text,
    stdoutTruncated: sOut.truncated,
    stderrTruncated: sErr.truncated,
  };
}
