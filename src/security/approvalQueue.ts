import { randomUUID } from "node:crypto";
import { WorkspaceMCPError } from "../core/errors.js";

export type ApprovalRisk = "normal" | "high";

export interface PendingApprovalInfo {
  id: string;
  operation: string;
  target: string;
  client: string;
  risk: ApprovalRisk;
  enqueuedAt: number;
}

export interface ApprovalEnqueueMeta {
  operation: string;
  target: string;
  client: string;
  risk: ApprovalRisk;
  isMutating?: boolean;
  maxPending?: number;
  denyCooldownMs?: number;
  onClientPaused?: (client: string, resume: () => void) => void;
}

export interface QueuedApprovalItem<T> {
  id: string;
  dedupeKey: string;
  operation: string;
  target: string;
  client: string;
  risk: ApprovalRisk;
  enqueuedAt: number;
  timeoutMs: number;
  run: (remainingMs: number, id: string) => Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

const HARD_QUEUE_CAP_MS = 120_000;
const PAUSE_WINDOW_MS = 120_000;
const PAUSE_THRESHOLD = 3;

/**
 * Serializes interactive approval prompts with opaque ids, flood limits,
 * denial cooldowns, per-client pause after repeated denials, and per-item deadlines.
 */
export class ApprovalQueue {
  private readonly queue: QueuedApprovalItem<unknown>[] = [];
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(pendingCount: number) => void>();
  private running = false;
  private activeCount = 0;
  private activeItem: PendingApprovalInfo | undefined;
  private readonly externalResolvers = new Map<string, (decision: "allow" | "deny") => void>();
  private readonly preDecided = new Map<string, "allow" | "deny">();
  private readonly recentDenials = new Map<string, number>();
  private readonly clientDenialTimes = new Map<string, number[]>();
  private readonly pausedClients = new Map<string, number>();

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  get pendingCount(): number {
    return this.activeCount + this.queue.length;
  }

  listPending(): PendingApprovalInfo[] {
    const out: PendingApprovalInfo[] = [];
    if (this.activeItem) {
      out.push(this.activeItem);
    }
    for (const q of this.queue) {
      out.push({
        id: q.id,
        operation: q.operation,
        target: q.target,
        client: q.client,
        risk: q.risk,
        enqueuedAt: q.enqueuedAt,
      });
    }
    return out;
  }

  isPendingId(id: string): boolean {
    if (this.activeItem?.id === id) {
      return true;
    }
    return this.queue.some((q) => q.id === id);
  }

  registerExternalResolver(id: string, resolver: (decision: "allow" | "deny") => void): () => void {
    const pre = this.preDecided.get(id);
    if (pre) {
      this.preDecided.delete(id);
      resolver(pre);
      return () => {};
    }
    this.externalResolvers.set(id, resolver);
    return () => {
      this.externalResolvers.delete(id);
    };
  }

  resolvePending(id: string, decision: "allow" | "deny"): boolean {
    const resolver = this.externalResolvers.get(id);
    if (resolver) {
      this.externalResolvers.delete(id);
      resolver(decision);
      return true;
    }
    if (this.queue.some((q) => q.id === id)) {
      this.preDecided.set(id, decision);
      return true;
    }
    return false;
  }

  resolveAllSafePending(): { approved: number; remainingHighRisk: number } {
    let approved = 0;
    let remainingHighRisk = 0;
    for (const item of this.listPending()) {
      if (item.risk === "high") {
        remainingHighRisk++;
        continue;
      }
      if (this.resolvePending(item.id, "allow")) {
        approved++;
      }
    }
    return { approved, remainingHighRisk };
  }

  resolveAllPending(decision: "allow" | "deny"): number {
    if (decision === "allow") {
      return this.resolveAllSafePending().approved;
    }
    let count = 0;
    for (const item of this.listPending()) {
      if (this.resolvePending(item.id, decision)) {
        count++;
      }
    }
    return count;
  }

  resumeClient(client: string): void {
    this.pausedClients.delete(client);
    this.clientDenialTimes.delete(client);
  }

  reset(): void {
    this.queue.length = 0;
    this.inFlight.clear();
    this.externalResolvers.clear();
    this.preDecided.clear();
    this.recentDenials.clear();
    this.clientDenialTimes.clear();
    this.pausedClients.clear();
    this.activeCount = 0;
    this.activeItem = undefined;
  }

