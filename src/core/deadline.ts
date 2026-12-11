import { AsyncLocalStorage } from "node:async_hooks";
import { WorkspaceMCPError } from "./errors.js";

interface DeadlineContext {
  signal: AbortSignal;
  pause: () => void;
  resume: () => void;
}

const deadlineStorage = new AsyncLocalStorage<DeadlineContext>();

export function getCurrentDeadlineSignal(): AbortSignal | undefined {
  return deadlineStorage.getStore()?.signal;
}

export function throwIfDeadlineAborted(explicitSignal?: AbortSignal): void {
  const signal = explicitSignal ?? getCurrentDeadlineSignal();
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof WorkspaceMCPError) {
      throw reason;
    }
    throw new WorkspaceMCPError("TIMEOUT", "Operation was aborted after deadline or disconnect.");
  }
}

export async function runWithDeadlinePause<T>(fn: () => Promise<T>): Promise<T> {
  const ctx = deadlineStorage.getStore();
  if (!ctx) {
    return fn();
  }
  ctx.pause();
  try {
    return await fn();
  } finally {
    ctx.resume();
  }
}

/**
 * Wraps a tool operation with a hard deadline and AbortSignal so a hung provider,
 * client disconnect, or expired approval aborts cleanly instead of applying late changes.
 */
export function withDeadline<T>(
  toolName: string,
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
  options?: { signal?: AbortSignal; maxTotalWithApprovalMs?: number },
): Promise<T> {
  const controller = new AbortController();
  const externalSignal = options?.signal;

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
      return Promise.reject(
        new WorkspaceMCPError("TIMEOUT", `Tool ${toolName} aborted because client disconnected.`),
      );
    }
  }

  if (!Number.isFinite(ms) || ms <= 0) {
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    return deadlineStorage
      .run({ signal: controller.signal, pause: () => {}, resume: () => {} }, () =>
        fn(controller.signal),
      )
      .finally(() => externalSignal?.removeEventListener("abort", onExternalAbort));
  }

  const maxTotalMs = options?.maxTotalWithApprovalMs ?? 50_000;
  const startedAt = Date.now();

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let remainingMs = ms;
    let lastResumedAt = Date.now();
    let paused = false;
    let activeTimer: ReturnType<typeof setTimeout> | undefined;
    let approvalCapTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = undefined;
      }
      if (approvalCapTimer) {
        clearTimeout(approvalCapTimer);
        approvalCapTimer = undefined;
      }
      externalSignal?.removeEventListener("abort", onExternalAbort);
    };

    const fail = (err: WorkspaceMCPError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      controller.abort(err);
      reject(err);
    };

    const onExternalAbort = () => {
      fail(
        new WorkspaceMCPError("TIMEOUT", `Tool ${toolName} aborted because client disconnected.`),
      );
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const startActiveTimer = (waitMs: number) => {
      if (activeTimer) {
        clearTimeout(activeTimer);
      }
      if (waitMs <= 0) {
        const secs = Math.max(1, Math.round(ms / 1000));
        fail(new WorkspaceMCPError("TIMEOUT", `Tool ${toolName} timed out after ${secs} s`));
        return;
      }
      activeTimer = setTimeout(() => {
        const secs = Math.max(1, Math.round(ms / 1000));
        fail(new WorkspaceMCPError("TIMEOUT", `Tool ${toolName} timed out after ${secs} s`));
      }, waitMs);
      activeTimer.unref?.();
    };

    const pause = () => {
      if (settled || paused) {
        return;
      }
      paused = true;
      remainingMs = Math.max(0, remainingMs - (Date.now() - lastResumedAt));
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = undefined;
      }
      const totalElapsed = Date.now() - startedAt;
      const capRemaining = maxTotalMs - totalElapsed;
      if (capRemaining <= 0) {
        fail(
          new WorkspaceMCPError(
            "APPROVAL_PENDING",
            `Tool ${toolName} exceeded ${Math.round(maxTotalMs / 1000)}s waiting for approval.`,
          ),
        );
        return;
      }
      approvalCapTimer = setTimeout(() => {
        fail(
          new WorkspaceMCPError(
            "APPROVAL_PENDING",
            `Tool ${toolName} exceeded ${Math.round(maxTotalMs / 1000)}s waiting for approval.`,
          ),
        );
      }, capRemaining);
      approvalCapTimer.unref?.();
    };

    const resume = () => {
      if (settled || !paused) {
        return;
      }
      paused = false;
      if (approvalCapTimer) {
        clearTimeout(approvalCapTimer);
        approvalCapTimer = undefined;
      }
      lastResumedAt = Date.now();
      startActiveTimer(remainingMs);
    };

    startActiveTimer(remainingMs);

    deadlineStorage
      .run({ signal: controller.signal, pause, resume }, () => fn(controller.signal))
      .then(
        (val) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve(val);
        },
        (err) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(err);
        },
      );
  });
}
