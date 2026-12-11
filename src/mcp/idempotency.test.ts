import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeIdempotencyKey, IdempotencyStore } from "./idempotency.js";

describe("IdempotencyStore", () => {
  it("replays identical mutating calls and invalidates when file hash changes", async () => {
    const store = new IdempotencyStore();
    let currentHash = "hash_v1";
    let calls = 0;

    const key = computeIdempotencyKey({
      tokenId: "tok1",
      toolName: "insert_lines",
      args: { path: "a.ts", line: 1, content: "x" },
    });

    const runCall = () =>
      store.execute({
        key,
        affectedPaths: ["a.ts"],
        resolveHashes: async (paths) => paths.map((p) => ({ path: p, sha256: currentHash })),
        run: async () => {
          calls++;
          currentHash = `hash_after_${calls}`;
          return { content: [{ type: "text", text: JSON.stringify({ inserted: true }) }] };
        },
      });

    const first = await runCall();
    assert.equal(calls, 1);
    assert.doesNotMatch(first.content?.[0].text ?? "", /replayed/);

    // Identical retry -> replayed without re-running
    const second = await runCall();
    assert.equal(calls, 1);
    assert.match(second.content?.[0].text ?? "", /"replayed": true/);

    // Simulate user undo (file hash changed on disk) -> executes again
    currentHash = "hash_v1";
    const third = await runCall();
    assert.equal(calls, 2);
    assert.doesNotMatch(third.content?.[0].text ?? "", /replayed/);
  });

  it("never replays errors", async () => {
    const store = new IdempotencyStore();
    let calls = 0;
    const key = computeIdempotencyKey({
      tokenId: "tok1",
      toolName: "edit_file",
      args: { path: "a.ts" },
    });

    const r1 = await store.execute({
      key,
      affectedPaths: [],
      resolveHashes: async () => [],
      run: async () => {
        calls++;
        return { isError: true, content: [{ type: "text", text: "boom" }] };
      },
    });
    assert.equal(r1.isError, true);

    await store.execute({
      key,
      affectedPaths: [],
      resolveHashes: async () => [],
      run: async () => {
        calls++;
        return { content: [{ type: "text", text: "ok" }] };
      },
    });
    assert.equal(calls, 2);
  });
});
