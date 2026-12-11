import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ApprovalQueue } from "./approvalQueue.js";
import { WorkspaceMCPError } from "../core/errors.js";

describe("ApprovalQueue", () => {
  it("leaves high-risk items pending when resolveAllSafePending is called", async () => {
    const q = new ApprovalQueue();
    let safeResolved = false;
    let highResolved = false;

    const p1 = q.enqueue(
      "hash-edit",
      5000,
      async (_rem, id) =>
        new Promise<string>((resolve) => {
          q.registerExternalResolver(id, (d) => {
            safeResolved = true;
            resolve(d);
          });
        }),
      { operation: "edit_file", target: "a.ts", client: "c1", risk: "normal" },
    );

    const p2 = q.enqueue(
      "hash-delete",
      5000,
      async (_rem, id) =>
        new Promise<string>((resolve) => {
          q.registerExternalResolver(id, (d) => {
            highResolved = true;
            resolve(d);
          });
        }),
      { operation: "delete_file", target: "a.ts", client: "c1", risk: "high" },
    );

    const summary = q.resolveAllSafePending();
    assert.equal(summary.approved, 1);
    assert.equal(summary.remainingHighRisk, 1);
    assert.equal(await p1, "allow");
    assert.equal(safeResolved, true);
    assert.equal(highResolved, false);

    // Now resolve the high-risk one explicitly
    const pending = q.listPending();
    assert.equal(pending.length, 1);
    assert.equal(q.resolvePending(pending[0].id, "deny"), true);
    assert.equal(await p2, "deny");
  });

  it("rejects the 11th pending request with APPROVAL_QUEUE_FULL", async () => {
    const q = new ApprovalQueue();
    const pending: Array<Promise<string>> = [];
    for (let i = 0; i < 10; i++) {
      pending.push(
        q.enqueue(
          `hash-${i}`,
          5000,
          async (_rem, id) =>
            new Promise<string>((resolve) => {
              q.registerExternalResolver(id, (d) => resolve(d));
            }),
          {
            operation: "edit_file",
            target: `f${i}.ts`,
            client: "c1",
            risk: "normal",
            maxPending: 10,
          },
        ),
      );
    }

    await assert.rejects(
      () =>
        q.enqueue("hash-11", 5000, async () => "allow", {
          operation: "edit_file",
          target: "f11.ts",
          client: "c1",
          risk: "normal",
          maxPending: 10,
        }),
      (err: unknown) => err instanceof WorkspaceMCPError && err.code === "APPROVAL_QUEUE_FULL",
    );

    q.resolveAllPending("deny");
    await Promise.all(pending);
  });

  it("enforces deny cooldown and pauses client after 3 denials in 2 minutes", async () => {
    let now = 1_000_000;
    const q = new ApprovalQueue(() => now);
    let pausedCount = 0;

    q.recordDenial("hash-a", "c1", () => {
      pausedCount++;
    });

    await assert.rejects(
      () =>
        q.enqueue("hash-a", 5000, async () => "allow", {
          operation: "edit_file",
          target: "a.ts",
          client: "c1",
          risk: "normal",
          denyCooldownMs: 30_000,
        }),
      (err: unknown) => err instanceof WorkspaceMCPError && err.code === "RECENTLY_DENIED",
    );

    now += 1000;
    q.recordDenial("hash-b", "c1", () => {
      pausedCount++;
    });
    now += 1000;
    q.recordDenial("hash-c", "c1", () => {
      pausedCount++;
    });

    assert.equal(pausedCount, 1);

    await assert.rejects(
      () =>
        q.enqueue("hash-d", 5000, async () => "allow", {
          operation: "edit_file",
          target: "d.ts",
          client: "c1",
          risk: "normal",
        }),
      (err: unknown) => err instanceof WorkspaceMCPError && err.code === "USER_PERMISSION_DENIED",
    );
  });
});
