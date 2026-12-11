import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isSensitivePath } from "../security/sensitivePathDetector.js";

export interface SurgicalEditResult {
  newContent: string;
  replacements: number;
  additions: number;
  removals: number;
  prefixesStripped?: boolean;
}

const LINE_PREFIX_RE = /^\s*\d+[:|]\s/;

function hasLineNumberPrefixes(text: string): boolean {
  const nonEmpty = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return nonEmpty.length > 0 && nonEmpty.every((l) => LINE_PREFIX_RE.test(l));
}

function stripLineNumberPrefixes(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => (l.trim().length > 0 ? l.replace(LINE_PREFIX_RE, "") : l))
    .join("\n");
}

/**
 * Applies a surgical string replacement (adapted from OpenCode's edit tool).
 * Uses exact match first, then falls back to line-trimmed matching when
 * replaceAll is false and the trimmed block is unique.
 */
export function applySurgicalEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): SurgicalEditResult {
  if (!oldString) {
    throw new Error("old_string must not be empty for edit_file. Use create_file for new files.");
  }
  if (oldString === newString) {
    throw new Error("old_string and new_string must be different.");
  }

  return applySurgicalEditInternal(content, oldString, newString, replaceAll, true);
}

function applySurgicalEditInternal(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  allowPrefixStrip: boolean,
): SurgicalEditResult {
  const normalizedContent = content.replace(/\r\n/g, "\n");
  const normalizedOld = oldString.replace(/\r\n/g, "\n");
  const normalizedNew = newString.replace(/\r\n/g, "\n");
  const useCrlf = content.includes("\r\n");

  const exactCount = countOccurrences(normalizedContent, normalizedOld);
  let updated: string;
  let replacements = 0;

  if (exactCount > 0) {
    if (!replaceAll && exactCount > 1) {
      throw new Error(
        `old_string matched ${exactCount} locations. Include more surrounding context or set replace_all: true.`,
      );
    }
    if (replaceAll) {
      updated = normalizedContent.split(normalizedOld).join(normalizedNew);
      replacements = exactCount;
    } else {
      const idx = normalizedContent.indexOf(normalizedOld);
      updated =
        normalizedContent.slice(0, idx) +
        normalizedNew +
        normalizedContent.slice(idx + normalizedOld.length);
      replacements = 1;
    }
  } else {
    // Fallback: line-trimmed match for minor indentation drift (single match only)
    const matched = findLineTrimmedMatch(normalizedContent, normalizedOld);
    if (!matched) {
      if (allowPrefixStrip && hasLineNumberPrefixes(normalizedOld)) {
        const strippedOld = stripLineNumberPrefixes(normalizedOld);
        const strippedNew = hasLineNumberPrefixes(normalizedNew)
          ? stripLineNumberPrefixes(normalizedNew)
          : normalizedNew;
        if (strippedOld && strippedOld !== strippedNew) {
          const retried = applySurgicalEditInternal(
            content,
            strippedOld,
            strippedNew,
            replaceAll,
            false,
          );
          return { ...retried, prefixesStripped: true };
        }
      }
      const hint = buildOldStringMismatchHint(normalizedContent, normalizedOld);
      const baseMsg =
        "old_string not found in file. Read the relevant lines first and include exact surrounding context.";
      const fullMsg = `${baseMsg}${hint}`;
      throw new Error(fullMsg.length > 2000 ? `${fullMsg.slice(0, 1997)}...` : fullMsg);
    }
    updated =
      normalizedContent.slice(0, matched.start) +
      normalizedNew +
      normalizedContent.slice(matched.end);
    replacements = 1;
  }

  const finalContent = useCrlf ? updated.replace(/\n/g, "\r\n") : updated;
  const oldLines = normalizedOld.split("\n").length;
  const newLines = normalizedNew.split("\n").length;

  return {
    newContent: finalContent,
    replacements,
    additions: Math.max(0, newLines - oldLines) * replacements,
    removals: Math.max(0, oldLines - newLines) * replacements,
  };
}

