import { MCP_TOOL_DEFINITIONS, isToolInProfile, type ToolProfile } from "./toolDefinitions.js";

export interface ClientMcpConfigOptions {
  endpointUrl: string;
  token?: string;
  serverName?: string;
  timeoutMs?: number;
  trust?: boolean;
  includeToolsProfile?: ToolProfile;
  includeTools?: string[];
}

export type McpClientConfigTarget = "gemini" | "claudeCode" | "cursor" | "vscode" | "codex" | "kimi";

export interface ClientConfigMeta {
  target: McpClientConfigTarget;
  label: string;
  targetFile: string;
  commandId: string;
}

export const CLIENT_CONFIG_META: Record<McpClientConfigTarget, ClientConfigMeta> = {
  gemini: {
    target: "gemini",
    label: "Gemini CLI",
    targetFile: "~/.gemini/settings.json",
    commandId: "workspacemcp.copyGeminiConfig",
  },
  claudeCode: {
    target: "claudeCode",
    label: "Claude Code",
    targetFile: ".mcp.json",
    commandId: "workspacemcp.copyClaudeCodeConfig",
  },
  cursor: {
    target: "cursor",
    label: "Cursor",
    targetFile: ".cursor/mcp.json",
    commandId: "workspacemcp.copyCursorConfig",
  },
  vscode: {
    target: "vscode",
    label: "VS Code",
    targetFile: ".vscode/mcp.json",
    commandId: "workspacemcp.copyVsCodeConfig",
  },
  codex: {
    target: "codex",
    label: "Codex",
    targetFile: "~/.codex/config.toml",
    commandId: "workspacemcp.copyCodexConfig",
  },
  kimi: {
    target: "kimi",
    label: "Kimi CLI",
    targetFile: "~/.kimi/mcp.json",
    commandId: "workspacemcp.copyKimiConfig",
  },
};

function normalizeServerName(serverName?: string): string {
  return serverName?.trim() || "workspacemcp";
}

function authHeaders(token?: string): Record<string, string> | undefined {
  const trimmed = token?.trim();
  return trimmed ? { Authorization: `Bearer ${trimmed}` } : undefined;
}

function buildHttpUrlMcpConfig(options: ClientMcpConfigOptions): string {
  const serverName = normalizeServerName(options.serverName);
  const headers = authHeaders(options.token);
  const serverEntry: Record<string, unknown> = {
    httpUrl: options.endpointUrl,
    ...(headers ? { headers } : {}),
  };

  return JSON.stringify({ mcpServers: { [serverName]: serverEntry } }, null, 2);
}

/**
 * Builds a Gemini CLI (`~/.gemini/settings.json`) `mcpServers` JSON snippet
 * using Streamable HTTP (`httpUrl`), timeout, optional trust/includeTools, and Bearer auth.
 */
export function buildGeminiCliMcpConfig(options: ClientMcpConfigOptions): string {
  const serverName = normalizeServerName(options.serverName);
  const headers = authHeaders(options.token);
  const includeTools =
    options.includeTools ??
    (options.includeToolsProfile
      ? MCP_TOOL_DEFINITIONS.filter((t) => isToolInProfile(t.name, options.includeToolsProfile!)).map(
          (t) => t.name
        )
      : undefined);

  const serverEntry: Record<string, unknown> = {
    httpUrl: options.endpointUrl,
    timeout: options.timeoutMs ?? 120_000,
    ...(options.trust !== undefined ? { trust: options.trust } : {}),
    ...(includeTools && includeTools.length > 0 ? { includeTools } : {}),
    ...(headers ? { headers } : {}),
  };

  return JSON.stringify({ mcpServers: { [serverName]: serverEntry } }, null, 2);
}

/** Builds a concise GEMINI.md instruction file for efficient WorkspaceMCP usage. */
export function buildGeminiMdTemplate(): string {
  return [
    "# WorkspaceMCP Workspace Rules",
    "",
    "When working in this workspace via WorkspaceMCP MCP:",
    "- Batch multi-file reads with `read_files` instead of calling `read_file` repeatedly.",
    "- Prefer `edit_file` with `edits[]` (or `apply_patch`) over `write_file` for existing files.",
    "- Use `start_process` and `wait_for_process_output` for dev servers or long-running jobs; do not poll in a loop.",
    "- Keep tool calls few and scoped (`path`, `include`, `maxResults`) to stay fast and within rate limits.",
    "- Run `run_tests` or `get_diagnostics` after edits before claiming a change works.",
    "",
  ].join("\n");
}

/**
 * Builds a Kimi CLI (`~/.kimi/mcp.json`) `mcpServers` JSON snippet
 * using Streamable HTTP (`httpUrl`) and optional Bearer authentication.
 */
export function buildKimiCliMcpConfig(options: ClientMcpConfigOptions): string {
  return buildHttpUrlMcpConfig(options);
}

