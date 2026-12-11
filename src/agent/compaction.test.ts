import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compactMessages } from "./compaction.js";
import type { LlmMessage } from "./types.js";

describe("compactMessages", () => {
  it("compacts older tool results while preserving tool call/result pairing and recent turns", () => {
    const messages: LlmMessage[] = [
      { role: "system", content: "Rules" },
      { role: "user", content: "Do work" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "a.ts" } }],
      },
      { role: "tool", toolCallId: "c1", toolName: "read_file", content: "x".repeat(4000) },
      ...Array.from({ length: 8 }, (_, i) => ({
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `turn ${i}`,
      })),
    ];

    const compacted = compactMessages(messages, 1000);
    assert.equal(compacted.length, messages.length);
    const oldToolMsg = compacted[3];
    assert.equal(oldToolMsg.toolCallId, "c1");
    assert.ok(oldToolMsg.content.startsWith("[compacted read_file"));
    assert.equal(compacted[compacted.length - 1].content, "turn 7");
  });
});
