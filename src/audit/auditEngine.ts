import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";
import { redactSecrets } from "../execution/outputRedaction.js";

export type AuditResult = "ALLOWED" | "DENIED" | "APPROVED" | "ERROR";
export type AuditDecisionSource =
  "auto" | "session-grant" | "user-allow" | "user-deny" | "timeout" | "policy";

export interface AuditRecord {
  timestamp: string;
  operation: string;
  path?: string;
  client?: string;
  permission?: string;
  result: AuditResult;
  durationMs?: number;
  detail?: string;
  sessionId?: string;
  tokenId?: string;
  tokenName?: string;
  risk?: "normal" | "high";
  decision?: AuditDecisionSource;
  command?: string;
  files?: string[];
  exitCode?: number | null;
}

const MAX_FILE_BYTES = 2.5 * 1024 * 1024; // 5 MB max across audit.jsonl + audit.1.jsonl
const ROTATE_CHECK_INTERVAL = 50;
const SESSION_IDLE_MS = 30 * 60 * 1000;

const tokenSessionState = new Map<string, { sessionId: string; lastSeen: number }>();

export function sanitizeSessionHeader(raw: string | string[] | undefined): string | undefined {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) {
    return undefined;
  }
  const trimmed = val.trim().slice(0, 64);
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function resolveSessionId(options: {
  headerSession?: string | string[];
  argSession?: string;
  tokenId?: string;
  now?: number;
}): string {
  const explicit =
    sanitizeSessionHeader(options.headerSession) ?? sanitizeSessionHeader(options.argSession);
  if (explicit) {
    return explicit;
  }
  const key = options.tokenId ?? "anonymous";
  const now = options.now ?? Date.now();
  const prev = tokenSessionState.get(key);
  if (prev && now - prev.lastSeen < SESSION_IDLE_MS) {
    prev.lastSeen = now;
    return prev.sessionId;
  }
  const nextId = `ses_${randomUUID().slice(0, 12)}`;
  tokenSessionState.set(key, { sessionId: nextId, lastSeen: now });
  return nextId;
}

export class AuditEngine {
  private readonly logPath: string;
  private readonly archivePath: string;
  private enabled: boolean;
  private writeCount = 0;
  private dirEnsured = false;

  constructor(
    private readonly globalStorageUri: vscode.Uri,
    enabled: boolean,
  ) {
    this.logPath = path.join(globalStorageUri.fsPath, "audit.jsonl");
    this.archivePath = path.join(globalStorageUri.fsPath, "audit.1.jsonl");
    this.enabled = enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  async record(entry: Omit<AuditRecord, "timestamp">): Promise<void> {
    if (!this.enabled) {
      return;
    }
    const sanitized: AuditRecord = {
      timestamp: new Date().toISOString(),
      ...entry,
      ...(entry.path ? { path: redactSecrets(entry.path).slice(0, 300) } : {}),
      ...(entry.detail ? { detail: redactSecrets(entry.detail).slice(0, 500) } : {}),
      ...(entry.command ? { command: redactSecrets(entry.command).slice(0, 500) } : {}),
      ...(entry.files
        ? { files: entry.files.slice(0, 20).map((f) => redactSecrets(f).slice(0, 200)) }
        : {}),
    };
    if (!this.dirEnsured) {
      await fs.mkdir(path.dirname(this.logPath), { recursive: true });
      this.dirEnsured = true;
    }
    await fs.appendFile(this.logPath, `${JSON.stringify(sanitized)}\n`, "utf8");
    this.writeCount++;
    if (this.writeCount % ROTATE_CHECK_INTERVAL === 0) {
      await this.rotateIfNeeded();
    }
  }

  async readRecent(limit = 100): Promise<AuditRecord[]> {
    const records: AuditRecord[] = [];
    for (const file of [this.archivePath, this.logPath]) {
      try {
        const raw = await fs.readFile(file, "utf8");
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          try {
            records.push(JSON.parse(line) as AuditRecord);
          } catch {
            // skip malformed line
          }
        }
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw err;
        }
      }
    }
    return records.slice(-limit);
  }

  async clear(): Promise<void> {
    await fs.unlink(this.logPath).catch(() => undefined);
    await fs.unlink(this.archivePath).catch(() => undefined);
  }

  private async rotateIfNeeded(): Promise<void> {
    try {
      const st = await fs.stat(this.logPath);
      if (st.size <= MAX_FILE_BYTES) {
        return;
      }
      await fs.unlink(this.archivePath).catch(() => undefined);
      await fs.rename(this.logPath, this.archivePath);
    } catch {
      // ignore rotation errors
    }
  }
}
