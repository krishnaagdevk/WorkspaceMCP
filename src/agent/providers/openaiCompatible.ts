import {
  ProviderError,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmToolSpec,
} from "../types.js";

export interface OpenAiCompatibleOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  headers?: Record<string, string>;
}

export async function* parseOpenAiSseLines(
  lines: AsyncIterable<string>,
): AsyncIterable<LlmStreamChunk> {
  const partialCalls = new Map<number, { id: string; name: string; argsJson: string }>();

  for await (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (!payload) {
      continue;
    }
    if (payload === "[DONE]") {
      break;
    }

    const parsed = JSON.parse(payload) as {
      choices?: Array<{
        delta?: {
          content?: string | null;
          tool_calls?: Array<{
            index: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    if (parsed.usage) {
      yield {
        type: "usage",
        usage: {
          inputTokens: parsed.usage.prompt_tokens ?? 0,
          outputTokens: parsed.usage.completion_tokens ?? 0,
        },
      };
    }

    const choice = parsed.choices?.[0];
    const delta = choice?.delta;
    if (delta?.content) {
      yield { type: "text", delta: delta.content };
    }
    if (delta?.tool_calls) {
      for (const tc of delta.tool_calls) {
        const entry = partialCalls.get(tc.index) ?? {
          id: tc.id ?? `call_${tc.index}`,
          name: "",
          argsJson: "",
        };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name += tc.function.name;
        if (tc.function?.arguments) entry.argsJson += tc.function.arguments;
        partialCalls.set(tc.index, entry);
      }
    }
  }

  let hadCalls = false;
  for (const entry of partialCalls.values()) {
    hadCalls = true;
    let args: Record<string, unknown> = {};
    if (entry.argsJson.trim()) {
      try {
        args = JSON.parse(entry.argsJson) as Record<string, unknown>;
      } catch (err) {
        throw new ProviderError(
          `Invalid tool_call JSON for ${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
          false,
        );
      }
    }
    yield {
      type: "tool_call",
      call: { id: entry.id, name: entry.name, arguments: args },
    };
  }

  yield { type: "done", finishReason: hadCalls ? "tool_calls" : "stop" };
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

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly id = "openai-compatible" as const;
  private readonly baseUrl: string;
  private readonly model: string;

  constructor(private readonly options: OpenAiCompatibleOptions) {
    this.baseUrl = (options.baseUrl?.trim() || "https://api.openai.com/v1").replace(/\/$/, "");
    this.model = options.model?.trim() || "gpt-4o-mini";
  }

  async *streamChat(
    messages: LlmMessage[],
    tools: LlmToolSpec[],
    options: { signal: AbortSignal; maxTokens?: number },
  ): AsyncIterable<LlmStreamChunk> {
    const mapped = messages.map((m) => {
      if (m.role === "assistant" && m.toolCalls?.length) {
        return {
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        };
      }
      if (m.role === "tool") {
        return {
          role: "tool",
          tool_call_id: m.toolCallId ?? "",
          content: m.content,
        };
      }
      return { role: m.role, content: m.content };
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.options.headers,
    };
    if (this.options.apiKey?.trim()) {
      headers.Authorization = `Bearer ${this.options.apiKey.trim()}`;
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.model,
        messages: mapped,
        stream: true,
        stream_options: { include_usage: true },
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
        ...(tools.length > 0
          ? {
              tools: tools.map((t) => ({
                type: "function",
                function: {
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                },
              })),
            }
          : {}),
      }),
      signal: options.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const retryAfterHeader = res.headers.get("retry-after");
      const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : undefined;
      throw new ProviderError(
        `OpenAI-compatible error (${res.status}): ${errText.slice(0, 300)}`,
        res.status === 429 || res.status >= 500,
        Number.isFinite(retryAfterMs) ? retryAfterMs : undefined,
        res.status,
      );
    }

    if (!res.body) {
      throw new ProviderError("Empty stream body from OpenAI-compatible endpoint", true);
    }

    yield* parseOpenAiSseLines(iterateLines(res.body));
  }
}
