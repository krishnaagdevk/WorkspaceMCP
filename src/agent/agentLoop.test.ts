import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runAgent } from "./agentLoop.js";
import { FakeLlmProvider } from "./providers/fake.js";
import type { AgentToolExecutor } from "./toolBridge.js";

function makeFakeTools(
  handlers: Record<string, () => { text: string; isError: boolean }>,
): AgentToolExecutor {
  return {
    async listTools() {
      return [
        { name: "read_file", description: "read", inputSchema: {}, readOnly: true },
        { name: "edit_file", description: "edit", inputSchema: {}, readOnly: false },
        { name: "run_checks", description: "checks", inputSchema: {}, readOnly: true },
      ];
    },
    async callTool(name) {
      const fn = handlers[name];
      return fn ? fn() : { text: "ok", isError: false };
    },
    async close() {},
  };
}

describe("runAgent", () => {
  it("completes normal read -> stop flow", async () => {
    const provider = new FakeLlmProvider([
      [
        { type: "tool_call", call: { id: "1", name: "read_file", arguments: { path: "a.ts" } } },
        { type: "done", finishReason: "tool_calls" },
      ],
      [
        { type: "text", delta: "Done!" },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const res = await runAgent({
      provider,
      tools: makeFakeTools({ read_file: () => ({ text: "content", isError: false }) }),
      task: "Read a.ts",
      signal: new AbortController().signal,
    });
    assert.equal(res.reason, "stop");
    assert.equal(res.finalText, "Done!");
  });

  it("stops after 3 unknown tool repair attempts", async () => {
    const provider = new FakeLlmProvider([
      [
        { type: "tool_call", call: { id: "1", name: "bad_tool_1", arguments: {} } },
        { type: "done", finishReason: "tool_calls" },
      ],
      [
        { type: "tool_call", call: { id: "2", name: "bad_tool_2", arguments: {} } },
        { type: "done", finishReason: "tool_calls" },
      ],
      [
        { type: "tool_call", call: { id: "3", name: "bad_tool_3", arguments: {} } },
        { type: "done", finishReason: "tool_calls" },
      ],
    ]);
    const res = await runAgent({
      provider,
      tools: makeFakeTools({}),
      task: "Test repair limit",
      signal: new AbortController().signal,
    });
    assert.equal(res.reason, "repair_limit");
  });

  it("detects stuck repeated calls and aborts after warning", async () => {
    const sameTurn = [
      {
        type: "tool_call" as const,
        call: { id: "1", name: "read_file", arguments: { path: "x.ts" } },
      },
      { type: "done" as const, finishReason: "tool_calls" as const },
    ];
    const provider = new FakeLlmProvider([sameTurn, sameTurn, sameTurn, sameTurn]);
    const res = await runAgent({
      provider,
      tools: makeFakeTools({}),
      task: "Test stuck",
      signal: new AbortController().signal,
    });
    assert.equal(res.reason, "stuck");
  });

  it("injects verification reminder after mutating tool without check", async () => {
    const provider = new FakeLlmProvider([
      [
        { type: "tool_call", call: { id: "1", name: "edit_file", arguments: {} } },
        { type: "done", finishReason: "tool_calls" },
      ],
      [
        { type: "text", delta: "All done" },
        { type: "done", finishReason: "stop" },
      ],
      [
        { type: "tool_call", call: { id: "2", name: "run_checks", arguments: {} } },
        { type: "done", finishReason: "tool_calls" },
      ],
      [
        { type: "text", delta: "Verified!" },
        { type: "done", finishReason: "stop" },
      ],
    ]);
    const res = await runAgent({
      provider,
      tools: makeFakeTools({}),
      task: "Edit and verify",
      signal: new AbortController().signal,
    });
    assert.equal(res.reason, "stop");
    assert.equal(res.finalText, "Verified!");
  });

  it("enforces maxIterations and AbortSignal", async () => {
    const loopTurn = [
      {
        type: "tool_call" as const,
        call: { id: "1", name: "read_file", arguments: { path: "a.ts" } },
      },
      { type: "done" as const, finishReason: "tool_calls" as const },
    ];
    const p1 = new FakeLlmProvider([loopTurn, loopTurn, loopTurn]);
    const r1 = await runAgent({
      provider: p1,
      tools: makeFakeTools({}),
      task: "Max iter",
      signal: new AbortController().signal,
      limits: { maxIterations: 2 },
    });
    assert.equal(r1.reason, "max_iterations");

    const ac = new AbortController();
    ac.abort();
    const r2 = await runAgent({
      provider: new FakeLlmProvider([]),
      tools: makeFakeTools({}),
      task: "Aborted",
      signal: ac.signal,
    });
    assert.equal(r2.reason, "aborted");
  });
});
