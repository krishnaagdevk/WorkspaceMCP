import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as vscode from "vscode";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { resolveSessionId } from "../audit/auditEngine.js";
import type { AppServices } from "../core/appServices.js";
import { WorkspaceMCPError, toolErrorFromWorkspaceMCP } from "../core/errors.js";
import { contentSha256 } from "../filesystem/contentHash.js";
import { resolveProjectRef } from "../hub/projectIdentity.js";
import { readHubRegistry } from "../hub/registry.js";
import { computeIdempotencyKey, IdempotencyStore } from "./idempotency.js";
import {
  buildSessionBootstrapPayload,
  registerMcpTools,
  type ToolHandlersContext,
} from "./tools.js";
import {
  isToolInProfile,
  MCP_TOOL_DEFINITIONS,
  selectDefaultProfileForClient,
  type ToolProfile,
} from "./toolDefinitions.js";
import { buildHandoffPrompt } from "../context/handoffPrompt.js";
import { isAllowedOrigin, readJsonBody, setCorsHeaders } from "./transport.js";
import type { Logger } from "../logger.js";
import { PermissionManager } from "../security/permissionManager.js";
import {
  extractClientInfoName,
  getMcpClientDisplayLabel,
  getMcpClientInfoName,
} from "./clientInfo.js";
import {
  AuthenticationManager,
  extractAuthTokenFromHeaders,
  extractAuthTokenFromQueryWithParam,
  type TokenScope,
} from "../auth/authenticationManager.js";
import { getRequestOrigin, McpOAuthHandler } from "../auth/oauthServer.js";

interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  clientName?: string;
  tokenName?: string;
  lastActivityAt: number;
  inFlightRequests: number;
}

export interface McpSessionSummary {
  sessionId: string;
  clientName?: string;
  tokenName?: string;
  lastActivityAt: number;
}

export interface McpHttpServerHandle {
  port: number;
  listSessions(): McpSessionSummary[];
  stop(): Promise<void>;
}

export interface McpServerOptions {
  services: AppServices;
  log: Logger;
  preferredPort: number;
  auth: AuthenticationManager;
  /** When false, MCP HTTP accepts requests without a token (local/trusted clients only). */
  requireAuth: boolean;
  /** Extension/server version reported in MCP initialize response. */
  version?: string;
  /** Tool surface profile ('lite' | 'core' | 'full'). */
  toolProfile?: ToolProfile;
  /** MCP HTTP session mode ('stateless' default for tunnel stability, or 'stateful'). */
  sessionMode?: "stateless" | "stateful";
  /** Optional shared secret from the WorkspaceMCP Hub for pre-authenticated loopback forwarding. */
  hubSecret?: string;
  /** Window project identity used for defense-in-depth `project` validation and echo headers. */
  projectIdentity?: { slug: string; name: string };
  /** Optional override for hub registry base directory. */
  hubBaseDir?: string;
  /** Optional active tunnel hostname allowed for browser Origin checks. */
  tunnelHost?: string;
  /** Optional additional allowed browser Origins. */
  allowedOrigins?: string[];
  /** Called when OAuth grants/tokens change so Hub auth can be synced. */
  onAuthChanged?: () => void | Promise<void>;
  /** Called when the primary token is passed in a URL query parameter. */
  onPrimaryTokenInUrl?: () => void;
}

const EXECUTION_OR_NET_TOOLS = new Set([
  "run_command",
  "start_process",
  "send_process_input",
  "stop_process",
  "run_tests",
  "run_checks",
  "apply_and_verify",
  "http_request",
  "wait_for_local_server",
]);

const TOOL_DEF_MAP = new Map(MCP_TOOL_DEFINITIONS.map((d) => [d.name, d]));

const IDEMPOTENT_MUTATION_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "create_file",
  "create_directory",
  "delete_file",
  "delete_directory",
  "move_file",
  "copy_file",
  "insert_lines",
  "replace_range",
  "replace_symbol",
  "lsp_rename",
  "format_file",
  "restore_file_version",
]);

