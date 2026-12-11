import { randomUUID } from "node:crypto";
import { adaptSchemaForGemini } from "../schemaAdapters.js";
import {
  ProviderError,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmToolSpec,
} from "../types.js";

export interface GeminiProviderOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
}

export function parseGeminiRetryDelayMs(errorBody: string): number | undefined {
  const m = errorBody.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i);
  if (m) {
    return Math.ceil(Number(m[1]) * 1000);
  }
  return undefined;
}

export function mapMessagesToGemini(messages: LlmMessage[]): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }>;
} {
  const systemParts: Array<{ text: string }> = [];
  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) {
        systemParts.push({ text: msg.content });
      }
      continue;
    }
    if (msg.role === "user") {
      contents.push({ role: "user", parts: [{ text: msg.content }] });
      continue;
    }
    if (msg.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (msg.content) {
        parts.push({ text: msg.content });
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
        }
      }
      if (parts.length > 0) {
        contents.push({ role: "model", parts });
      }
      continue;
    }
    if (msg.role === "tool") {
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: msg.toolName ?? "tool",
              response: { result: msg.content },
            },
          },
        ],
      });
    }
  }

  return {
    ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
  };
}

export async function* parseGeminiSseLines(
  lines: AsyncIterable<string>,
): AsyncIterable<LlmStreamChunk> {
  let sawToolCall = false;
  for await (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") {
      continue;
    }
    const parsed = JSON.parse(payload) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
        finishReason?: string;
      }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };

    const candidate = parsed.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    for (const part of parts) {
      if (part.text) {
        yield { type: "text", delta: part.text };
      }
      if (part.functionCall) {
        sawToolCall = true;
        yield {
          type: "tool_call",
          call: {
            id: randomUUID(),
            name: part.functionCall.name,
            arguments: part.functionCall.args ?? {},
          },
        };
      }
    }
    if (parsed.usageMetadata) {
      yield {
        type: "usage",
        usage: {
          inputTokens: parsed.usageMetadata.promptTokenCount ?? 0,
          outputTokens: parsed.usageMetadata.candidatesTokenCount ?? 0,
        },
      };
    }
    if (candidate?.finishReason === "STOP" || candidate?.finishReason === "MAX_TOKENS") {
      yield {
        type: "done",
        finishReason: sawToolCall
          ? "tool_calls"
          : candidate.finishReason === "MAX_TOKENS"
            ? "length"
            : "stop",
      };
      return;
    }
  }
  yield { type: "done", finishReason: sawToolCall ? "tool_calls" : "stop" };
}

async function* iterateStreamLines(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const p of parts) {
        yield p;
      }
    }
    if (buf) {
      yield buf;
    }
  } finally {
    reader.releaseLock();
  }
}

export class GeminiProvider implements LlmProvider {
  readonly id = "gemini" as const;
  private readonly model: string;
  private readonly baseUrl: string;

  constructor(private readonly options: GeminiProviderOptions) {
    this.model = options.model?.trim() || "gemini-2.5-flash";
    this.baseUrl = options.baseUrl?.trim() || "https://generativelanguage.googleapis.com/v1beta";
  }

  async *streamChat(
    messages: LlmMessage[],
    tools: LlmToolSpec[],
    options: { signal: AbortSignal; maxTokens?: number },
  ): AsyncIterable<LlmStreamChunk> {
    const mapped = mapMessagesToGemini(messages);
    const url = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.options.apiKey)}`;

    const body: Record<string, unknown> = {
      ...mapped,
      ...(tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: adaptSchemaForGemini(t.inputSchema),
                })),
              },
            ],
          }
        : {}),
      ...(options.maxTokens ? { generationConfig: { maxOutputTokens: options.maxTokens } } : {}),
    };

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: options.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const retryable = res.status === 429 || res.status === 503 || res.status >= 500;
      const retryAfterMs = parseGeminiRetryDelayMs(errText);
      throw new ProviderError(
        `Gemini API error (${res.status}): ${errText.slice(0, 300)}`,
        retryable,
        retryAfterMs,
        res.status,
      );
    }

    if (!res.body) {
      throw new ProviderError("Gemini API returned empty stream body", true);
    }

    yield* parseGeminiSseLines(iterateStreamLines(res.body));
  }
}
