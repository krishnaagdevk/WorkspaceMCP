import { ProviderError } from "./types.js";

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (attempt: number, delayMs: number, error: ProviderError) => void;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn?: () => number;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Executes `fn` with jittered exponential backoff (capped at 60 s) on retryable ProviderErrors,
 * honoring `retryAfterMs` and `AbortSignal`.
 */
export async function withProviderRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 4;
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 60_000;
  const sleep = options.sleepFn ?? defaultSleep;
  const rand = options.randomFn ?? Math.random;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw new Error("Aborted");
    }
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!(err instanceof ProviderError) || !err.retryable || attempt === maxAttempts) {
        throw err;
      }
      const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      const jittered = Math.round(exp * (0.75 + rand() * 0.5));
      const delayMs = Math.min(maxDelayMs, Math.max(err.retryAfterMs ?? 0, jittered));
      options.onRetry?.(attempt, delayMs, err);
      await sleep(delayMs, options.signal);
    }
  }
  throw lastErr;
}
