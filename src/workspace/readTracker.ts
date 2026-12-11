import { WorkspaceMCPError } from "../core/errors.js";

export type ReadCheckStatus = "ok" | "never_read" | "stale";

/**
 * Tracks files read in the current server process (LRU capped) so mutating tools
 * can enforce read-before-edit and detect stale assumptions.
 */
export class ReadTracker {
  private readonly entries = new Map<string, string>();

  constructor(private readonly maxEntries = 500) {}

  get size(): number {
    return this.entries.size;
  }

  recordRead(displayPath: string, sha256: string): void {
    const key = displayPath.replace(/\\/g, "/");
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, sha256);
  }

  check(displayPath: string, currentSha256: string): ReadCheckStatus {
    const key = displayPath.replace(/\\/g, "/");
    const recorded = this.entries.get(key);
    if (recorded === undefined) {
      return "never_read";
    }
    // Refresh LRU position on check
    this.entries.delete(key);
    this.entries.set(key, recorded);
    return recorded === currentSha256 ? "ok" : "stale";
  }

  clear(): void {
    this.entries.clear();
  }
}

export function buildReadRequiredError(
  displayPath: string,
  status: "never_read" | "stale",
  _currentContent: string,
  currentSha256: string,
): WorkspaceMCPError {
  const reason =
    status === "never_read"
      ? `File '${displayPath}' has not been read in this session.`
      : `File '${displayPath}' changed on disk since you last read it.`;
  return new WorkspaceMCPError(
    "READ_REQUIRED",
    `${reason} Call read_file first (sha256: ${currentSha256}).`,
  );
}
