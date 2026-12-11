import {
  ProviderError,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmToolSpec,
} from "../types.js";

export interface AnthropicProviderOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
}

export async function* parseAnthropicSseLines(
  lines: AsyncIterable<string>,
): AsyncIterable<LlmStreamChunk> {
  let currentTool: { id: string; name: string; jsonBuf: string } | undefined;
  let sawTool = false;

  for await (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (!payload) {
      continue;
    }
    const ev = JSON.parse(payload) as {
      type?: string;
      content_block?: { type?: string; id?: string; name?: string };
      delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
      currentTool = {
        id: ev.content_block.id ?? "tool_1",
        name: ev.content_block.name ?? "",
        jsonBuf: "",
      };
    } else if (ev.type === "content_block_delta") {
      if (ev.delta?.type === "text_delta" && ev.delta.text) {
        yield { type: "text", delta: ev.delta.text };
      } else if (ev.delta?.type === "input_json_delta" && ev.delta.partial_json && currentTool) {
        currentTool.jsonBuf += ev.delta.partial_json;
      }
    } else if (ev.type === "content_block_stop" && currentTool) {
      sawTool = true;
      const args = currentTool.jsonBuf.trim()
        ? (JSON.parse(currentTool.jsonBuf) as Record<string, unknown>)
        : {};
      yield {
        type: "tool_call",
        call: { id: currentTool.id, name: currentTool.name, arguments: args },
      };
      currentTool = undefined;
    } else if (ev.type === "message_delta" && ev.usage) {
      yield {
        type: "usage",
        usage: {
          inputTokens: ev.usage.input_tokens ?? 0,
          outputTokens: ev.usage.output_tokens ?? 0,
        },
      };
    } else if (ev.type === "message_stop") {
      yield { type: "done", finishReason: sawTool ? "tool_calls" : "stop" };
      return;
    }
  }
  yield { type: "done", finishReason: sawTool ? "tool_calls" : "stop" };
}

async function* iterateLines(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const p of parts) yield p;
    }
    if (buf) yield buf;
  } finally {
    reader.releaseLock();
  }
}

export class AnthropicProvider implements LlmProvider {
  readonly id = "claude" as const;
  private readonly model: string;
  private readonly baseUrl: string;

  constructor(private readonly options: AnthropicProviderOptions) {
    this.model = options.model?.trim() || "claude-3-5-sonnet-latest";
    this.baseUrl = (options.baseUrl?.trim() || "https://api.anthropic.com/v1").replace(/\/$/, "");
  }

  async *streamChat(
    messages: LlmMessage[],
    tools: LlmToolSpec[],
    options: { signal: AbortSignal; maxTokens?: number },
  ): AsyncIterable<LlmStreamChunk> {
    const systemText = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");

    const mapped = messages
      .filter((m) => m.role !== "system")
      .map((m) => {
        if (m.role === "assistant" && m.toolCalls?.length) {
          const blocks: Array<Record<string, unknown>> = [];
          if (m.content) blocks.push({ type: "text", text: m.content });
          for (const tc of m.toolCalls) {
            blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
          }
          return { role: "assistant", content: blocks };
        }
        if (m.role === "tool") {
          return {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: m.toolCallId ?? "", content: m.content }],
          };
        }
        return { role: m.role, content: m.content };
      });

    const res = await fetch(`${this.baseUrl}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.options.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: options.maxTokens ?? 4096,
        stream: true,
        ...(systemText ? { system: systemText } : {}),
        messages: mapped,
        ...(tools.length > 0
          ? {
              tools: tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.inputSchema,
              })),
            }
          : {}),
      }),
      signal: options.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new ProviderError(
        `Anthropic API error (${res.status}): ${errText.slice(0, 300)}`,
        res.status === 429 || res.status >= 500,
        undefined,
        res.status,
      );
    }

    if (!res.body) {
      throw new ProviderError("Empty stream body from Anthropic API", true);
    }

    yield* parseAnthropicSseLines(iterateLines(res.body));
  }
}
