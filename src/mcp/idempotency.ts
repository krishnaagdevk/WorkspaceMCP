import { createHash } from "node:crypto";

export interface RecordedFileHash {
  path: string;
  sha256: string | null;
}

export interface IdempotencyEntry<T> {
  result: T;
  fileHashes: RecordedFileHash[];
  storedAt: number;
}

export type HashResolver = (paths: string[]) => Promise<RecordedFileHash[]>;

export function computeIdempotencyKey(opts: {
  tokenId: string;
  toolName: string;
  args: unknown;
  requestId?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        tokenId: opts.tokenId,
        toolName: opts.toolName,
        key: opts.requestId ? { request_id: opts.requestId } : (opts.args ?? {}),
      }),
    )
    .digest("hex");
}

function appendReplayedFlag<
  T extends { content?: Array<{ type: string; text?: string }>; isError?: boolean },
>(result: T): T {
  if (!result.content || result.content.length === 0) {
    return result;
  }
  const clonedContent = result.content.map((c) => ({ ...c }));
  const last = clonedContent[clonedContent.length - 1];
  if (last && last.type === "text" && typeof last.text === "string") {
    try {
      const parsed = JSON.parse(last.text) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsed.replayed = true;
        last.text = JSON.stringify(parsed, null, 2);
        return { ...result, content: clonedContent };
      }
    } catch {
      // Plain text response
    }
    last.text = `${last.text}\n\n[replayed: true]`;
  }
  return { ...result, content: clonedContent };
}

/**
 * Deduplicates concurrent identical mutating tool calls and replays recent
 * successful results within a 2-minute window when affected files are unchanged.
 */
export class IdempotencyStore<
  T extends { content?: Array<{ type: string; text?: string }>; isError?: boolean } = {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  },
> {
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly completed = new Map<string, IdempotencyEntry<T>>();

  constructor(
    private readonly ttlMs = 120_000,
    private readonly maxEntries = 100,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  private prune(): void {
    const now = this.nowFn();
    for (const [k, v] of this.completed.entries()) {
      if (now - v.storedAt > this.ttlMs) {
        this.completed.delete(k);
      }
    }
    while (this.completed.size > this.maxEntries) {
      const oldest = this.completed.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.completed.delete(oldest);
    }
  }

  async execute(opts: {
    key: string;
    affectedPaths: string[];
    resolveHashes: HashResolver;
    run: () => Promise<T>;
  }): Promise<T> {
    this.prune();

    const active = this.inFlight.get(opts.key);
    if (active) {
      const res = await active;
      return res.isError ? res : appendReplayedFlag(res);
    }

    const cached = this.completed.get(opts.key);
    if (cached && this.nowFn() - cached.storedAt <= this.ttlMs) {
      if (cached.fileHashes.length === 0) {
        return appendReplayedFlag(cached.result);
      }
      const currentHashes = await opts.resolveHashes(cached.fileHashes.map((f) => f.path));
      const allMatch = cached.fileHashes.every(
        (rec, idx) => currentHashes[idx]?.sha256 === rec.sha256,
      );
      if (allMatch) {
        return appendReplayedFlag(cached.result);
      }
      this.completed.delete(opts.key);
    }

    const promise = opts
      .run()
      .then(async (res) => {
        if (!res.isError) {
          const fileHashes =
            opts.affectedPaths.length > 0 ? await opts.resolveHashes(opts.affectedPaths) : [];
          this.completed.set(opts.key, {
            result: res,
            fileHashes,
            storedAt: this.nowFn(),
          });
          this.prune();
        }
        return res;
      })
      .finally(() => {
        this.inFlight.delete(opts.key);
      });

    this.inFlight.set(opts.key, promise);
    return promise;
  }

  clear(): void {
    this.inFlight.clear();
    this.completed.clear();
  }
}
