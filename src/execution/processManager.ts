import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ExecutionLimits } from "../config/executionLimitsDefaults.js";
import { buildChildEnv, resolveShellInvocation } from "./env.js";
import { redactSecrets, truncateUtf8 } from "./outputRedaction.js";
import { killProcessTreeAsync } from "./processTree.js";

export type ManagedProcessStatus = "running" | "exited" | "stopped" | "failed";

export interface ManagedProcessSummary {
  processId: string;
  pid: number | undefined;
  command: string;
  cwd: string;
  status: ManagedProcessStatus;
  startedAt: string;
  exitCode: number | null;
  listeningPort?: number;
}

/**
 * Bounded O(1)-amortized chunk ring buffer that avoids string concatenation and
 * per-chunk full-buffer truncation.
 */
class ChunkRingBuffer {
  private readonly chunks: Array<{ text: string; bytes: number }> = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(text: string): void {
    if (!text) {
      return;
    }
    const bytes = Buffer.byteLength(text, "utf8");
    this.chunks.push({ text, bytes });
    this.totalBytes += bytes;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()!;
      this.totalBytes -= removed.bytes;
    }
  }

  getAllText(): string {
    return this.chunks.map((c) => c.text).join("");
  }

  tailText(maxBytes: number): { text: string; truncated: boolean } {
    if (this.chunks.length === 0) {
      return { text: "", truncated: false };
    }
    if (this.totalBytes <= maxBytes) {
      return { text: this.getAllText(), truncated: false };
    }
    const selected: string[] = [];
    let collected = 0;
    for (let i = this.chunks.length - 1; i >= 0 && collected < maxBytes; i--) {
      selected.push(this.chunks[i].text);
      collected += this.chunks[i].bytes;
    }
    selected.reverse();
    const joined = selected.join("");
    const trimmed = truncateUtf8(joined, maxBytes);
    return { text: trimmed.text, truncated: true };
  }
}

type ProcessUpdateListener = (stream?: "out" | "err", chunk?: string) => void;

interface ManagedProcess {
  id: string;
  command: string;
  cwd: string;
  shell?: string;
  child: ChildProcessWithoutNullStreams;
  status: ManagedProcessStatus;
  startedAt: Date;
  finishedAt?: number;
  treeKilled?: boolean;
  exitCode: number | null;
  stdout: ChunkRingBuffer;
  stderr: ChunkRingBuffer;
  listeningPort?: number;
  listeners: Set<ProcessUpdateListener>;
}

const PORT_LINE = /\blisten(?:ing)?(?:\s+on)?\s+(?:port\s+)?(\d{2,5})\b/i;

