import { randomUUID } from "node:crypto";
import type { AgentEvent } from "../agentLoop.js";
import type { LlmUsage } from "../types.js";

export interface ChatTurnView {
  id: string;
  role: "user" | "assistant";
  text: string;
  toolCalls: Array<{
    id: string;
    name: string;
    argsSummary: string;
    resultSummary?: string;
    isError?: boolean;
    durationMs?: number;
  }>;
}

export interface ChatViewState {
  running: boolean;
  turns: ChatTurnView[];
  totalUsage: LlmUsage;
  rateLimitMessage?: string;
  checkpointId?: string;
  error?: string;
}

/**
 * Pure, VS Code-independent state controller for the WorkspaceMCP Agent chat webview.
 */
export class ChatViewStateController {
  readonly state: ChatViewState = {
    running: false,
    turns: [],
    totalUsage: { inputTokens: 0, outputTokens: 0 },
  };
  private abortController: AbortController | undefined;
  private activeAssistantTurn: ChatTurnView | undefined;

  startRun(userTask: string, checkpointId?: string): AbortSignal {
    this.cancelRun();
    this.abortController = new AbortController();
    this.state.running = true;
    this.state.error = undefined;
    this.state.rateLimitMessage = undefined;
    this.state.checkpointId = checkpointId;

    this.state.turns.push({
      id: randomUUID(),
      role: "user",
      text: userTask,
      toolCalls: [],
    });
    this.activeAssistantTurn = {
      id: randomUUID(),
      role: "assistant",
      text: "",
      toolCalls: [],
    };
    this.state.turns.push(this.activeAssistantTurn);
    return this.abortController.signal;
  }

  applyEvent(ev: AgentEvent): void {
    if (!this.activeAssistantTurn) {
      return;
    }
    if (ev.type === "text") {
      this.state.rateLimitMessage = undefined;
      this.activeAssistantTurn.text += ev.delta;
    } else if (ev.type === "tool_start") {
      this.activeAssistantTurn.toolCalls.push({
        id: ev.call.id,
        name: ev.call.name,
        argsSummary: JSON.stringify(ev.call.arguments).slice(0, 140),
      });
    } else if (ev.type === "tool_end") {
      const tc = this.activeAssistantTurn.toolCalls.find((c) => c.id === ev.call.id);
      if (tc) {
        tc.resultSummary = ev.result.slice(0, 200);
        tc.isError = ev.isError;
        tc.durationMs = ev.durationMs;
      }
    } else if (ev.type === "usage") {
      this.state.totalUsage = { ...ev.totalUsage };
    } else if (ev.type === "rate_limit") {
      this.state.rateLimitMessage = ev.message;
    } else if (ev.type === "done") {
      this.state.running = false;
      this.state.rateLimitMessage = undefined;
    }
  }

  failRun(message: string): void {
    this.state.running = false;
    this.state.error = message;
  }

  cancelRun(): void {
    this.abortController?.abort();
    this.abortController = undefined;
    this.state.running = false;
  }
}
