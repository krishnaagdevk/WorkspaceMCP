import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActivityBus } from "./activityBus.js";

describe("ActivityBus", () => {
  it("records bounded events, returns newest first, and notifies listeners", () => {
    const bus = new ActivityBus(3);
    const seen: string[] = [];
    const sub = bus.onDidRecord((ev) => seen.push(ev.tool));

    bus.record({
      timestamp: 1,
      tool: "read_file",
      client: "Claude",
      status: "ALLOWED",
      durationMs: 5,
    });
    bus.record({
      timestamp: 2,
      tool: "edit_file",
      client: "Claude",
      status: "ALLOWED",
      durationMs: 12,
    });
    bus.record({
      timestamp: 3,
      tool: "run_command",
      client: "Claude",
      status: "DENIED",
      durationMs: 100,
    });
    bus.record({
      timestamp: 4,
      tool: "git_status",
      client: "Gemini",
      status: "ALLOWED",
      durationMs: 8,
    });

    assert.deepEqual(seen, ["read_file", "edit_file", "run_command", "git_status"]);
    assert.deepEqual(
      bus.recent(10).map((e) => e.tool),
      ["git_status", "run_command", "edit_file"],
    );

    bus.clear();
    assert.equal(bus.recent(10).length, 0);
    sub.dispose();
  });

  it("tracks in-flight calls and notifies on change", () => {
    const bus = new ActivityBus(5);
    let changes = 0;
    bus.onDidChange(() => changes++);
    const end = bus.begin({ tool: "run_command", client: "Gemini" });
    assert.deepEqual(
      bus.inFlight().map((c) => c.tool),
      ["run_command"],
    );
    end();
    end(); // idempotent
    assert.equal(bus.inFlight().length, 0);
    assert.equal(changes, 2);
  });
});