function buildOldStringMismatchHint(content: string, oldString: string): string {
  const contentLines = content.split("\n");
  const oldLines = oldString.split("\n");
  const windowSize = Math.min(oldLines.length, contentLines.length);
  if (windowSize === 0) {
    return "";
  }

  const trimmedOld = oldLines.map((l) => l.trim());
  let bestStart = -1;
  let bestScore = 0;

  for (let i = 0; i <= contentLines.length - windowSize; i++) {
    let score = 0;
    for (let j = 0; j < windowSize; j++) {
      if (trimmedOld[j] && contentLines[i + j].trim() === trimmedOld[j]) {
        score++;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = i;
    }
  }

  if (bestStart === -1 || bestScore === 0) {
    return "";
  }

  const showLines = Math.min(15, windowSize);
  const windowPreview = contentLines
    .slice(bestStart, bestStart + showLines)
    .map((l, idx) => `${bestStart + idx + 1}: ${l}`)
    .join("\n");

  const diffLines: string[] = [];
  for (let j = 0; j < showLines; j++) {
    if (contentLines[bestStart + j] !== oldLines[j]) {
      diffLines.push(`- expected: ${oldLines[j]}`);
      diffLines.push(`+ actual L${bestStart + j + 1}: ${contentLines[bestStart + j]}`);
      if (diffLines.length >= 6) {
        break;
      }
    }
  }

  return `\n\nClosest window (lines ${bestStart + 1}-${bestStart + showLines}):\n${windowPreview}${
    diffLines.length ? `\n\nDifferences:\n${diffLines.join("\n")}` : ""
  }`;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      break;
    }
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function findLineTrimmedMatch(
  content: string,
  search: string,
): { start: number; end: number } | undefined {
  const contentLines = content.split("\n");
  const searchLines = search.split("\n");
  if (searchLines.length === 0 || searchLines.length > contentLines.length) {
    return undefined;
  }

  const trimmedSearch = searchLines.map((l) => l.trim());
  const matches: Array<{ start: number; end: number }> = [];

  for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
    let allMatch = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (contentLines[i + j].trim() !== trimmedSearch[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      let start = 0;
      for (let k = 0; k < i; k++) {
        start += contentLines[k].length + 1;
      }
      let end = start;
      for (let k = 0; k < searchLines.length; k++) {
        end += contentLines[i + k].length + (k < searchLines.length - 1 ? 1 : 0);
      }
      matches.push({ start, end });
      if (matches.length > 1) {
        return undefined; // Ambiguous
      }
    }
  }

  return matches[0];
}

export function applyInsertLines(
  content: string,
  afterLine: number,
  text: string,
): { newContent: string; addedLines: number } {
  const useCrlf = content.includes("\r\n");
  const hadTrailingNewline = content.endsWith("\n");
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (afterLine < 0 || afterLine > lines.length) {
    throw new Error(`after_line ${afterLine} out of range (0..${lines.length}).`);
  }
  const insertLines = text.replace(/\r\n/g, "\n").split("\n");
  if (insertLines.length > 1 && insertLines[insertLines.length - 1] === "") {
    insertLines.pop();
  }
  const updatedLines = [...lines.slice(0, afterLine), ...insertLines, ...lines.slice(afterLine)];
  let joined = updatedLines.join("\n");
  if (hadTrailingNewline && !joined.endsWith("\n")) {
    joined += "\n";
  }
  return {
    newContent: useCrlf ? joined.replace(/\n/g, "\r\n") : joined,
    addedLines: insertLines.length,
  };
}

export function applyReplaceRange(
  content: string,
  startLine: number,
  endLine: number,
  newText: string,
  expectedOldText?: string,
): { newContent: string; replacedLines: number; newLines: number } {
  const useCrlf = content.includes("\r\n");
  const hadTrailingNewline = content.endsWith("\n");
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (startLine < 1 || endLine < startLine || endLine > lines.length) {
    throw new Error(
      `Invalid line range ${startLine}..${endLine} for file with ${lines.length} lines.`,
    );
  }
  const currentSlice = lines.slice(startLine - 1, endLine).join("\n");
  if (expectedOldText !== undefined) {
    const normExpected = expectedOldText.replace(/\r\n/g, "\n").replace(/\n$/, "");
    if (currentSlice !== normExpected) {
      throw new Error(
        `expected_old_text did not match lines ${startLine}-${endLine}. Current range:\n${currentSlice}`,
      );
    }
  }
  const replacementLines = newText.replace(/\r\n/g, "\n").split("\n");
  if (replacementLines.length > 1 && replacementLines[replacementLines.length - 1] === "") {
    replacementLines.pop();
  }
  const updatedLines = [
    ...lines.slice(0, startLine - 1),
    ...replacementLines,
    ...lines.slice(endLine),
  ];
  let joined = updatedLines.join("\n");
  if (hadTrailingNewline && !joined.endsWith("\n")) {
    joined += "\n";
  }
  return {
    newContent: useCrlf ? joined.replace(/\n/g, "\r\n") : joined,
    replacedLines: endLine - startLine + 1,
    newLines: replacementLines.length,
  };
}

export type PatchOperation =
  | { type: "add"; path: string; content: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; moveTo?: string; hunks: PatchHunk[] };

export interface PatchHunk {
  contextHeader?: string;
  lines: Array<{ kind: " " | "-" | "+"; text: string }>;
}

/**
 * Parses OpenCode's `*** Begin Patch` / `*** End Patch` format into structured operations.
 */
export function parseBeginPatch(patchText: string): PatchOperation[] {
  const rawLines = patchText.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < rawLines.length && rawLines[i].trim() === "") {
    i++;
  }
  if (i >= rawLines.length || !rawLines[i].startsWith("*** Begin Patch")) {
    throw new Error("Patch must start with '*** Begin Patch'.");
  }
  i++;

  const ops: PatchOperation[] = [];
  while (i < rawLines.length) {
    const line = rawLines[i];
    if (line.startsWith("*** End Patch")) {
      return ops;
    }

    if (line.startsWith("*** Add File: ")) {
      const filePath = line.slice("*** Add File: ".length).trim();
      i++;
      const added: string[] = [];
      while (i < rawLines.length && !rawLines[i].startsWith("*** ")) {
        const l = rawLines[i];
        if (l.startsWith("+")) {
          added.push(l.slice(1));
        } else if (l === "") {
          added.push("");
        } else {
          throw new Error(`Invalid line in Add File (${filePath}): expected '+' prefix.`);
        }
        i++;
      }
      ops.push({
        type: "add",
        path: filePath,
        content: added.length > 0 ? `${added.join("\n")}\n` : "",
      });
      continue;
    }

    if (line.startsWith("*** Delete File: ")) {
      const filePath = line.slice("*** Delete File: ".length).trim();
      i++;
      ops.push({ type: "delete", path: filePath });
      continue;
    }

    if (line.startsWith("*** Update File: ")) {
      const filePath = line.slice("*** Update File: ".length).trim();
      i++;
      let moveTo: string | undefined;
      if (i < rawLines.length && rawLines[i].startsWith("*** Move to: ")) {
        moveTo = rawLines[i].slice("*** Move to: ".length).trim();
        i++;
      }

      const hunks: PatchHunk[] = [];
      let currentHunk: PatchHunk | undefined;

      while (i < rawLines.length && !rawLines[i].startsWith("*** ")) {
        const l = rawLines[i];
        if (l.startsWith("@@")) {
          currentHunk = {
            contextHeader: l.slice(2).trim() || undefined,
            lines: [],
          };
          hunks.push(currentHunk);
          i++;
          continue;
        }
        if (!currentHunk) {
          if (l.trim() === "") {
            i++;
            continue;
          }
          currentHunk = { lines: [] };
          hunks.push(currentHunk);
        }
        if (l.startsWith("+") || l.startsWith("-") || l.startsWith(" ")) {
          currentHunk.lines.push({ kind: l[0] as " " | "-" | "+", text: l.slice(1) });
        } else if (l === "\\ No newline at end of file") {
          // ignore marker
        } else {
          currentHunk.lines.push({ kind: " ", text: l });
        }
        i++;
      }

      ops.push({ type: "update", path: filePath, moveTo, hunks });
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    throw new Error(`Unexpected patch directive: ${line}`);
  }

  throw new Error("Patch must end with '*** End Patch'.");
}

export type PatchMatchLevel = "exact" | "trimEnd" | "trimmed" | "unicode" | "contextAppend";

function normalizeUnicodeLine(line: string): string {
  return line
    .trim()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u00A0/g, " ")
    .replace(/[\u2013\u2014]/g, "-");
}

