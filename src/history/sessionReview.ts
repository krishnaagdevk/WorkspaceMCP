import type { FileRevision } from "./fileHistory.js";

export interface NetFileChange {
  path: string;
  /** Hash of the content before the first AI edit in range (null = file did not exist). */
  beforeHash: string | null;
  /** Hash of the content after the last AI edit in range (null = file was deleted). */
  afterHash: string | null;
  kind: "added" | "modified" | "deleted";
  revisions: number;
  tools: string[];
  clients: string[];
  lastTimestamp: number;
  binary: boolean;
}

/**
 * Collapses all revisions with seq > sinceSeq into one net change per file
 * (first "before" to last "after"). Files whose edits cancel out are dropped.
 */
export function computeNetChanges(revisions: FileRevision[], sinceSeq = 0): NetFileChange[] {
  const byPath = new Map<string, FileRevision[]>();
  for (const r of [...revisions].sort((a, b) => a.seq - b.seq)) {
    if (r.seq <= sinceSeq) {
      continue;
    }
    const list = byPath.get(r.path);
    if (list) {
      list.push(r);
    } else {
      byPath.set(r.path, [r]);
    }
  }

  const out: NetFileChange[] = [];
  for (const [path, list] of byPath) {
    const first = list[0];
    const last = list[list.length - 1];
    if (first.beforeHash === last.afterHash) {
      continue;
    }
    out.push({
      path,
      beforeHash: first.beforeHash,
      afterHash: last.afterHash,
      kind: first.beforeHash === null ? "added" : last.afterHash === null ? "deleted" : "modified",
      revisions: list.length,
      tools: [...new Set(list.map((r) => r.tool))],
      clients: [...new Set(list.map((r) => r.client))],
      lastTimestamp: last.timestamp,
      binary: list.some((r) => r.binary),
    });
  }
  return out.sort((a, b) => b.lastTimestamp - a.lastTimestamp);
}
