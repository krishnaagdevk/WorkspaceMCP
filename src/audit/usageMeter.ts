export interface ClientUsage {
  client: string;
  callsToday: number;
  /** Approximate tool-output tokens returned to this client today (chars / 4). */
  tokensToday: number;
  sessionId?: string;
  sessionCalls: number;
  /** Approximate tool-output tokens in the current session: a proxy for chat context used by tools. */
  sessionTokens: number;
  lastActivity: number;
}

export type UsageLevel = "ok" | "warn" | "over";

interface State extends ClientUsage {
  day: string;
}

function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function estimateTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

/** budget <= 0 means "no budget". Warn at 80%, over at 100%. */
export function usageLevel(value: number, budget: number): UsageLevel {
  if (!(budget > 0)) {
    return "ok";
  }
  if (value >= budget) {
    return "over";
  }
  return value >= budget * 0.8 ? "warn" : "ok";
}

/**
 * In-memory per-client usage counters (resets on restart; ponytail: persist if long-term
 * history is needed). Free chat tiers do not expose their quota, so this measures what
 * WorkspaceMCP itself sends: call counts and approximate tool-output tokens.
 */
export class UsageMeter {
  private readonly clients = new Map<string, State>();
  private readonly listeners = new Set<() => void>();

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  record(input: { client: string; sessionId?: string; outputChars: number; now?: number }): void {
    const now = input.now ?? Date.now();
    const name = input.client || "unknown";
    let s = this.clients.get(name);
    if (!s) {
      s = {
        client: name,
        day: dayKey(now),
        callsToday: 0,
        tokensToday: 0,
        sessionCalls: 0,
        sessionTokens: 0,
        lastActivity: now,
      };
      this.clients.set(name, s);
    }
    const today = dayKey(now);
    if (s.day !== today) {
      s.day = today;
      s.callsToday = 0;
      s.tokensToday = 0;
    }
    if (input.sessionId !== s.sessionId) {
      s.sessionId = input.sessionId;
      s.sessionCalls = 0;
      s.sessionTokens = 0;
    }
    const tokens = estimateTokens(input.outputChars);
    s.callsToday++;
    s.sessionCalls++;
    s.tokensToday += tokens;
    s.sessionTokens += tokens;
    s.lastActivity = now;
    for (const l of this.listeners) {
      l();
    }
  }

  snapshot(now = Date.now()): ClientUsage[] {
    const today = dayKey(now);
    return [...this.clients.values()]
      .map(({ day, ...usage }) =>
        day === today ? usage : { ...usage, callsToday: 0, tokensToday: 0 },
      )
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }

  reset(): void {
    this.clients.clear();
    for (const l of this.listeners) {
      l();
    }
  }
}
