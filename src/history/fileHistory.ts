import { createHash, randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import { structuredPatch, createTwoFilesPatch } from "diff";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { diff3Merge } = require("node-diff3") as {
  diff3Merge: (
    a: string[],
    o: string[],
    b: string[],
  ) => Array<{ ok: string[] } | { conflict: unknown }>;
};
import { isSensitivePath } from "../security/sensitivePathDetector.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export interface FileHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines?: string[];
}

export interface FileRevision {
  id: string;
  seq: number;
  path: string;
  tool: string;
  client: string;
  timestamp: number;
  batchId?: string;
  beforeHash: string | null;
  afterHash: string | null;
  stats: { added: number; removed: number };
  hunks: FileHunk[];
  note?: string;
  binary?: boolean;
}

export interface RecordFileChangeInput {
  path: string;
  before: string | null;
  after: string | null;
  tool: string;
  client: string;
  batchId?: string;
  note?: string;
  binary?: boolean;
  timestamp?: number;
}

export interface FileHistoryOptions {
  storageRoot: string;
  projectId: string;
  maxRevisionsPerFile?: number;
  maxTotalRevisions?: number;
  maxStorageMB?: number;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function computeLineDiffStatsAndHunks(
  before: string,
  after: string,
): { stats: { added: number; removed: number }; hunks: FileHunk[] } {
  if (before === after) {
    return { stats: { added: 0, removed: 0 }, hunks: [] };
  }
  const patch = structuredPatch("before", "after", before, after, "", "", { context: 2 });
  let added = 0;
  let removed = 0;
  const hunks: FileHunk[] = patch.hunks.map((h) => {
    for (const l of h.lines) {
      if (l.startsWith("+")) {
        added++;
      } else if (l.startsWith("-")) {
        removed++;
      }
    }
    return {
      oldStart: h.oldStart,
      oldLines: h.oldLines,
      newStart: h.newStart,
      newLines: h.newLines,
      lines: h.lines,
    };
  });
  return { stats: { added, removed }, hunks };
}

/**
 * Reverts a single hunk (0-based `hunkIndex`) from a revision (`beforeText` -> `afterText`)
 * against `currentText` using 3-way merge (`node-diff3`).
 * Base = `afterText`, Ours = `currentText`, Theirs = `afterText` with only `hunkIndex` reverted.
 */
export function revertHunkThreeWay(
  currentText: string,
  beforeText: string,
  afterText: string,
  hunkIndex: number,
): { ok: true; content: string } | { ok: false; conflict: boolean; reason: string } {
  const patch = structuredPatch("before", "after", beforeText, afterText, "", "", { context: 0 });
  const targetHunk = patch.hunks[hunkIndex];
  if (!targetHunk) {
    return { ok: false, conflict: false, reason: `Hunk #${hunkIndex + 1} not found.` };
  }

  // Construct `theirs` by inverting only `targetHunk` on `afterText`
  const afterLines = afterText.split(/\r?\n/);
  const startIdx = Math.max(0, targetHunk.newStart - 1);
  const oldBody: string[] = [];
  for (const line of targetHunk.lines) {
    if (line.startsWith("-") || line.startsWith(" ")) {
      oldBody.push(line.slice(1));
    }
  }
  const theirsLines = [
    ...afterLines.slice(0, startIdx),
    ...oldBody,
    ...afterLines.slice(startIdx + targetHunk.newLines),
  ];

  const baseLines = afterLines;
  const oursLines = currentText.split(/\r?\n/);

  // diff3Merge(a = ours, o = base, b = theirs)
  const merged = diff3Merge(oursLines, baseLines, theirsLines);
  const outLines: string[] = [];
  for (const chunk of merged) {
    if ("conflict" in chunk) {
      return {
        ok: false,
        conflict: true,
        reason: "Hunk conflicts with subsequent edits in the working copy.",
      };
    }
    outLines.push(...chunk.ok);
  }

  const eol = currentText.includes("\r\n") ? "\r\n" : "\n";
  return { ok: true, content: outLines.join(eol) };
}

/**
 * Maps line ranges from `revision.hunks` (in `afterText` coordinates) onto `currentText`
 * line numbers (0-based inclusive).
 */
export function computeAiEditedLineRanges(
  afterText: string,
  currentText: string,
  hunks: FileHunk[],
): Array<{ startLine: number; endLine: number; hunkIndex: number }> {
  if (hunks.length === 0) {
    return [];
  }
  const currentLineCount = currentText.split(/\r?\n/).length;
  if (afterText === currentText) {
    return hunks
      .map((h, hunkIndex) => {
        const startLine = Math.max(0, h.newStart - 1);
        const endLine = Math.min(
          currentLineCount - 1,
          Math.max(startLine, startLine + Math.max(1, h.newLines) - 1),
        );
        return { startLine, endLine, hunkIndex };
      })
      .filter((r) => r.startLine < currentLineCount);
  }

  // Compute line shift from `afterText` -> `currentText`
  const drift = structuredPatch("after", "current", afterText, currentText, "", "", { context: 0 });
  const shiftForLine = (line1Based: number): number => {
    let delta = 0;
    for (const dh of drift.hunks) {
      if (dh.oldStart + dh.oldLines <= line1Based) {
        delta += dh.newLines - dh.oldLines;
      }
    }
    return delta;
  };

  return hunks
    .map((h, hunkIndex) => {
      const shiftedStart = Math.max(0, h.newStart - 1 + shiftForLine(h.newStart));
      const endLine = Math.min(
        currentLineCount - 1,
        Math.max(shiftedStart, shiftedStart + Math.max(1, h.newLines) - 1),
      );
      return { startLine: shiftedStart, endLine, hunkIndex };
    })
    .filter((r) => r.startLine >= 0 && r.startLine < currentLineCount);
}

export function buildRevisionUriString(
  projectId: string,
  hash: string | null,
  displayPath: string,
): string {
  const safeHash = hash ?? "empty";
  return `workspacemcp-rev:/${encodeURIComponent(displayPath)}?project=${encodeURIComponent(projectId)}&hash=${encodeURIComponent(safeHash)}`;
}

export function formatUnifiedPatch(
  filePath: string,
  beforeText: string,
  afterText: string,
): string {
  return createTwoFilesPatch(`a/${filePath}`, `b/${filePath}`, beforeText, afterText, "", "", {
    context: 3,
  });
}

export class FileHistoryStore {
  private readonly historyDir: string;
  private readonly indexPath: string;
  private readonly blobsDir: string;
  private readonly maxPerFile: number;
  private readonly maxTotal: number;
  private readonly maxStorageBytes: number;
  private readonly revisions: FileRevision[] = [];
  private readonly listeners = new Set<() => void>();
  private writeChain: Promise<void> = Promise.resolve();
  private nextSeq = 1;
  private initialized = false;

