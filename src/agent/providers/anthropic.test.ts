import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAnthropicSseLines } from "./anthropic.js";

describe("AnthropicProvider SSE parser", () => {
  it("parses text_delta and tool_use blocks", async () => {
    async function* lines() {
      yield 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}';
      yield 'data: {"type":"content_block_start","content_block":{"type":"tool_use","id":"tu_1","name":"git_status"}}';
      yield 'data: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{}"}}';
      yield 'data: {"type":"content_block_stop"}';
      yield 'data: {"type":"message_stop"}';
    }

    const chunks = [];
    for await (const c of parseAnthropicSseLines(lines())) {
      chunks.push(c);
    }
    assert.equal(chunks[0].type, "text");
    assert.equal(chunks[1].type, "tool_call");
    if (chunks[1].type === "tool_call") {
      assert.equal(chunks[1].call.name, "git_status");
    }
    assert.equal(chunks[2].type, "done");
  });
});