/** Builds a Claude Code (`.mcp.json`) HTTP MCP server snippet. */
export function buildClaudeCodeMcpConfig(options: ClientMcpConfigOptions): string {
  const serverName = normalizeServerName(options.serverName);
  const headers = authHeaders(options.token);
  const serverEntry: Record<string, unknown> = {
    type: "http",
    url: options.endpointUrl,
    ...(headers ? { headers } : {}),
  };

  return JSON.stringify({ mcpServers: { [serverName]: serverEntry } }, null, 2);
}

/** Builds a Cursor (`.cursor/mcp.json`) HTTP MCP server snippet. */
export function buildCursorMcpConfig(options: ClientMcpConfigOptions): string {
  const serverName = normalizeServerName(options.serverName);
  const headers = authHeaders(options.token);
  const serverEntry: Record<string, unknown> = {
    url: options.endpointUrl,
    ...(headers ? { headers } : {}),
  };

  return JSON.stringify({ mcpServers: { [serverName]: serverEntry } }, null, 2);
}

/** Builds a VS Code (`.vscode/mcp.json`) HTTP MCP server snippet. */
export function buildVsCodeMcpConfig(options: ClientMcpConfigOptions): string {
  const serverName = normalizeServerName(options.serverName);
  const headers = authHeaders(options.token);
  const serverEntry: Record<string, unknown> = {
    type: "http",
    url: options.endpointUrl,
    ...(headers ? { headers } : {}),
  };

  return JSON.stringify({ servers: { [serverName]: serverEntry } }, null, 2);
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatTomlKeySegment(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : `"${escapeTomlString(name)}"`;
}

/** Builds an OpenAI Codex CLI (`~/.codex/config.toml`) TOML MCP server snippet. */
export function buildCodexMcpConfig(options: ClientMcpConfigOptions): string {
  const serverKey = formatTomlKeySegment(normalizeServerName(options.serverName));
  const lines = [
    `[mcp_servers.${serverKey}]`,
    `url = "${escapeTomlString(options.endpointUrl)}"`,
  ];

  const trimmedToken = options.token?.trim();
  if (trimmedToken) {
    lines.push(
      "",
      `[mcp_servers.${serverKey}.http_headers]`,
      `Authorization = "Bearer ${escapeTomlString(trimmedToken)}"`
    );
  }

  return lines.join("\n");
}

export function buildClientMcpConfig(
  target: McpClientConfigTarget,
  options: ClientMcpConfigOptions
): string {
  switch (target) {
    case "gemini":
      return buildGeminiCliMcpConfig(options);
    case "claudeCode":
      return buildClaudeCodeMcpConfig(options);
    case "cursor":
      return buildCursorMcpConfig(options);
    case "vscode":
      return buildVsCodeMcpConfig(options);
    case "codex":
      return buildCodexMcpConfig(options);
    case "kimi":
      return buildKimiCliMcpConfig(options);
  }
}

export interface AiSetupPromptOptions {
  endpointUrl: string;
  projectSlug?: string;
  projectName?: string;
  lockedProjectUrl?: string;
  openProjects?: Array<{ slug: string; name: string; branch?: string; exposed: boolean }>;
}

/**
 * Builds a starter prompt that users can paste into ChatGPT, Claude, Gemini,
 * or Kimi after adding the WorkspaceMCP connector. Contains no credentials.
 */
export function buildAiSetupPrompt(options: AiSetupPromptOptions): string {
  const lines: string[] = [
    "Connect to my WorkspaceMCP MCP server using the details below:",
    "",
    "## MCP Connection Details",
    "- **Transport:** Streamable HTTP (`POST` JSON-RPC 2.0, stateless)",
    `- **Connector URL:** ${options.endpointUrl}`,
    "- **Authentication:** Authentication is already configured in the connector settings. Never ask me for the token.",
  ];

  if (options.projectSlug || options.openProjects?.length) {
    lines.push("", "## Active Projects");
    if (options.projectSlug) {
      lines.push(
        `- **Current Window Project:** \`${options.projectSlug}\`${options.projectName ? ` (${options.projectName})` : ""}`
      );
    }
    if (options.lockedProjectUrl) {
      lines.push(`- **Locked Single-Project URL (optional):** ${options.lockedProjectUrl}`);
    }
    if (options.openProjects && options.openProjects.length > 0) {
      const visible = options.openProjects.filter((p) => p.exposed);
      if (visible.length > 0) {
        lines.push("- **Exposed Projects:**");
        for (const p of visible) {
          lines.push(`  - \`${p.slug}\` (${p.name}${p.branch ? `, branch: ${p.branch}` : ""})`);
        }
      }
    }
  }

  lines.push(
    "",
    "## Multi-Project Usage Rules",
    "1. At the start of a task, call `list_projects` to see all currently open exposed projects.",
    "2. Pass `project: \"<slug>\"` on EVERY tool call when multiple projects are open.",
    "3. Confirm the `[project: <name>]` header in tool outputs before making edits.",
    "",
    "## Ready-to-Use Config Snippet (JSON)",
    "```json",
    buildClaudeCodeMcpConfig({
      endpointUrl: options.endpointUrl,
    }),
    "```"
  );

  return lines.join("\n");
}
