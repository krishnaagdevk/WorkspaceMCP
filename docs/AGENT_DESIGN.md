# WorkspaceMCP Built-In Agent Architecture (Design Only)

This document outlines an optional, opt-in built-in coding agent inside WorkspaceMCP, reusing WorkspaceMCP's existing workspace, security, execution, and `FileHistoryStore` primitives.

## 1. `LlmProvider` Abstraction

```ts
export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolCalls?: LlmToolCall[];
}

export interface LlmProvider {
  readonly id: "gemini" | "claude" | "openai-compatible";
  streamChat(
    messages: LlmMessage[],
    tools: LlmToolSpec[],
    options: { signal: AbortSignal; maxTokens?: number }
  ): AsyncIterable<LlmStreamChunk>;
}
```

- **Credential Storage**: API keys stored exclusively in VS Code `SecretStorage` (`workspacemcp.agent.geminiKey`, `workspacemcp.agent.claudeKey`, `workspacemcp.agent.openaiKey`) — never in `settings.json` or workspace files.
- **Gemini Provider**: Uses `generativelanguage.googleapis.com` REST/SSE API. Handles HTTP `429` (free-tier RPM/TPM limits) by parsing `Retry-After` / `retryDelay` in the error payload and applying jittered exponential backoff (capped at 60 s) with a visible status indicator in the chat view.
- **Claude & OpenAI-Compatible Providers**: Support Anthropic Messages API (`x-api-key`) and OpenAI `/v1/chat/completions` (`baseUrl` configurable for local Ollama / LM Studio / vLLM).

## 2. External MCP Client Integration

- Reuse `@modelcontextprotocol/sdk` (`Client` + `StreamableHTTPClientTransport` / `StdioClientTransport`) to attach external MCP servers alongside WorkspaceMCP's built-in workspace tools.
- Tool names are namespaced (`<server>.<tool>`) and routed through the same `PermissionManager` policy engine so external destructive tools still prompt in VS Code.

## 3. Plan → Act → Verify Loop

1. **Plan**: Seed system prompt with `get_repo_map` + `ContextEngine.getContext()`. Produce a concise step list before editing.
2. **Act**: Execute scoped reads (`read_files`, `search_file`) and surgical edits (`edit_file`, `apply_patch`), all subject to `PermissionManager` and `withDeadline`.
3. **Verify**: After any file-modifying turn, automatically run `collectPostEditDiagnostics` and, when code/tests were changed, offer or run `run_tests` before declaring the task complete.

## 4. Context Compaction & Repo Map

- Track cumulative prompt + completion tokens per turn.
- When history exceeds 70% of the model's context window, summarize older tool outputs (keeping file paths, decisions, and diffs) into a compact system checkpoint while preserving the latest 4 turns verbatim.
- Refresh `get_repo_map` lazily when files are created or deleted.

## 5. Checkpoints via `FileHistoryStore`

- Every agent turn assigns a `batchId` (`turn-<uuid>`) passed to `recordFileChange`.
- Checkpoints in the chat UI map directly to `FileHistoryStore` revisions with that `batchId`, allowing one-click **"Restore Checkpoint"** via `WorkspaceEdit` + `revertHunkThreeWay`.

## 6. Chat Webview UI

- **Cancel Button**: Binds to an `AbortController` passed to both `LlmProvider.streamChat` and `runShellCommand`, immediately stopping streaming and killing child process trees.
- **Token Meter**: Displays live `input / output` token counts and estimated session cost (or free-tier quota warning) in the chat header.
