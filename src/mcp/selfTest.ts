export interface SelfTestProbeResult {
  ok: boolean;
  toolCount?: number;
  latencyMs?: number;
  layer?: "auth" | "session" | "tool";
  error?: string;
}

function parseJsonRpcResponse(rawText: string): {
  error?: { message?: string };
  result?: {
    tools?: Array<{ name?: string }>;
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
} {
  const jsonLine =
    rawText
      .split(/\r?\n/)
      .find((l) => l.startsWith("data: "))
      ?.slice(6) ?? rawText;
  return JSON.parse(jsonLine);
}

/**
 * Probes an MCP endpoint end-to-end: initialize -> tools/list (non-empty) ->
 * tools/call on a read-only tool actually returned by tools/list, failing on
 * JSON-RPC error or result.isError === true.
 */
export async function probeMcpEndpoint(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 8000,
): Promise<SelfTestProbeResult> {
  const started = Date.now();
  try {
    const initRes = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "WorkspaceMCP-SelfTest", version: "1.0.0" },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (initRes.status === 401 || initRes.status === 403) {
      return { ok: false, layer: "auth", error: `HTTP ${initRes.status}` };
    }
    if (!initRes.ok) {
      return { ok: false, layer: "session", error: `HTTP ${initRes.status}` };
    }

    const sessionId = initRes.headers.get("mcp-session-id");
    const listHeaders: Record<string, string> = { ...headers };
    if (sessionId) {
      listHeaders["mcp-session-id"] = sessionId;
    }

    const listRes = await fetch(url, {
      method: "POST",
      headers: listHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!listRes.ok) {
      return { ok: false, layer: "session", error: `tools/list HTTP ${listRes.status}` };
    }

    const listParsed = parseJsonRpcResponse(await listRes.text());
    if (listParsed.error) {
      return {
        ok: false,
        layer: "session",
        error: listParsed.error.message ?? "tools/list RPC error",
      };
    }
    const tools = listParsed.result?.tools ?? [];
    const toolCount = tools.length;
    if (toolCount === 0) {
      return { ok: false, layer: "session", toolCount: 0, error: "tools/list returned 0 tools" };
    }

    const preferredProbeTools = [
      "start_session",
      "get_workspace_info",
      "git_status",
      "list_projects",
    ];
    const toolName =
      preferredProbeTools.find((name) => tools.some((t) => t.name === name)) ??
      tools[0]?.name ??
      "start_session";

    const toolRes = await fetch(url, {
      method: "POST",
      headers: listHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: toolName, arguments: {} },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!toolRes.ok) {
      return { ok: false, layer: "tool", error: `tools/call HTTP ${toolRes.status}` };
    }

    const toolParsed = parseJsonRpcResponse(await toolRes.text());
    if (toolParsed.error) {
      return {
        ok: false,
        layer: "tool",
        toolCount,
        error: toolParsed.error.message ?? "tools/call RPC error",
      };
    }
    if (toolParsed.result?.isError) {
      const msg = toolParsed.result.content?.[0]?.text ?? "Tool returned isError=true";
      return { ok: false, layer: "tool", toolCount, error: msg };
    }

    return { ok: true, toolCount, latencyMs: Date.now() - started };
  } catch (err: unknown) {
    return { ok: false, layer: "session", error: err instanceof Error ? err.message : String(err) };
  }
}
