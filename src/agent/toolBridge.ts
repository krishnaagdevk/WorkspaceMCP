import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerMcpTools, type ToolHandlersContext } from "../mcp/tools.js";
import { getToolAnnotations, isToolInProfile, type ToolProfile } from "../mcp/toolDefinitions.js";
import type { LlmToolSpec } from "./types.js";

export interface AgentToolExecutor {
  listTools(): Promise<LlmToolSpec[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}

/**
 * Connects WorkspaceMCP's own `registerMcpTools` directly to an in-process MCP Client
 * over `InMemoryTransport`, running under the client label "WorkspaceMCP Agent".
 */
export class McpToolBridge implements AgentToolExecutor {
  private readonly server: McpServer;
  private readonly client: Client;
  private readonly clientTransport: InMemoryTransport;
  private readonly serverTransport: InMemoryTransport;
  private connected = false;

  constructor(ctx: Omit<ToolHandlersContext, "getClientLabel">, toolProfile: ToolProfile = "core") {
    this.server = new McpServer({
      name: "WorkspaceMCP",
      version: "1.0.0",
    });

    if (toolProfile !== "full") {
      const origRegister = this.server.registerTool.bind(this.server);
      this.server.registerTool = ((name: string, config: unknown, cb: unknown) => {
        if (!isToolInProfile(name, toolProfile)) {
          return undefined as never;
        }
        return (origRegister as (...args: unknown[]) => unknown)(name, config, cb);
      }) as typeof this.server.registerTool;
    }

    registerMcpTools(this.server, {
      ...ctx,
      getClientLabel: () => "WorkspaceMCP Agent",
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    this.clientTransport = clientTransport;
    this.serverTransport = serverTransport;
    this.client = new Client(
      { name: "WorkspaceMCP Agent", version: "1.0.0" },
      { capabilities: {} },
    );
  }

  async ensureConnected(): Promise<void> {
    if (this.connected) {
      return;
    }
    await this.server.connect(this.serverTransport);
    await this.client.connect(this.clientTransport);
    this.connected = true;
  }

  async listTools(): Promise<LlmToolSpec[]> {
    await this.ensureConnected();
    const res = await this.client.listTools();
    return res.tools.map((t) => {
      let readOnly = Boolean(t.annotations?.readOnlyHint);
      try {
        readOnly = getToolAnnotations(t.name).readOnlyHint;
      } catch {
        // use server-provided annotation
      }
      return {
        name: t.name,
        description: t.description ?? "",
        inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<
          string,
          unknown
        >,
        readOnly,
      };
    });
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean }> {
    await this.ensureConnected();
    const res = await this.client.callTool(
      { name, arguments: args },
      undefined,
      signal ? { signal } : undefined,
    );
    const content = Array.isArray(res.content) ? res.content : [];
    const text = content
      .map((c) =>
        typeof c === "object" && c && "text" in c ? String((c as { text: unknown }).text) : "",
      )
      .filter(Boolean)
      .join("\n");
    return { text: text || "(no output)", isError: Boolean(res.isError) };
  }

  async close(): Promise<void> {
    if (!this.connected) {
      return;
    }
    this.connected = false;
    await this.client.close().catch(() => undefined);
    await this.server.close().catch(() => undefined);
  }
}
