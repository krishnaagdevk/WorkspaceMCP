import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withProviderRetry } from "./retry.js";
import { ProviderError } from "./types.js";

describe("withProviderRetry", () => {
  it("honors retryAfterMs, caps at 60s, and stops on AbortSignal", async () => {
    const delays: number[] = [];
    let calls = 0;

    const result = await withProviderRetry(
      async () => {
        calls++;
        if (calls < 3) {
          throw new ProviderError("rate limited", true, calls === 1 ? 5000 : 120_000, 429);
        }
        return "ok";
      },
      {
        maxAttempts: 4,
        baseDelayMs: 100,
        maxDelayMs: 60_000,
        randomFn: () => 0.5,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
      },
    );

    assert.equal(result, "ok");
    assert.deepEqual(delays, [5000, 60_000]);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => withProviderRetry(async () => "never", { signal: ac.signal }),
      /Aborted/,
    );
  });
});
