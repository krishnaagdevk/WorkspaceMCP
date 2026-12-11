import { compactMessages } from "./compaction.js";
import { withProviderRetry } from "./retry.js";
import type { AgentToolExecutor } from "./toolBridge.js";
import type { LlmMessage, LlmProvider, LlmToolCall, LlmToolSpec, LlmUsage } from "./types.js";

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; call: LlmToolCall }
  | { type: "tool_end"; call: LlmToolCall; result: string; isError: boolean; durationMs: number }
  | { type: "usage"; totalUsage: LlmUsage }
  | { type: "rate_limit"; message: string; delayMs: number }
  | {
      type: "done";
      finalText: string;
      iterations: number;
      reason: "stop" | "max_iterations" | "token_budget" | "stuck" | "repair_limit" | "aborted";
    };

export interface AgentRunLimits {
  maxIterations?: number;
  tokenBudget?: number;
  contextWindowTokens?: number;
}

export interface RunAgentOptions {
  provider: LlmProvider;
  tools: AgentToolExecutor;
  task: string;
  systemPrompt?: string;
  signal: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  limits?: AgentRunLimits;
}

const MUTATING_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "apply_and_verify",
  "create_file",
  "delete_file",
  "move_file",
  "copy_file",
  "create_directory",
  "delete_directory",
  "insert_lines",
  "replace_range",
  "replace_symbol",
  "lsp_rename",
  "format_file",
  "restore_file_version",
]);

const VERIFY_TOOLS = new Set(["run_checks", "run_tests"]);

const AGENT_TODOS_SPEC: LlmToolSpec = {
  name: "agent_todos",
  description:
    "Manage in-memory todo checklist for the current agent run (action: 'set' | 'list').",
  readOnly: true,
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["set", "list"] },
      items: { type: "array", items: { type: "string" } },
    },
    required: ["action"],
  },
};