  recordDenial(
    dedupeKey: string,
    client: string,
    onClientPaused?: (client: string, resume: () => void) => void,
  ): void {
    const now = this.nowFn();
    this.recentDenials.set(dedupeKey, now);

    const times = (this.clientDenialTimes.get(client) ?? []).filter(
      (t) => now - t < PAUSE_WINDOW_MS,
    );
    times.push(now);
    this.clientDenialTimes.set(client, times);

    if (times.length >= PAUSE_THRESHOLD) {
      const wasPaused = (this.pausedClients.get(client) ?? 0) > now;
      this.pausedClients.set(client, now + PAUSE_WINDOW_MS);
      if (!wasPaused && onClientPaused) {
        onClientPaused(client, () => this.resumeClient(client));
      }
    }
  }

  onPendingCountChange(listener: (pendingCount: number) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitPendingCount(): void {
    const count = this.pendingCount;
    for (const listener of this.listeners) {
      try {
        listener(count);
      } catch {
        // ignore listener errors
      }
    }
  }

  enqueue<T>(
    dedupeKey: string,
    timeoutMs: number,
    run: (remainingMs: number, id: string) => Promise<T>,
    meta: ApprovalEnqueueMeta,
  ): Promise<T> {
    const now = this.nowFn();
    const isMutating = meta.isMutating ?? true;

    // Check per-client pause for mutating calls
    const pausedUntil = this.pausedClients.get(meta.client);
    if (pausedUntil && pausedUntil > now && isMutating) {
      return Promise.reject(
        new WorkspaceMCPError(
          "USER_PERMISSION_DENIED",
          `${meta.client} is paused for 2 minutes after repeated denials.`,
        ),
      );
    }
    if (pausedUntil && pausedUntil <= now) {
      this.pausedClients.delete(meta.client);
    }

    // Check identical request denial cooldown
    const denyCooldownMs = meta.denyCooldownMs ?? 30_000;
    const lastDeniedAt = this.recentDenials.get(dedupeKey);
    if (lastDeniedAt !== undefined && denyCooldownMs > 0 && now - lastDeniedAt < denyCooldownMs) {
      return Promise.reject(
        new WorkspaceMCPError(
          "RECENTLY_DENIED",
          `An identical ${meta.operation} request was recently denied. Wait before retrying.`,
        ),
      );
    }

    const existing = this.inFlight.get(dedupeKey);
    if (existing) {
      return existing as Promise<T>;
    }

    const maxPending = meta.maxPending ?? 10;
    if (this.pendingCount >= maxPending) {
      return Promise.reject(
        new WorkspaceMCPError(
          "APPROVAL_QUEUE_FULL",
          `Approval queue is full (${maxPending} pending requests).`,
        ),
      );
    }

    const id = randomUUID();
    const promise = new Promise<T>((resolve, reject) => {
      this.queue.push({
        id,
        dedupeKey,
        operation: meta.operation,
        target: meta.target,
        client: meta.client,
        risk: meta.risk,
        enqueuedAt: now,
        timeoutMs,
        run: run as (remainingMs: number, id: string) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.emitPendingCount();
      void this.drain();
    }).finally(() => {
      this.inFlight.delete(dedupeKey);
      this.preDecided.delete(id);
    });

    this.inFlight.set(dedupeKey, promise);
    return promise;
  }

  private async drain(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        const now = this.nowFn();
        const capRemainingMs = item.enqueuedAt + HARD_QUEUE_CAP_MS - now;

        if (capRemainingMs <= 0) {
          this.emitPendingCount();
          item.reject(
            new WorkspaceMCPError(
              "USER_PERMISSION_DENIED",
              "Approval timed out while waiting in the queue.",
            ),
          );
          continue;
        }

        const effectiveTimeoutMs =
          item.timeoutMs > 0 ? Math.min(item.timeoutMs, capRemainingMs) : capRemainingMs;

        this.activeCount++;
        this.activeItem = {
          id: item.id,
          operation: item.operation,
          target: item.target,
          client: item.client,
          risk: item.risk,
          enqueuedAt: item.enqueuedAt,
        };
        this.emitPendingCount();
        try {
          const result = await item.run(effectiveTimeoutMs, item.id);
          item.resolve(result);
        } catch (err) {
          item.reject(err);
        } finally {
          this.activeCount--;
          this.activeItem = undefined;
          this.emitPendingCount();
        }
      }
    } finally {
      this.running = false;
    }
  }
}
