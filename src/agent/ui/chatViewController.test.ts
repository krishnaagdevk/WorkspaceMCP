import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChatViewStateController } from "./chatViewController.js";

describe("ChatViewStateController", () => {
  it("tracks streaming text, tool cards, usage, rate-limit banner, and cancellation", () => {
    const ctrl = new ChatViewStateController();
    const signal = ctrl.startRun("Fix bug", "ckpt-1");
    assert.equal(ctrl.state.running, true);
    assert.equal(ctrl.state.checkpointId, "ckpt-1");

    ctrl.applyEvent({ type: "rate_limit", message: "Rate limited, waiting 5s…", delayMs: 5000 });
    assert.equal(ctrl.state.rateLimitMessage, "Rate limited, waiting 5s…");

    ctrl.applyEvent({ type: "text", delta: "Checking" });
    assert.equal(ctrl.state.rateLimitMessage, undefined);
    assert.equal(ctrl.state.turns[1].text, "Checking");

    ctrl.applyEvent({
      type: "tool_start",
      call: { id: "c1", name: "read_file", arguments: { path: "a.ts" } },
    });
    ctrl.applyEvent({
      type: "tool_end",
      call: { id: "c1", name: "read_file", arguments: { path: "a.ts" } },
      result: "ok",
      isError: false,
      durationMs: 12,
    });
    assert.equal(ctrl.state.turns[1].toolCalls[0].durationMs, 12);

    ctrl.cancelRun();
    assert.equal(signal.aborted, true);
    assert.equal(ctrl.state.running, false);
  });
});
