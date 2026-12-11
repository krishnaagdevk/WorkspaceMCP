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

export class ActivityBus {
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

  record(event: ActivityEvent): void {
    this.events.push(event);
    while (this.events.length > this.maxEvents) {
      this.events.shift();
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  recent(limit = 10): ActivityEvent[] {
    if (limit <= 0) {
      return [];
    }
    return this.events.slice(-limit).reverse();
  }

  clear(): void {
    this.events.length = 0;
  }
}