/**
 * Applies parsed Update File hunks to a file's text content and reports match levels.
 */
export function applyPatchHunksDetailed(
  content: string,
  hunks: PatchHunk[],
): { content: string; matchLevels: PatchMatchLevel[] } {
  const useCrlf = content.includes("\r\n");
  const hadTrailingNewline = content.endsWith("\n");
  let lines = content.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const matchLevels: PatchMatchLevel[] = [];

  for (const hunk of hunks) {
    const oldSeq = hunk.lines.filter((l) => l.kind !== "+").map((l) => l.text);
    const newSeq = hunk.lines.filter((l) => l.kind !== "-").map((l) => l.text);

    if (oldSeq.length === 0) {
      if (!hunk.contextHeader) {
        throw new Error("Pure-addition patch hunk requires an @@ contextHeader.");
      }
      const headerMatches: number[] = [];
      for (let idx = 0; idx < lines.length; idx++) {
        if (lines[idx].includes(hunk.contextHeader)) {
          headerMatches.push(idx);
        }
      }
      if (headerMatches.length === 0) {
        throw new Error(`Patch contextHeader '${hunk.contextHeader}' not found.`);
      }
      if (headerMatches.length > 1) {
        throw new Error(
          `Patch contextHeader '${hunk.contextHeader}' matched multiple lines: ${headerMatches
            .map((i) => i + 1)
            .join(", ")}.`,
        );
      }
      const insertAt = headerMatches[0] + 1;
      lines = [...lines.slice(0, insertAt), ...newSeq, ...lines.slice(insertAt)];
      matchLevels.push("contextAppend");
      continue;
    }

    let searchStart = 0;
    if (hunk.contextHeader) {
      const headerIdx = lines.findIndex((l) => l.includes(hunk.contextHeader!));
      if (headerIdx >= 0) {
        searchStart = headerIdx;
      }
    }

    const ladders: Array<{ level: PatchMatchLevel; norm: (s: string) => string }> = [
      { level: "exact", norm: (s) => s },
      { level: "trimEnd", norm: (s) => s.trimEnd() },
      { level: "trimmed", norm: (s) => s.trim() },
      { level: "unicode", norm: normalizeUnicodeLine },
    ];

    let matchIdx = -1;
    let matchedLevel: PatchMatchLevel | undefined;

    for (const { level, norm } of ladders) {
      let candidates = findAllSubsequences(lines, oldSeq, searchStart, norm);
      if (candidates.length === 0 && searchStart > 0) {
        candidates = findAllSubsequences(lines, oldSeq, 0, norm);
      }
      if (candidates.length > 1) {
        throw new Error(
          `Patch hunk matched multiple locations (lines ${candidates
            .map((c) => c + 1)
            .join(", ")}). Include more context.`,
        );
      }
      if (candidates.length === 1) {
        matchIdx = candidates[0];
        matchedLevel = level;
        break;
      }
    }

    if (matchIdx === -1 || !matchedLevel) {
      throw new Error(
        `Patch hunk failed to match${hunk.contextHeader ? ` near '${hunk.contextHeader}'` : ""}.`,
      );
    }

    matchLevels.push(matchedLevel);
    lines = [...lines.slice(0, matchIdx), ...newSeq, ...lines.slice(matchIdx + oldSeq.length)];
  }

  let joined = lines.join("\n");
  if (hadTrailingNewline && !joined.endsWith("\n")) {
    joined += "\n";
  }
  return {
    content: useCrlf ? joined.replace(/\n/g, "\r\n") : joined,
    matchLevels,
  };
}