export class ProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();

  constructor(private readonly limits: ExecutionLimits) {}

  disposeAll(): void {
    for (const id of [...this.processes.keys()]) {
      void this.stopProcess(id, true);
    }
    this.processes.clear();
  }

  private pruneFinished(): void {
    const now = Date.now();
    const maxAgeMs = 30 * 60_000;
    const finished: Array<{ id: string; finishedAt: number }> = [];

    for (const [id, entry] of this.processes.entries()) {
      if (entry.status !== "running") {
        const fin = entry.finishedAt ?? entry.startedAt.getTime();
        if (now - fin > maxAgeMs) {
          this.processes.delete(id);
        } else {
          finished.push({ id, finishedAt: fin });
        }
      }
    }

    if (finished.length > 20) {
      finished.sort((a, b) => a.finishedAt - b.finishedAt);
      const excess = finished.length - 20;
      for (let i = 0; i < excess; i++) {
        this.processes.delete(finished[i].id);
      }
    }
  }

  list(): ManagedProcessSummary[] {
    this.pruneFinished();
    return [...this.processes.values()].map((p) => this.toSummary(p));
  }

  getSummary(processId: string): ManagedProcessSummary | undefined {
    const p = this.processes.get(processId);
    return p ? this.toSummary(p) : undefined;
  }

  startProcess(
    command: string,
    cwd: string,
    shell?: string,
  ): { processId: string; pid: number | undefined; status: "running" } {
    this.pruneFinished();
    let runningCount = 0;
    for (const entry of this.processes.values()) {
      if (entry.status === "running") {
        runningCount++;
      }
    }
    if (runningCount >= this.limits.maxManagedProcesses) {
      throw new Error("Maximum managed process count reached.");
    }

    const id = randomUUID();
    const { executable, args } = resolveShellInvocation(command, shell);

    const child = spawn(executable, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: "pipe",
      env: buildChildEnv(),
      shell: false,
    }) as ChildProcessWithoutNullStreams;

    const entry: ManagedProcess = {
      id,
      command,
      cwd,
      shell,
      child,
      status: "running",
      startedAt: new Date(),
      exitCode: null,
      stdout: new ChunkRingBuffer(this.limits.maxProcessOutputBytes),
      stderr: new ChunkRingBuffer(this.limits.maxProcessOutputBytes),
      listeners: new Set(),
    };

    const notifyListeners = (stream?: "out" | "err", chunk?: string) => {
      for (const listener of [...entry.listeners]) {
        listener(stream, chunk);
      }
    };

    const append = (stream: "out" | "err", chunk: Buffer) => {
      const str = chunk.toString("utf8");
      if (stream === "out") {
        entry.stdout.append(str);
      } else {
        entry.stderr.append(str);
      }
      const portMatch = str.match(PORT_LINE);
      if (portMatch) {
        const port = Number(portMatch[1]);
        if (port > 0 && port <= 65535) {
          entry.listeningPort = port;
        }
      }
      notifyListeners(stream, str);
    };

    child.stdout.on("data", (d) => append("out", d));
    child.stderr.on("data", (d) => append("err", d));

    child.on("error", () => {
      entry.status = "failed";
      entry.exitCode = null;
      entry.finishedAt = Date.now();
      notifyListeners();
    });

    child.on("close", (code) => {
      entry.exitCode = code;
      if (entry.status === "running") {
        entry.status = "exited";
      }
      entry.finishedAt = Date.now();
      notifyListeners();
    });

    this.processes.set(id, entry);
    return { processId: id, pid: child.pid, status: "running" };
  }

  readOutput(
    processId: string,
    maxLines?: number,
    maxBytes?: number,
  ): {
    processId: string;
    status: ManagedProcessStatus;
    stdout: string;
    stderr: string;
    truncated: boolean;
  } {
    const entry = this.processes.get(processId);
    if (!entry) {
      throw new Error("PROCESS_NOT_FOUND");
    }

    const byteCap = maxBytes ?? this.limits.maxStdoutBytes;
    const rawOut = entry.stdout.tailText(byteCap);
    const rawErr = entry.stderr.tailText(this.limits.maxStderrBytes);
    let stdout = redactSecrets(rawOut.text);
    let stderr = redactSecrets(rawErr.text);
    const truncated = rawOut.truncated || rawErr.truncated;

    if (maxLines !== undefined && maxLines > 0) {
      stdout = tailLines(stdout, maxLines);
      stderr = tailLines(stderr, maxLines);
    }

    return {
      processId,
      status: entry.status,
      stdout,
      stderr,
      truncated,
    };
  }

  async waitForOutput(
    processId: string,
    options: {
      pattern: string;
      isRegex?: boolean;
      timeoutMs?: number;
      stream?: "stdout" | "stderr" | "both";
    },
  ): Promise<{
    processId: string;
    matched: boolean;
    timedOut: boolean;
    status: ManagedProcessStatus;
    exitCode: number | null;
    matchedLine?: string;
    listeningPort?: number;
    stdout: string;
    stderr: string;
  }> {
    const entry = this.processes.get(processId);
    if (!entry) {
      throw new Error("PROCESS_NOT_FOUND");
    }

    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 15_000, 100), 120_000);
    const stream = options.stream ?? "both";
    const regex = options.isRegex ? new RegExp(options.pattern, "m") : undefined;

    const matchesLine = (line: string): boolean =>
      regex ? regex.test(line) : line.includes(options.pattern);

    const findMatchInText = (text: string): string | undefined => {
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        if (matchesLine(line)) {
          return redactSecrets(line);
        }
      }
      return undefined;
    };

    const findInitialMatch = (): string | undefined => {
      const haystacks =
        stream === "stdout"
          ? [entry.stdout.getAllText()]
          : stream === "stderr"
            ? [entry.stderr.getAllText()]
            : [entry.stdout.getAllText(), entry.stderr.getAllText()];
      for (const text of haystacks) {
        const m = findMatchInText(text);
        if (m !== undefined) {
          return m;
        }
      }
      return undefined;
    };

    const buildResult = (matched: boolean, timedOut: boolean, matchedLine?: string) => {
      const output = this.readOutput(processId, 80);
      return {
        processId,
        matched,
        timedOut,
        status: entry.status,
        exitCode: entry.exitCode,
        matchedLine,
        listeningPort: entry.listeningPort,
        stdout: output.stdout,
        stderr: output.stderr,
      };
    };

    const immediate = findInitialMatch();
    if (immediate !== undefined) {
      return buildResult(true, false, immediate);
    }
    if (entry.status !== "running") {
      return buildResult(false, false);
    }

    return new Promise((resolve) => {
      let settled = false;
      let partialOut = "";
      let partialErr = "";
      const cleanup = () => {
        clearTimeout(timer);
        entry.listeners.delete(onUpdate);
      };
      const scanChunkIncremental = (which: "out" | "err", chunk: string): string | undefined => {
        const combined = (which === "out" ? partialOut : partialErr) + chunk;
        const parts = combined.split(/\r?\n/);
        const trailing = parts.pop() ?? "";
        if (which === "out") {
          partialOut = trailing;
        } else {
          partialErr = trailing;
        }
        for (const line of parts) {
          if (matchesLine(line)) {
            return redactSecrets(line);
          }
        }
        if (trailing && matchesLine(trailing)) {
          return redactSecrets(trailing);
        }
        return undefined;
      };
      const onUpdate: ProcessUpdateListener = (chunkStream, chunk) => {
        if (settled) {
          return;
        }
        if (chunkStream && chunk !== undefined) {
          const wantsStream =
            stream === "both" ||
            (stream === "stdout" && chunkStream === "out") ||
            (stream === "stderr" && chunkStream === "err");
          if (wantsStream) {
            const matchedLine = scanChunkIncremental(chunkStream, chunk);
            if (matchedLine !== undefined) {
              settled = true;
              cleanup();
              resolve(buildResult(true, false, matchedLine));
              return;
            }
          }
        }
        if (entry.status !== "running") {
          settled = true;
          cleanup();
          resolve(buildResult(false, false));
        }
      };
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(buildResult(false, true));
      }, timeoutMs);

      entry.listeners.add(onUpdate);
    });
  }

  sendInput(processId: string, input: string): void {
    const entry = this.processes.get(processId);
    if (!entry) {
      throw new Error("PROCESS_NOT_FOUND");
    }
    if (entry.status !== "running") {
      throw new Error("Process is not running.");
    }
    if (!entry.child.stdin.writable) {
      throw new Error("Process stdin is not available.");
    }
    entry.child.stdin.write(input);
  }

  async stopProcess(processId: string, force = false): Promise<void> {
    const entry = this.processes.get(processId);
    if (!entry) {
      throw new Error("PROCESS_NOT_FOUND");
    }

    if (entry.status === "running" && !force && process.platform !== "win32") {
      try {
        process.kill(-entry.child.pid!, "SIGTERM");
      } catch {
        try {
          entry.child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      await waitForExit(entry.child, 2000);
    }

    if (!entry.treeKilled) {
      entry.treeKilled = true;
      await killProcessTreeAsync(entry.child);
    }

    if (entry.status === "running") {
      entry.status = "stopped";
      entry.finishedAt = Date.now();
    }
  }

  findListeningServers(): {
    port: number;
    protocol: "http";
    status: "listening";
    processId: string;
  }[] {
    const out: { port: number; protocol: "http"; status: "listening"; processId: string }[] = [];
    for (const p of this.processes.values()) {
      if (p.listeningPort && p.status === "running") {
        out.push({
          port: p.listeningPort,
          protocol: "http",
          status: "listening",
          processId: p.id,
        });
      }
    }
    return out;
  }

  private toSummary(p: ManagedProcess): ManagedProcessSummary {
    return {
      processId: p.id,
      pid: p.child.pid,
      command: p.command,
      cwd: p.cwd,
      status: p.status,
      startedAt: p.startedAt.toISOString(),
      exitCode: p.exitCode,
      listeningPort: p.listeningPort,
    };
  }
}

function tailLines(text: string, maxLines: number): string {
  const lines = text.split("\n");
  if (lines.length <= maxLines) {
    return text;
  }
  return lines.slice(-maxLines).join("\n");
}

function waitForExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
