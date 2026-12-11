import type { LlmMessage } from "./types.js";

export function estimateMessagesTokens(messages: LlmMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content?.length ?? 0) + 16;
    if (m.toolCalls) {
      chars += JSON.stringify(m.toolCalls).length;
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Compacts older tool results when estimated tokens exceed 70% of `contextWindowTokens`,
 * keeping the last 4 turns verbatim and never dropping a tool call without its matching result.
 */
export function compactMessages(
  messages: LlmMessage[],
  contextWindowTokens = 128_000,
): LlmMessage[] {
  const threshold = Math.floor(contextWindowTokens * 0.7);
  if (estimateMessagesTokens(messages) <= threshold) {
    return messages;
  }

  // Keep system messages at front and last 8 messages (~4 turns) verbatim
  const splitIdx = Math.max(0, messages.length - 8);
  const older = messages.slice(0, splitIdx);
  const recent = messages.slice(splitIdx);

  const compactedOlder = older.map((m) => {
    if (m.role !== "tool") {
      return m;
    }
    const firstLine = (m.content ?? "").split(/\r?\n/)[0]?.slice(0, 160) ?? "";
    const status = firstLine.startsWith("[") ? "error" : "ok";
    return {
      ...m,
      content: `[compacted ${m.toolName ?? "tool"} (${status}): ${firstLine}]`,
    };
  });

  return [...compactedOlder, ...recent];
}
