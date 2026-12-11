import type { LlmMessage, LlmProvider, LlmStreamChunk, LlmToolSpec } from "../types.js";

export type FakeTurn = LlmStreamChunk[] | (() => LlmStreamChunk[] | Promise<LlmStreamChunk[]>);

/**
 * Scripted fake LlmProvider for deterministic unit testing of the agent loop.
 */
export class FakeLlmProvider implements LlmProvider {
  readonly id = "fake" as const;
  private idx = 0;
  readonly recordedMessages: LlmMessage[][] = [];

  constructor(private readonly turns: FakeTurn[]) {}

  async *streamChat(
    messages: LlmMessage[],
    _tools: LlmToolSpec[],
    options: { signal: AbortSignal },
  ): AsyncIterable<LlmStreamChunk> {
    this.recordedMessages.push(messages.map((m) => ({ ...m })));
    const turn = this.turns[this.idx++];
    if (!turn) {
      yield { type: "done", finishReason: "stop" };
      return;
    }
    const chunks = typeof turn === "function" ? await turn() : turn;
    for (const chunk of chunks) {
      if (options.signal.aborted) {
        throw new Error("Aborted");
      }
      yield chunk;
    }
  }
}