/**
 * Applies parsed Update File hunks to a file's text content.
 */
export function applyPatchHunks(content: string, hunks: PatchHunk[]): string {
  return applyPatchHunksDetailed(content, hunks).content;
}

function findAllSubsequences(
  lines: string[],
  seq: string[],
  startIndex: number,
  normalize: (s: string) => string,
): number[] {
  const matches: number[] = [];
  const normSeq = seq.map(normalize);
  for (let i = startIndex; i <= lines.length - seq.length; i++) {
    let ok = true;
    for (let j = 0; j < seq.length; j++) {
      if (normalize(lines[i + j]) !== normSeq[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push(i);
    }
  }
  return matches;
}

export interface DeletedDirectoryFile {
  relativePath: string;
  contentBase64: string;
}

export interface EditSnapshot {
  kind?: "file" | "directory";
  path: string;
  previousContent: string | null;
  previousContentBase64?: string;
  expectedHashAfter?: string;
  existed: boolean;
  tool: string;
  timestamp: number;
  batchId?: string;
  createdDirectories?: string[];
  deletedDirectories?: string[];
  deletedFiles?: DeletedDirectoryFile[];
}

const DEFAULT_MAX_HISTORY_BYTES = 15 * 1024 * 1024; // 15 MiB total across undo + redo

function snapshotByteSize(snap: EditSnapshot): number {
  let bytes = snap.path.length * 2 + 128;
  if (snap.previousContent) {
    bytes += Buffer.byteLength(snap.previousContent, "utf8");
  }
  if (snap.previousContentBase64) {
    bytes += snap.previousContentBase64.length;
  }
  if (snap.deletedFiles) {
    for (const f of snap.deletedFiles) {
      bytes += f.relativePath.length + f.contentBase64.length;
    }
  }
  return bytes;
}

export class EditHistoryStore {
  private readonly stack: EditSnapshot[] = [];
  private readonly redoStack: EditSnapshot[] = [];
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly storageFilePath?: string;
  private readonly listeners = new Set<() => void>();
  private persistChain: Promise<void> = Promise.resolve();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  private totalBytes = 0;

  constructor(
    maxEntries = 30,
    storageFilePath?: string,
    maxTotalBytes = DEFAULT_MAX_HISTORY_BYTES,
  ) {
    this.maxEntries = maxEntries;
    this.maxTotalBytes = maxTotalBytes;
    this.storageFilePath = storageFilePath;
    if (storageFilePath) {
      this.loadFromDiskSync(storageFilePath);
      this.recomputeTotalBytes();
      this.enforceLimits();
    }
  }

  private recomputeTotalBytes(): void {
    this.totalBytes =
      this.stack.reduce((sum, s) => sum + snapshotByteSize(s), 0) +
      this.redoStack.reduce((sum, s) => sum + snapshotByteSize(s), 0);
  }

  private enforceLimits(): void {
    while (this.stack.length > this.maxEntries) {
      const removed = this.stack.shift()!;
      this.totalBytes -= snapshotByteSize(removed);
    }
    while (this.redoStack.length > this.maxEntries) {
      const removed = this.redoStack.shift()!;
      this.totalBytes -= snapshotByteSize(removed);
    }

    while (this.totalBytes > this.maxTotalBytes && this.redoStack.length > 0) {
      const removed = this.redoStack.shift()!;
      this.totalBytes -= snapshotByteSize(removed);
    }
    while (this.totalBytes > this.maxTotalBytes && this.stack.length > 1) {
      const removed = this.stack.shift()!;
      this.totalBytes -= snapshotByteSize(removed);
    }
    if (this.totalBytes < 0) {
      this.recomputeTotalBytes();
    }
  }

  private isValidSnapshot(item: unknown): item is EditSnapshot {
    return (
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as EditSnapshot).path === "string" &&
      typeof (item as EditSnapshot).tool === "string" &&
      typeof (item as EditSnapshot).timestamp === "number" &&
      typeof (item as EditSnapshot).existed === "boolean"
    );
  }

  private loadFromDiskSync(filePath: string): void {
    try {
      if (!fs.existsSync(filePath)) {
        return;
      }
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        this.stack.push(
          ...parsed
            .filter((item) => this.isValidSnapshot(item) && !isSensitivePath(item.path))
            .slice(-this.maxEntries),
        );
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as { undo?: unknown; redo?: unknown };
        if (Array.isArray(obj.undo)) {
          this.stack.push(
            ...obj.undo
              .filter((item) => this.isValidSnapshot(item) && !isSensitivePath(item.path))
              .slice(-this.maxEntries),
          );
        }
        if (Array.isArray(obj.redo)) {
          this.redoStack.push(
            ...obj.redo
              .filter((item) => this.isValidSnapshot(item) && !isSensitivePath(item.path))
              .slice(-this.maxEntries),
          );
        }
      }
    } catch {
      // Ignore corrupted history file
    }
  }

  private schedulePersist(): void {
    if (!this.storageFilePath) {
      return;
    }
    this.dirty = true;
    if (this.persistTimer) {
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistNow();
    }, 1_500);
    this.persistTimer.unref?.();
  }

  private persistNow(): void {
    if (!this.storageFilePath || !this.dirty) {
      return;
    }
    this.dirty = false;
    const targetPath = this.storageFilePath;
    const payload = {
      undo: this.stack.filter((s) => !isSensitivePath(s.path)),
      redo: this.redoStack.filter((s) => !isSensitivePath(s.path)),
    };
    this.persistChain = this.persistChain
      .then(async () => {
        await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        await fsp.writeFile(targetPath, JSON.stringify(payload), "utf8");
      })
      .catch(() => undefined);
  }

  async flushPersistence(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.persistNow();
    await this.persistChain;
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  record(snapshot: EditSnapshot): void {
    this.stack.push(snapshot);
    this.totalBytes += snapshotByteSize(snapshot);
    for (const r of this.redoStack) {
      this.totalBytes -= snapshotByteSize(r);
    }
    this.redoStack.length = 0;
    this.enforceLimits();
    this.schedulePersist();
    this.notify();
  }

  recordBatch(snapshots: EditSnapshot[]): void {
    if (snapshots.length === 0) {
      return;
    }
    for (const s of snapshots) {
      this.stack.push(s);
      this.totalBytes += snapshotByteSize(s);
    }
    for (const r of this.redoStack) {
      this.totalBytes -= snapshotByteSize(r);
    }
    this.redoStack.length = 0;
    this.enforceLimits();
    this.schedulePersist();
    this.notify();
  }

  /** Pushes snapshots back onto the undo stack (e.g. after a redo or failed undo) without clearing redo history. */
  restoreUndoBatch(snapshots: EditSnapshot[]): void {
    if (snapshots.length === 0) {
      return;
    }
    for (const s of snapshots) {
      this.stack.push(s);
      this.totalBytes += snapshotByteSize(s);
    }
    this.enforceLimits();
    this.schedulePersist();
    this.notify();
  }

  pushRedoBatch(snapshots: EditSnapshot[]): void {
    if (snapshots.length === 0) {
      return;
    }
    for (const s of snapshots) {
      this.redoStack.push(s);
      this.totalBytes += snapshotByteSize(s);
    }
    this.enforceLimits();
    this.schedulePersist();
    this.notify();
  }

  peekLatest(): EditSnapshot | undefined {
    return this.stack[this.stack.length - 1];
  }

  peekLatestRedo(): EditSnapshot | undefined {
    return this.redoStack[this.redoStack.length - 1];
  }

  get size(): number {
    return this.stack.length;
  }

  get redoSize(): number {
    return this.redoStack.length;
  }

  popLatest(targetPath?: string): EditSnapshot | undefined {
    if (!targetPath) {
      const popped = this.stack.pop();
      if (popped) {
        this.schedulePersist();
        this.notify();
      }
      return popped;
    }
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (this.stack[i].path === targetPath) {
        const popped = this.stack.splice(i, 1)[0];
        this.schedulePersist();
        this.notify();
        return popped;
      }
    }
    return undefined;
  }

  /**
   * Pops the most recent edit, or if the top entry has a `batchId` (and no `targetPath` is given),
   * pops all entries in that batch in reverse order so multi-file patches revert together.
   */
  popLatestBatch(targetPath?: string): EditSnapshot[] {
    if (targetPath) {
      const single = this.popLatest(targetPath);
      return single ? [single] : [];
    }
    return this.popBatchFrom(this.stack);
  }

  popLatestRedoBatch(targetPath?: string): EditSnapshot[] {
    if (targetPath) {
      for (let i = this.redoStack.length - 1; i >= 0; i--) {
        if (this.redoStack[i].path === targetPath) {
          const popped = this.redoStack.splice(i, 1)[0];
          this.schedulePersist();
          this.notify();
          return [popped];
        }
      }
      return [];
    }
    return this.popBatchFrom(this.redoStack);
  }

  private popBatchFrom(targetStack: EditSnapshot[]): EditSnapshot[] {
    const top = targetStack[targetStack.length - 1];
    if (!top) {
      return [];
    }
    if (!top.batchId) {
      const popped = targetStack.pop();
      if (popped) {
        this.schedulePersist();
        this.notify();
        return [popped];
      }
      return [];
    }
    const batchId = top.batchId;
    const batch: EditSnapshot[] = [];
    for (let i = targetStack.length - 1; i >= 0; i--) {
      if (targetStack[i].batchId === batchId) {
        batch.push(targetStack.splice(i, 1)[0]);
      }
    }
    if (batch.length > 0) {
      this.schedulePersist();
      this.notify();
    }
    return batch;
  }
}