export function isToolAllowedForScope(toolName: string, scope: TokenScope): boolean {
  if (scope === "full") {
    return true;
  }
  const def = TOOL_DEF_MAP.get(toolName);
  if (scope === "read") {
    return Boolean(def?.annotations?.readOnlyHint);
  }
  // "edit": read-only tools + file mutation tools, no command/process/http execution
  return Boolean(def?.annotations?.readOnlyHint) || !EXECUTION_OR_NET_TOOLS.has(toolName);
}

function resolvePackageVersion(): string {
  const candidates = [
    typeof __dirname !== "undefined" ? path.resolve(__dirname, "..", "package.json") : undefined,
    typeof __dirname !== "undefined"
      ? path.resolve(__dirname, "..", "..", "package.json")
      : undefined,
    path.resolve(process.cwd(), "package.json"),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as { name?: string; version?: string };
      if (
        parsed.name === "workspacemcp" &&
        typeof parsed.version === "string" &&
        parsed.version.trim()
      ) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return "1.0.5";
}

export async function startMcpHttpServer(options: McpServerOptions): Promise<McpHttpServerHandle> {
  const { services, log, preferredPort, auth, requireAuth } = options;
  const serverVersion = options.version?.trim() || resolvePackageVersion();
  const toolProfile: ToolProfile = options.toolProfile ?? "full";
  const sessionMode = options.sessionMode ?? "stateless";
  if (!requireAuth) {
    log.info("MCP authentication is DISABLED (workspacemcp.mcp.requireAuth = false).");
  }
  const sessions = new Map<string, SessionEntry>();
  const workspace = services.workspace;
  let lastPrimaryUrlWarningDay = "";
  const idempotency = new IdempotencyStore();
  const requestIdStorage = new AsyncLocalStorage<string | undefined>();
  const sessionIdStorage = new AsyncLocalStorage<{ sessionId?: string }>();
  const oauth = new McpOAuthHandler({
    auth,
    requireAuth,
    log,
    confirmConsent: async ({ clientName, redirectHost }) => {
      const choice = await vscode.window.showWarningMessage(
        `Connect ${clientName}? It will send the sign-in code to ${redirectHost}. Only continue if you just started this connection.`,
        { modal: true },
        "Connect",
        "Deny",
      );
      return choice === "Connect";
    },
    onAuthChanged: options.onAuthChanged,
  });

  const createMcpServer = (
    tokenName?: string,
    tokenScope: TokenScope = "full",
    tokenId?: string,
    mcpSessionId?: string,
    resolvedProfile?: ToolProfile,
    includeProjectParam = false,
  ): {
    server: McpServer;
    setClientName: (name: string | undefined) => void;
  } => {
    const activeProfile = resolvedProfile ?? toolProfile;
    const server = new McpServer(
      {
        name: "WorkspaceMCP",
        version: serverVersion,
      },
      {
        instructions:
          "WorkspaceMCP exposes local VS Code workspaces via workspace-relative paths. " +
          "If multiple projects are open, call list_projects first and pass `project` on every call. " +
          "Read files before editing. Create a checkpoint before multi-file changes. " +
          "Prefer edit_file for one file and apply_patch for multiple files. " +
          "Run run_checks after edits and report failures honestly.",
      },
    );

    let sessionClientName: string | undefined;

    const resolveClientLabel = (): string => {
      const base = getMcpClientDisplayLabel(
        server,
        sessionClientName ?? getMcpClientInfoName(server),
      );
      if (!tokenName) {
        return base;
      }
      if (base === "MCP client") {
        return tokenName;
      }
      if (base.toLowerCase().includes(tokenName.toLowerCase())) {
        return base;
      }
      return `${base} [${tokenName}]`;
    };

    const resolvePrincipalKey = (): string => {
      const baseToken = tokenId ?? "primary";
      return mcpSessionId ? `${baseToken}:${mcpSessionId}` : baseToken;
    };

    const permissions = new PermissionManager(
      log,
      resolveClientLabel,
      services.toolPermissions,
      services.sessionApprovals,
      services.scriptApprovals,
      services.audit,
      resolvePrincipalKey,
    );

    const projectIdentity =
      options.projectIdentity ??
      (workspace.roots[0]
        ? { slug: workspace.roots[0].name, name: workspace.roots[0].name }
        : undefined);

    const ctx: ToolHandlersContext = {
      services,
      workspace,
      log,
      permissions,
      getClientLabel: resolveClientLabel,
      onToolCall: (name) => log.info(`MCP tool invoked: ${name}`),
      hubBaseDir: options.hubBaseDir,
      projectIdentity,
      getSessionId: () => sessionIdStorage.getStore()?.sessionId,
      getTokenId: () => tokenId,
      getTokenName: () => tokenName,
    };

    const projectSchemaField = z
      .string()
      .optional()
      .describe("Project slug (when multiple projects are open).");

    const origRegisterTool = server.registerTool.bind(server);
    server.registerTool = ((name: string, config: unknown, cb: unknown) => {
      if (activeProfile !== "full" && !isToolInProfile(name, activeProfile)) {
        return undefined as never;
      }
      if (!isToolAllowedForScope(name, tokenScope)) {
        return undefined as never;
      }
      const cfg = (config && typeof config === "object" ? config : {}) as {
        inputSchema?: unknown;
        [k: string]: unknown;
      };
      let nextSchema: unknown = cfg.inputSchema;
      if (includeProjectParam) {
        if (cfg.inputSchema && cfg.inputSchema instanceof z.ZodObject) {
          nextSchema = cfg.inputSchema.extend({ project: projectSchemaField });
        } else if (cfg.inputSchema && typeof cfg.inputSchema === "object") {
          nextSchema = {
            ...(cfg.inputSchema as Record<string, unknown>),
            project: projectSchemaField,
          };
        } else {
          nextSchema = { project: projectSchemaField };
        }
      }

      const wrappedCb = async (args: unknown, extra: unknown) => {
        const argObj = (args && typeof args === "object" ? args : {}) as { project?: unknown };
        if (typeof argObj.project === "string" && argObj.project.trim() && projectIdentity) {
          const match = resolveProjectRef(argObj.project, [projectIdentity]);
          if (match.kind !== "ok") {
            return {
              isError: true,
              content: [
                { type: "text" as const, text: `[project: ${projectIdentity.name}]` },
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    error: "PROJECT_MISMATCH",
                    message: `PROJECT_MISMATCH: This window is "${projectIdentity.slug}" (${projectIdentity.name}), not "${argObj.project}". Call again with project="${projectIdentity.slug}" or call list_projects.`,
                    expectedSlug: projectIdentity.slug,
                  }),
                },
              ],
            };
          }
        }
        if (!isToolAllowedForScope(name, tokenScope)) {
          void services.audit
            .record({
              operation: name,
              client: resolveClientLabel(),
              result: "DENIED",
              decision: "policy",
              detail: `TOKEN_SCOPE_DENIED:${tokenScope}`,
              sessionId: sessionIdStorage.getStore()?.sessionId,
              tokenId,
              tokenName,
            })
            .catch(() => undefined);
          return toolErrorFromWorkspaceMCP(
            new WorkspaceMCPError(
              "USER_PERMISSION_DENIED",
              `Token scope '${tokenScope}' does not permit '${name}'.`,
            ),
          );
        }
        const def = TOOL_DEF_MAP.get(name);
        const reqId = requestIdStorage.getStore();
        if (
          def &&
          !def.annotations.readOnlyHint &&
          (IDEMPOTENT_MUTATION_TOOLS.has(name) || Boolean(reqId))
        ) {
          const a = argObj as {
            path?: unknown;
            destination?: unknown;
            patch_text?: unknown;
          };
          const affectedPaths: string[] = [];
          if (typeof a.path === "string" && a.path.trim()) {
            affectedPaths.push(a.path.trim());
          }
          if (typeof a.destination === "string" && a.destination.trim()) {
            affectedPaths.push(a.destination.trim());
          }
          if (name === "apply_patch" && typeof a.patch_text === "string") {
            for (const line of a.patch_text.split(/\r?\n/)) {
              const m = line.match(
                /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/,
              );
              if (m?.[1]?.trim()) {
                affectedPaths.push(m[1].trim());
              }
            }
          }
          const key = computeIdempotencyKey({
            tokenId: tokenId ?? "primary",
            toolName: name,
            args: argObj,
            requestId: reqId,
          });
          return idempotency.execute({
            key,
            affectedPaths: [...new Set(affectedPaths)],
            resolveHashes: async (pathsToHash) => {
              const out: Array<{ path: string; sha256: string | null }> = [];
              for (const p of pathsToHash) {
                try {
                  const resolved = await workspace.resolve(p);
                  const content = await resolved.fs.readFileIfExists(resolved.relativePath);
                  out.push({
                    path: p,
                    sha256: content === undefined ? null : contentSha256(content),
                  });
                } catch {
                  out.push({ path: p, sha256: null });
                }
              }
              return out;
            },
            run: () =>
              (
                cb as (
                  a: unknown,
                  e: unknown,
                ) => Promise<{
                  content?: Array<{ type: string; text?: string }>;
                  isError?: boolean;
                }>
              )(args, extra),
          });
        }
        return (cb as (a: unknown, e: unknown) => unknown)(args, extra);
      };

      return (origRegisterTool as (...args: unknown[]) => unknown)(
        name,
        { ...cfg, inputSchema: nextSchema },
        wrappedCb,
      );
    }) as typeof server.registerTool;

    registerMcpTools(server, ctx);

    server.registerResource(
      "project-context",
      "workspacemcp://project-context",
      {
        title: "Shared Project Context",
        description:
          "Agent-independent project summary, objective, active task, decisions, TODOs, and recent file touches.",
        mimeType: "application/json",
      },
      async (uri) => {
        const project = await services.context.getContext();
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(project, null, 2),
            },
          ],
        };
      },
    );

    server.registerResource(
      "handoff-prompt",
      "workspacemcp://handoff-prompt",
      {
        title: "AI Handoff Summary",
        description:
          "Ready-to-read Markdown handoff summary for continuing work from another AI client.",
        mimeType: "text/markdown",
      },
      async (uri) => {
        const project = await services.context.getContext();
        const [gitBranch, gitStatus] = await Promise.all([
          services.git?.branch().catch(() => undefined),
          services.git?.status().catch(() => undefined),
        ]);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/markdown",
              text: buildHandoffPrompt(project, { gitBranch, gitStatus }),
            },
          ],
        };
      },
    );

    server.registerPrompt(
      "start_session",
      {
        title: "Start WorkspaceMCP Session",
        description:
          "One-call session bootstrap: project, git status, context, checks, checkpoint, and rules.",
      },
      async () => {
        const payload = await buildSessionBootstrapPayload(ctx);
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: JSON.stringify(payload, null, 2),
              },
            },
          ],
        };
      },
    );

    server.registerPrompt(
      "select_project",
      {
        title: "Select Project Workflow",
        description:
          "Workflow for selecting and pinning a project across multi-project WorkspaceMCP sessions.",
      },
      async () => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                "Several projects may be open. At the start of a task:\n" +
                "1. Call list_projects to see open projects (slug, name, folder, branch, dirty, exposed).\n" +
                '2. Pick the target project and pass `project: "<slug>"` on EVERY subsequent tool call.\n' +
                "3. State the project name at the top of each reply.",
            },
          },
        ],
      }),
    );

    server.registerPrompt(
      "resume_handoff",
      {
        title: "Resume Work from Another AI Client",
        description:
          "Loads shared project context and working tree status so a new AI client can seamlessly continue.",
      },
      async () => {
        const project = await services.context.getContext();
        const [gitBranch, gitStatus] = await Promise.all([
          services.git?.branch().catch(() => undefined),
          services.git?.status().catch(() => undefined),
        ]);
        return {
          messages: [
            {
              role: "user" as const,
              content: {
                type: "text" as const,
                text: buildHandoffPrompt(project, { gitBranch, gitStatus }),
              },
            },
          ],
        };
      },
    );

    server.registerPrompt(
      "coding_workflow",
      {
        title: "WorkspaceMCP Coding Workflow",
        description:
          "Recommended loop: get context, read files, edit, check diagnostics, run_checks, update context.",
      },
      async () => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "Follow this workflow in WorkspaceMCP:",
                "1. Call get_project_context to load active objective and decisions.",
                "2. Read target files with read_file / read_files before editing.",
                "3. Make surgical edits with edit_file or apply_patch.",
                "4. Inspect post-edit diagnostics (fix errors before running tests).",
                "5. Run run_checks / run_tests to verify.",
                "6. Call update_project_context when finishing a milestone.",
              ].join("\n"),
            },
          },
        ],
      }),
    );

    return {
      server,
      setClientName(name: string | undefined) {
        sessionClientName = name;
      },
    };
  };

  const startSession = async (
    initializeBody?: unknown,
    tokenName?: string,
  ): Promise<StreamableHTTPServerTransport> => {
    const { server, setClientName } = createMcpServer(tokenName);

    const clientFromInit = extractClientInfoName(initializeBody);
    if (clientFromInit) {
      setClientName(clientFromInit);
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        const sdkName = getMcpClientInfoName(server);
        const name = clientFromInit ?? sdkName ?? tokenName;
        if (sdkName && !clientFromInit) {
          setClientName(sdkName);
        }
        sessions.set(sessionId, {
          server,
          transport,
          clientName: name,
          tokenName,
          lastActivityAt: Date.now(),
          inFlightRequests: 0,
        });
        ensureSweepTimer();
        if (name) {
          const suffix = tokenName && name !== tokenName ? ` [${tokenName}]` : "";
          log.info(`MCP client connected: ${getMcpClientDisplayLabel(server, name)}${suffix}`);
        }
      },
    });

    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
        maybeStopSweepTimer();
      }
    };

    await server.connect(transport);
    return transport;
  };

  const server = http.createServer(async (req, res) => {
    const cfgAllowedOrigins = (() => {
      try {
        return vscode.workspace
          .getConfiguration("workspacemcp")
          .get<string[]>("mcp.allowedOrigins", []);
      } catch {
        return [];
      }
    })();
    const originOptions = {
      tunnelHost: options.tunnelHost,
      allowedOrigins: options.allowedOrigins ?? cfgAllowedOrigins,
    };
    if (!isAllowedOrigin(req, originOptions)) {
      log.warn(`Rejected MCP request due to disallowed Origin: ${String(req.headers.origin)}`);
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "FORBIDDEN_ORIGIN", message: "Origin not allowed." }));
      return;
    }
    setCorsHeaders(res, req, originOptions);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const handleStatelessPost = async (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      body: unknown,
      tokenName?: string,
      tokenScope: TokenScope = "full",
      tokenId?: string,
      pathProfile?: ToolProfile,
      tokenProfile?: ToolProfile,
    ): Promise<void> => {
      const clientFromInit = extractClientInfoName(body);
      const effectiveProfile =
        pathProfile ??
        tokenProfile ??
        options.toolProfile ??
        selectDefaultProfileForClient(clientFromInit ?? tokenName);
      const reg = await readHubRegistry(options.hubBaseDir).catch(() => ({
        version: 1 as const,
        windows: {},
      }));
      const exposedCount = Object.values(reg.windows).filter((w) => w.exposed).length;
      const includeProjectParam = exposedCount >= 2;
      const { server, setClientName } = createMcpServer(
        tokenName,
        tokenScope,
        tokenId,
        undefined,
        effectiveProfile,
        includeProjectParam,
      );
      if (clientFromInit) {
        setClientName(clientFromInit);
      } else if (tokenName) {
        setClientName(tokenName);
      }
      if (clientFromInit) {
        log.info(`MCP client (${clientFromInit}) using tool profile: ${effectiveProfile}`);
      }

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on("close", () => {
        void transport.close?.().catch(() => undefined);
        void server.close().catch(() => undefined);
      });

      const rawReqId =
        body &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        typeof (body as { params?: { arguments?: { request_id?: unknown } } }).params?.arguments
          ?.request_id === "string"
          ? ((body as { params?: { arguments?: { request_id?: string } } }).params?.arguments
              ?.request_id as string)
          : undefined;
      const rawArgSession =
        body &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        typeof (body as { params?: { arguments?: { session?: unknown } } }).params?.arguments
          ?.session === "string"
          ? ((body as { params?: { arguments?: { session?: string } } }).params?.arguments
              ?.session as string)
          : undefined;
      const resolvedSess = resolveSessionId({
        headerSession: req.headers["x-workspacemcp-session"],
        argSession: rawArgSession,
        tokenId,
      });

      await sessionIdStorage.run({ sessionId: resolvedSess }, async () => {
        await requestIdStorage.run(rawReqId, async () => {
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
        });
      });
    };

    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/healthz" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: serverVersion }));
        return;
      }

      if (await oauth.handleRequest(req, res, url)) {
        return;
      }

      const profileMatch = url.pathname.match(/^\/mcp(?:\/(lite|core|full))?$/);
      if (!profileMatch) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
      const pathProfile = profileMatch[1] as ToolProfile | undefined;

      let tokenName: string | undefined;
      let tokenScope: TokenScope = "full";
      let tokenId: string | undefined;
      let tokenProfile: ToolProfile | undefined;
      const hubSecretHeader = req.headers["x-workspacemcp-hub-secret"];
      const hubSecretVal = Array.isArray(hubSecretHeader) ? hubSecretHeader[0] : hubSecretHeader;
      const isHubAuthenticated = Boolean(
        options.hubSecret &&
        hubSecretVal &&
        hubSecretVal.length === options.hubSecret.length &&
        timingSafeEqual(Buffer.from(hubSecretVal, "utf8"), Buffer.from(options.hubSecret, "utf8")),
      );
      if (isHubAuthenticated) {
        const slugHeader = req.headers["x-workspacemcp-project-slug"];
        const slugVal = Array.isArray(slugHeader) ? slugHeader[0] : slugHeader;
        tokenName = slugVal ? `hub:${slugVal}` : "hub";
      } else if (requireAuth) {
        const allowPrimaryInUrl = (() => {
          try {
            return vscode.workspace
              .getConfiguration("workspacemcp")
              .get<boolean>("mcp.allowPrimaryTokenInUrl", true);
          } catch {
            return true;
          }
        })();
        const headerToken = extractAuthTokenFromHeaders(
          req.headers as Record<string, string | string[] | undefined>,
        );
        const queryMatch = headerToken
          ? undefined
          : extractAuthTokenFromQueryWithParam(url, { allowLegacyQueryNames: allowPrimaryInUrl });
        const token = headerToken ?? queryMatch?.token;
        const identity = await auth.resolveTokenIdentity(token);
        if (!identity.valid || (queryMatch && identity.isPrimary && !allowPrimaryInUrl)) {
          log.info("MCP authentication failed");
          const origin = getRequestOrigin(req);
          res.writeHead(401, {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
          });
          res.end(
            JSON.stringify({
              error: "AUTHENTICATION_FAILED",
              message:
                "Authentication required. Re-copy your MCP config or token from the WorkspaceMCP sidebar in VS Code (or re-authorize via OAuth).",
            }),
          );
          return;
        }
        if (queryMatch && identity.isPrimary) {
          const today = new Date().toISOString().slice(0, 10);
          if (lastPrimaryUrlWarningDay !== today) {
            lastPrimaryUrlWarningDay = today;
            log.warn(
              "Primary token used in URL query parameter. Create a separate per-client URL token from the WorkspaceMCP sidebar.",
            );
          }
          options.onPrimaryTokenInUrl?.();
        }
        tokenName = identity.tokenName;
        tokenScope = identity.scope ?? "full";
        tokenId = identity.tokenId;
        tokenProfile = identity.profile;
      }

      let body: unknown;
      if (req.method === "POST") {
        body = await readJsonBody(req);
      }

      if (sessionMode === "stateless") {
        if (req.method === "POST") {
          await handleStatelessPost(
            req,
            res,
            body,
            tokenName,
            tokenScope,
            tokenId,
            pathProfile,
            tokenProfile,
          );
          return;
        }
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed in stateless mode." },
            id: null,
          }),
        );
        return;
      }

      const sessionHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
      const isInitialize =
        body && typeof body === "object" && (body as { method?: string }).method === "initialize";

      if (req.method === "POST") {
        if (isInitialize) {
          log.info(
            tokenName
              ? `MCP authentication succeeded (${tokenName})`
              : "MCP authentication succeeded",
          );
          const transport = await startSession(body, tokenName);
          await transport.handleRequest(req, res, body);
          return;
        }

        if (!sessionId || !sessions.has(sessionId)) {
          sendJsonRpcError(
            res,
            sessionId ? 404 : 400,
            sessionId ? -32004 : -32003,
            sessionId ? "Session not found" : "No session ID provided",
            body,
          );
          return;
        }

        const entry = sessions.get(sessionId)!;
        entry.lastActivityAt = Date.now();
        entry.inFlightRequests++;
        try {
          await entry.transport.handleRequest(req, res, body);
        } finally {
          entry.inFlightRequests = Math.max(0, entry.inFlightRequests - 1);
          entry.lastActivityAt = Date.now();
        }
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        if (!sessionId || !sessions.has(sessionId)) {
          res.writeHead(sessionId ? 404 : 400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: sessionId ? -32004 : -32003,
                message: sessionId ? "Session not found" : "No session ID provided",
              },
              id: null,
            }),
          );
          return;
        }

        await sessions.get(sessionId)!.transport.handleRequest(req, res);
        return;
      }

      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method Not Allowed");
    } catch (err: unknown) {
      log.error(err instanceof Error ? err.message : "MCP request handling failed");
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          }),
        );
      }
    }
  });

  const port = await listen(server, preferredPort);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.on("connection", (socket) => {
    socket.setNoDelay(true);
  });
  log.info("MCP server started");
  log.info(`Workspace roots: ${workspace.roots.map((r) => r.name).join(", ")}`);
  log.info(`Port: ${port}`);

  const IDLE_SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  const maybeStopSweepTimer = (): void => {
    if (sessions.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
  };
  const ensureSweepTimer = (): void => {
    if (sweepTimer) {
      return;
    }
    sweepTimer = setInterval(
      () => {
        const cutoff = Date.now() - IDLE_SESSION_TTL_MS;
        for (const [sid, entry] of sessions.entries()) {
          if (entry.inFlightRequests === 0 && entry.lastActivityAt < cutoff) {
            sessions.delete(sid);
            void entry.transport.close?.().catch(() => undefined);
            void entry.server.close().catch(() => undefined);
          }
        }
        maybeStopSweepTimer();
      },
      2 * 60 * 1000,
    );
    sweepTimer.unref?.();
  };

  return {
    port,
    listSessions() {
      return [...sessions.entries()].map(([sessionId, entry]) => ({
        sessionId,
        clientName: entry.clientName,
        tokenName: entry.tokenName,
        lastActivityAt: entry.lastActivityAt,
      }));
    },
    async stop() {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = undefined;
      }
      for (const entry of sessions.values()) {
        try {
          await entry.transport.close?.();
        } catch {
          // ignore
        }
        try {
          await entry.server.close();
        } catch {
          // ignore
        }
      }
      sessions.clear();

      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      log.info("MCP server stopped");
    },
  };
}

function listen(server: http.Server, preferredPort: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(preferredPort, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to determine MCP server port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function sendJsonRpcError(
  res: http.ServerResponse,
  status: number,
  code: number,
  message: string,
  body: unknown,
): void {
  const id = body && typeof body === "object" && "id" in body ? (body as { id: unknown }).id : null;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id }));
}
