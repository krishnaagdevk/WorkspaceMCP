import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseOpenAiSseLines } from "./openaiCompatible.js";

describe("OpenAiCompatibleProvider SSE parser", () => {
  it("accumulates split tool_call argument fragments and parses at end", async () => {
    async function* lines() {
      yield 'data: {"choices":[{"delta":{"content":"Working..."}}]}';
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}';
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"src/a.ts\\"}"}}]}}]}';
      yield 'data: {"usage":{"prompt_tokens":20,"completion_tokens":8}}';
      yield "data: [DONE]";
    }

    const chunks = [];
    for await (const c of parseOpenAiSseLines(lines())) {
      chunks.push(c);
    }
    assert.equal(chunks[0].type, "text");
    assert.equal(chunks[1].type, "usage");
    assert.equal(chunks[2].type, "tool_call");
    if (chunks[2].type === "tool_call") {
      assert.equal(chunks[2].call.name, "read_file");
      assert.deepEqual(chunks[2].call.arguments, { path: "src/a.ts" });
    }
    assert.equal(chunks[3].type, "done");
  });
});
