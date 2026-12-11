import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as vscode from "vscode";
import { AppServices } from "../core/appServices.js";
import { Logger } from "../logger.js";
import { startMcpHttpServer, type McpHttpServerHandle } from "../mcp/server.js";
import { PermissionManager } from "../security/permissionManager.js";
import type { ToolProfile } from "../mcp/toolDefinitions.js";
import {
  Uri,
  clearRecordedPrompts,
  createMockExtensionContext,
  getRecordedPrompts,
  resetVscodeTestState,
  scriptPromptAnswers,
  setTestConfig,
  workspace,
  type RecordedPrompt,
} from "./vscodeStub.js";

export interface McpHarnessOptions {
  toolProfile?: ToolProfile;
  requireAuth?: boolean;
  config?: Record<string, unknown>;
}

export interface McpToolCallResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

function parseRpcPayload(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  // Parse SSE `data: {...}` lines
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload.startsWith("{")) {
        return JSON.parse(payload) as Record<string, unknown>;
      }
    }
  }
  throw new Error(`Unable to parse MCP response: ${trimmed.slice(0, 200)}`);
}

export class McpTestHarness {
  readonly rootDir: string;
  readonly workspaceDir: string;
  readonly storageDir: string;
  readonly services: AppServices;
  readonly token: string;
  readonly port: number;
  readonly url: string;
  private readonly server: McpHttpServerHandle;
  private nextId = 1;

  private constructor(
    rootDir: string,
    workspaceDir: string,
    storageDir: string,
    services: AppServices,
    token: string,
    server: McpHttpServerHandle,
  ) {
    this.rootDir = rootDir;
    this.workspaceDir = workspaceDir;
    this.storageDir = storageDir;
    this.services = services;
    this.token = token;
    this.server = server;
    this.port = server.port;
    this.url = `http://127.0.0.1:${server.port}/mcp`;
  }

  setTunnelHost(host: string | undefined): void {
    this.server.setTunnelHost(host);
  }

  static async create(options: McpHarnessOptions = {}): Promise<McpTestHarness> {
    resetVscodeTestState();
    PermissionManager.resetForTests();

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "workspacemcp-harness-"));
    const workspaceDir = path.join(rootDir, "workspace");
    const storageDir = path.join(rootDir, "storage");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true });

    if (options.config) {
      for (const [key, value] of Object.entries(options.config)) {
        setTestConfig("workspacemcp", key, value);
      }
    }

    const folder = {
      uri: Uri.file(workspaceDir),
      name: "test-workspace",
      index: 0,
    };
    workspace.workspaceFolders = [folder];

    const mockContext = createMockExtensionContext(
      storageDir,
    ) as unknown as vscode.ExtensionContext;
    const services = AppServices.create(mockContext);
    await services.bindWorkspace(
      workspace.workspaceFolders as unknown as readonly vscode.WorkspaceFolder[],
    );

    const token = await services.auth.ensureToken();
    const log = new Logger({
      appendLine() {},
      show() {},
      dispose() {},
    });

    const server = await startMcpHttpServer({
      services,
      log,
      preferredPort: 0,
      auth: services.auth,
      requireAuth: options.requireAuth ?? true,
      toolProfile: options.toolProfile ?? "core",
    });

    return new McpTestHarness(rootDir, workspaceDir, storageDir, services, token, server);
  }

  async rpc(
    method: string,
    params: Record<string, unknown> = {},
    tokenOverride?: string,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${tokenOverride ?? this.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text}`);
    }
    return parseRpcPayload(text);
  }

  async listTools(
    tokenOverride?: string,
  ): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
    const payload = await this.rpc("tools/list", {}, tokenOverride);
    const result = payload.result as
      { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> } | undefined;
    return result?.tools ?? [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    tokenOverride?: string,
  ): Promise<McpToolCallResult> {
    const payload = await this.rpc("tools/call", { name, arguments: args }, tokenOverride);
    if (payload.error) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(payload.error) }],
      };
    }
    return (payload.result as McpToolCallResult) ?? {};
  }

  prompts(): RecordedPrompt[] {
    return getRecordedPrompts();
  }

  clearPrompts(): void {
    clearRecordedPrompts();
  }

  scriptPrompts(...answers: Array<string | undefined>): void {
    scriptPromptAnswers(...answers);
  }

  async dispose(): Promise<void> {
    await this.server.stop();
    this.services.processes?.disposeAll();
    resetVscodeTestState();
    fs.rmSync(this.rootDir, { recursive: true, force: true });
  }
}
