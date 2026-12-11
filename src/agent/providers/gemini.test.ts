import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseGeminiRetryDelayMs, parseGeminiSseLines } from "./gemini.js";

describe("GeminiProvider SSE parser", () => {
  it("parses text, functionCall, usage, and retryDelay", async () => {
    assert.equal(parseGeminiRetryDelayMs('{"error":{"details":[{"retryDelay":"12.5s"}]}}'), 12500);

    async function* sampleLines() {
      yield 'data: {"candidates":[{"content":{"parts":[{"text":"Checking "}]}}]}';
      yield 'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"a.ts"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5}}';
    }

    const chunks = [];
    for await (const c of parseGeminiSseLines(sampleLines())) {
      chunks.push(c);
    }
    assert.equal(chunks[0].type, "text");
    assert.equal(chunks[1].type, "tool_call");
    if (chunks[1].type === "tool_call") {
      assert.equal(chunks[1].call.name, "read_file");
      assert.deepEqual(chunks[1].call.arguments, { path: "a.ts" });
    }
    assert.equal(chunks[2].type, "usage");
    assert.equal(chunks[3].type, "done");
  });
});