export async function runAgent(options: RunAgentOptions): Promise<{
  finalText: string;
  iterations: number;
  totalUsage: LlmUsage;
  reason: string;
}> {
  const maxIterations = options.limits?.maxIterations ?? 40;
  const tokenBudget = options.limits?.tokenBudget ?? 500_000;
  const contextWindow = options.limits?.contextWindowTokens ?? 128_000;

  const baseTools = await options.tools.listTools();
  const allTools: LlmToolSpec[] = [...baseTools, AGENT_TODOS_SPEC];
  const toolMap = new Map(allTools.map((t) => [t.name, t]));
  const validToolNames = [...toolMap.keys()];

  const todos: string[] = [];
  let messages: LlmMessage[] = [];
  if (options.systemPrompt) {
    messages.push({ role: "system", content: options.systemPrompt });
  }
  messages.push({ role: "user", content: options.task });

  const totalUsage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
  let consecutiveRepairs = 0;
  let lastCallSig = "";
  let repeatCount = 0;
  let stuckWarned = false;
  let didMutateWithoutVerify = false;
  let verifyReminderSent = false;
  let finalText = "";

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (options.signal.aborted) {
      options.onEvent?.({ type: "done", finalText, iterations: iteration - 1, reason: "aborted" });
      return { finalText, iterations: iteration - 1, totalUsage, reason: "aborted" };
    }

    messages = compactMessages(messages, contextWindow);

    let turnText = "";
    const turnCalls: LlmToolCall[] = [];

    await withProviderRetry(
      async () => {
        turnText = "";
        turnCalls.length = 0;
        for await (const chunk of options.provider.streamChat(messages, allTools, {
          signal: options.signal,
        })) {
          if (chunk.type === "text") {
            turnText += chunk.delta;
            options.onEvent?.({ type: "text", delta: chunk.delta });
          } else if (chunk.type === "tool_call") {
            turnCalls.push(chunk.call);
          } else if (chunk.type === "usage") {
            totalUsage.inputTokens += chunk.usage.inputTokens;
            totalUsage.outputTokens += chunk.usage.outputTokens;
            options.onEvent?.({ type: "usage", totalUsage: { ...totalUsage } });
          }
        }
      },
      {
        signal: options.signal,
        onRetry: (_attempt, delayMs) => {
          options.onEvent?.({
            type: "rate_limit",
            message: `Rate limited, waiting ${Math.ceil(delayMs / 1000)}s…`,
            delayMs,
          });
        },
      },
    );

    if (totalUsage.inputTokens + totalUsage.outputTokens > tokenBudget) {
      finalText = turnText;
      options.onEvent?.({ type: "done", finalText, iterations: iteration, reason: "token_budget" });
      return { finalText, iterations: iteration, totalUsage, reason: "token_budget" };
    }

    if (turnCalls.length === 0) {
      if (didMutateWithoutVerify && !verifyReminderSent) {
        verifyReminderSent = true;
        messages.push({ role: "assistant", content: turnText });
        messages.push({
          role: "user",
          content: "Before finishing, run run_checks or run_tests to verify your edits.",
        });
        continue;
      }
      finalText = turnText;
      options.onEvent?.({ type: "done", finalText, iterations: iteration, reason: "stop" });
      return { finalText, iterations: iteration, totalUsage, reason: "stop" };
    }

    messages.push({ role: "assistant", content: turnText, toolCalls: turnCalls });

    // Check stuck detection
    const sig = turnCalls.map((c) => `${c.name}:${JSON.stringify(c.arguments)}`).join("|");
    if (sig === lastCallSig) {
      repeatCount++;
    } else {
      lastCallSig = sig;
      repeatCount = 1;
    }
    if (repeatCount >= 3) {
      if (stuckWarned) {
        options.onEvent?.({ type: "done", finalText, iterations: iteration, reason: "stuck" });
        return { finalText, iterations: iteration, totalUsage, reason: "stuck" };
      }
      stuckWarned = true;
      for (const call of turnCalls) {
        messages.push({
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content:
            "You are repeating yourself with identical tool arguments. Try a different approach or conclude.",
        });
      }
      continue;
    }

    const executeOne = async (call: LlmToolCall): Promise<LlmMessage> => {
      options.onEvent?.({ type: "tool_start", call });
      const started = Date.now();
      if (call.name === "agent_todos") {
        const action = String(call.arguments.action ?? "list");
        if (action === "set" && Array.isArray(call.arguments.items)) {
          todos.length = 0;
          todos.push(...call.arguments.items.map(String));
        }
        const out = JSON.stringify({ todos });
        options.onEvent?.({
          type: "tool_end",
          call,
          result: out,
          isError: false,
          durationMs: Date.now() - started,
        });
        return { role: "tool", toolCallId: call.id, toolName: call.name, content: out };
      }

      if (!toolMap.has(call.name)) {
        consecutiveRepairs++;
        const errText = `Unknown tool '${call.name}'. Valid tools: ${validToolNames.join(", ")}`;
        options.onEvent?.({
          type: "tool_end",
          call,
          result: errText,
          isError: true,
          durationMs: Date.now() - started,
        });
        return { role: "tool", toolCallId: call.id, toolName: call.name, content: errText };
      }

      const res = await options.tools.callTool(call.name, call.arguments, options.signal);
      if (res.isError && /INVALID_ARGUMENT|schema/i.test(res.text)) {
        consecutiveRepairs++;
      } else {
        consecutiveRepairs = 0;
      }

      if (!res.isError) {
        if (MUTATING_TOOLS.has(call.name)) {
          didMutateWithoutVerify = true;
        }
        if (VERIFY_TOOLS.has(call.name) || call.name === "apply_and_verify") {
          didMutateWithoutVerify = false;
        }
      }

      options.onEvent?.({
        type: "tool_end",
        call,
        result: res.text,
        isError: res.isError,
        durationMs: Date.now() - started,
      });
      return { role: "tool", toolCallId: call.id, toolName: call.name, content: res.text };
    };

    const allReadOnly = turnCalls.every((c) => toolMap.get(c.name)?.readOnly);
    const toolResults: LlmMessage[] = [];
    if (allReadOnly && turnCalls.length > 1) {
      toolResults.push(...(await Promise.all(turnCalls.map(executeOne))));
    } else {
      for (const call of turnCalls) {
        toolResults.push(await executeOne(call));
      }
    }
    messages.push(...toolResults);

    if (consecutiveRepairs >= 3) {
      options.onEvent?.({ type: "done", finalText, iterations: iteration, reason: "repair_limit" });
      return { finalText, iterations: iteration, totalUsage, reason: "repair_limit" };
    }
  }

  options.onEvent?.({
    type: "done",
    finalText,
    iterations: maxIterations,
    reason: "max_iterations",
  });
  return { finalText, iterations: maxIterations, totalUsage, reason: "max_iterations" };
}
