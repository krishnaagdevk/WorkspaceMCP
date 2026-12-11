export type ActivityStatus = "ALLOWED" | "DENIED" | "ERROR";

export interface ActivityEvent {
  timestamp: number;
  tool: string;
  path?: string;
  client: string;
  status: ActivityStatus;
  durationMs: number;
  detail?: string;
}

export interface InFlightCall {
  id: number;
  tool: string;
  path?: string;
  client: string;
  startedAt: number;
}

export class ActivityBus {
  private readonly running = new Map<number, InFlightCall>();
  private nextCallId = 1;
  private readonly changeListeners = new Set<() => void>();

  private readonly events: ActivityEvent[] = [];
  private readonly maxEvents: number;
  private readonly listeners = new Set<(event: ActivityEvent) => void>();

  constructor(maxEvents = 50) {
    this.maxEvents = maxEvents;
  }

  onDidRecord(listener: (event: ActivityEvent) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Fires when a call starts, finishes, is recorded, or the log is cleared. */
  onDidChange(listener: () => void): { dispose(): void } {
    this.changeListeners.add(listener);
    return { dispose: () => this.changeListeners.delete(listener) };
  }

  private notifyChange(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  /** Marks a tool call as running; call the returned function when it ends (idempotent). */
  begin(call: Omit<InFlightCall, "id" | "startedAt">): () => void {
    const id = this.nextCallId++;
    this.running.set(id, { ...call, id, startedAt: Date.now() });
    this.notifyChange();
    return () => {
      if (this.running.delete(id)) {
        this.notifyChange();
      }
    };
  }

  inFlight(): InFlightCall[] {
    return [...this.running.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  record(event: ActivityEvent): void {
    this.events.push(event);
    while (this.events.length > this.maxEvents) {
      this.events.shift();
    }
    for (const listener of this.listeners) {
      listener(event);
    }
    this.notifyChange();
  }

  recent(limit = 10): ActivityEvent[] {
    if (limit <= 0) {
      return [];
    }
    return this.events.slice(-limit).reverse();
  }

  clear(): void {
    this.events.length = 0;
    this.notifyChange();
  }
}