  constructor(private readonly options: FileHistoryOptions) {
    this.historyDir = path.join(options.storageRoot, "history", options.projectId);
    this.indexPath = path.join(this.historyDir, "index.jsonl");
    this.blobsDir = path.join(this.historyDir, "blobs");
    this.maxPerFile = options.maxRevisionsPerFile ?? 50;
    this.maxTotal = options.maxTotalRevisions ?? 300;
    this.maxStorageBytes = (options.maxStorageMB ?? 150) * 1024 * 1024;
  }

  get projectId(): string {
    return this.options.projectId;
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private notify(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // ignore
      }
    }
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initialized = true;
    try {
      const raw = await fs.readFile(this.indexPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) {
          continue;
        }
        try {
          const rev = JSON.parse(line) as FileRevision;
          if (rev && typeof rev.id === "string" && typeof rev.path === "string") {
            this.revisions.push(rev);
            if (rev.seq >= this.nextSeq) {
              this.nextSeq = rev.seq + 1;
            }
          }
        } catch {
          // skip corrupt line
        }
      }
    } catch {
      // no index yet
    }
    await this.enforceRetentionAndGc();
  }

  initSync(): void {
    if (this.initialized) {
      return;
    }
    this.initialized = true;
    try {
      if (fsSync.existsSync(this.indexPath)) {
        const raw = fsSync.readFileSync(this.indexPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) {
            continue;
          }
          try {
            const rev = JSON.parse(line) as FileRevision;
            if (rev && typeof rev.id === "string" && typeof rev.path === "string") {
              this.revisions.push(rev);
              if (rev.seq >= this.nextSeq) {
                this.nextSeq = rev.seq + 1;
              }
            }
          } catch {
            // skip
          }
        }
      }
    } catch {
      // ignore
    }
    void this.enforceRetentionAndGc();
  }

  recordChange(input: RecordFileChangeInput): FileRevision | undefined {
    const sensitive = isSensitivePath(input.path);
    const beforeHash =
      !sensitive && !input.binary && input.before !== null ? sha256(input.before) : null;
    const afterHash =
      !sensitive && !input.binary && input.after !== null ? sha256(input.after) : null;

    if (
      !input.binary &&
      input.before !== null &&
      input.after !== null &&
      input.before === input.after
    ) {
      return undefined;
    }

    const diffInfo =
      !input.binary && !sensitive
        ? computeLineDiffStatsAndHunks(input.before ?? "", input.after ?? "")
        : { stats: { added: 0, removed: 0 }, hunks: [] };

    const rev: FileRevision = {
      id: randomUUID().slice(0, 12),
      seq: this.nextSeq++,
      path: input.path,
      tool: input.tool,
      client: input.client,
      timestamp: input.timestamp ?? Date.now(),
      batchId: input.batchId,
      beforeHash,
      afterHash,
      stats: diffInfo.stats,
      hunks: diffInfo.hunks,
      note: input.note,
      binary: input.binary,
    };

    this.revisions.push(rev);
    this.trimInMemory();
    this.notify();

    this.writeChain = this.writeChain
      .then(async () => {
        await fs.mkdir(this.blobsDir, { recursive: true });
        if (beforeHash && input.before !== null) {
          await this.writeBlobIfMissing(beforeHash, input.before);
        }
        if (afterHash && input.after !== null) {
          await this.writeBlobIfMissing(afterHash, input.after);
        }
        await fs.appendFile(this.indexPath, `${JSON.stringify(rev)}\n`, "utf8");
        await this.enforceRetentionAndGc();
      })
      .catch(() => undefined);

    return rev;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  hasHistory(relativePath: string): boolean {
    const norm = relativePath.replace(/\\/g, "/");
    return this.revisions.some((r) => r.path === norm);
  }

  getRevisions(relativePath?: string, limit = 50): FileRevision[] {
    const norm = relativePath?.replace(/\\/g, "/");
    const filtered = norm ? this.revisions.filter((r) => r.path === norm) : this.revisions;
    return filtered.slice(-limit).reverse();
  }

  getRevisionById(id: string): FileRevision | undefined {
    return this.revisions.find((r) => r.id === id);
  }

  listTrackedFiles(): string[] {
    const seen = new Set<string>();
    for (let i = this.revisions.length - 1; i >= 0; i--) {
      seen.add(this.revisions[i].path);
    }
    return [...seen];
  }

  async readBlob(hash: string | null): Promise<string | undefined> {
    if (!hash || hash === "empty") {
      return "";
    }
    try {
      const gz = await fs.readFile(this.blobPath(hash));
      const raw = await gunzipAsync(gz);
      return raw.toString("utf8");
    } catch {
      return undefined;
    }
  }

  private blobPath(hash: string): string {
    return path.join(this.blobsDir, `${hash}.gz`);
  }

  private async writeBlobIfMissing(hash: string, content: string): Promise<void> {
    const target = this.blobPath(hash);
    try {
      await fs.access(target);
      return;
    } catch {
      // write new blob
    }
    const gz = await gzipAsync(Buffer.from(content, "utf8"));
    await fs.writeFile(target, gz);
  }

  private trimInMemory(): boolean {
    let changed = false;
    // Per-file limit
    const perFileCounts = new Map<string, number>();
    for (let i = this.revisions.length - 1; i >= 0; i--) {
      const p = this.revisions[i].path;
      const c = (perFileCounts.get(p) ?? 0) + 1;
      perFileCounts.set(p, c);
      if (c > this.maxPerFile) {
        this.revisions.splice(i, 1);
        changed = true;
      }
    }
    while (this.revisions.length > this.maxTotal) {
      this.revisions.shift();
      changed = true;
    }
    return changed;
  }

  async enforceRetentionAndGc(): Promise<void> {
    const trimmed = this.trimInMemory();
    if (trimmed) {
      await fs.mkdir(this.historyDir, { recursive: true });
      const body =
        this.revisions.map((r) => JSON.stringify(r)).join("\n") +
        (this.revisions.length ? "\n" : "");
      await fs.writeFile(this.indexPath, body, "utf8").catch(() => undefined);
    }
    await this.gcOrphanBlobs();
  }

  async gcOrphanBlobs(): Promise<void> {
    const referenced = new Set<string>();
    for (const rev of this.revisions) {
      if (rev.beforeHash) {
        referenced.add(`${rev.beforeHash}.gz`);
      }
      if (rev.afterHash) {
        referenced.add(`${rev.afterHash}.gz`);
      }
    }
    try {
      const files = await fs.readdir(this.blobsDir);
      let totalSize = 0;
      const entries: Array<{ name: string; size: number; mtimeMs: number }> = [];
      for (const name of files) {
        const full = path.join(this.blobsDir, name);
        if (!referenced.has(name)) {
          await fs.unlink(full).catch(() => undefined);
          continue;
        }
        const st = await fs.stat(full).catch(() => undefined);
        if (st) {
          totalSize += st.size;
          entries.push({ name, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
      if (totalSize > this.maxStorageBytes) {
        entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const e of entries) {
          if (totalSize <= this.maxStorageBytes) {
            break;
          }
          await fs.unlink(path.join(this.blobsDir, e.name)).catch(() => undefined);
          totalSize -= e.size;
        }
      }
    } catch {
      // blobsDir may not exist yet
    }
  }
}
