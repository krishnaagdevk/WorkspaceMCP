import * as crypto from "node:crypto";
import * as http from "node:http";
import type { Logger } from "../logger.js";
import { isAllowedOrigin } from "../mcp/transport.js";
import {
  defaultHubBaseDir,
  hashAuthToken,
  isProcessAlive,
  readHubAuth,
  readHubRegistry,
  updateHubRegistry,
  writeHubAuth,
  type HubProcessInfo,
  type RegisteredWindowEntry,
} from "./registry.js";
import { resolveRoute, type RoutePathInfo } from "./resolveRoute.js";

export interface HubServerOptions {
  port: number;
  hubSecret: string;
  baseDir?: string;
  requireAuth?: boolean;
  sharedTokenHash?: string;
  namedTokenHashes?: string[];
  routeRootToFocusedWindow?: boolean;
  publicUrl?: string;
  publicProvider?: "ngrok" | "cloudflare";
  staticDomain?: string;
  configHash?: string;
  allowedOrigins?: string[];
  idleShutdownMs?: number;
  healthIntervalMs?: number;
  upstreamTimeoutMs?: number;
  maxBodyBytes?: number;
  log?: Pick<Logger, "info" | "warn" | "error">;
  onIdleShutdown?: () => void | Promise<void>;
  onShutdownRequest?: () => void | Promise<void>;
}

export interface HubServerHandle {
  port: number;
  hubSecret: string;
  listWindows(): RegisteredWindowEntry[];
  setPublicTunnelInfo(info: {
    publicUrl?: string;
    publicProvider?: "ngrok" | "cloudflare";
    staticDomain?: string;
    tunnelState?: "connected" | "reconnecting" | "error" | "stopped";
  }): Promise<void>;
  setAuthHashes(sharedTokenHash?: string, namedTokenHashes?: string[]): void;
  setRouteRootToFocusedWindow(enabled: boolean): void;
  pruneStaleWindows(): Promise<void>;
  stop(): Promise<void>;
}

const DEFAULT_UPSTREAM_TIMEOUT_MS = 210_000;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractBearerOrQueryToken(req: http.IncomingMessage, url: URL): string | undefined {
  const authHeader = req.headers.authorization;
  const headerVal = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (headerVal) {
    const match = headerVal.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  const custom =
    req.headers["x-workspacemcp-token"] ??
    req.headers["x-repobridge-token"] ??
    req.headers["x-repo-bridge-token"];
  const customVal = Array.isArray(custom) ? custom[0] : custom;
  if (customVal?.trim()) {
    return customVal.trim();
  }
  const queryToken =
    url.searchParams.get("access_token") ??
    url.searchParams.get("token") ??
    url.searchParams.get("api_key");
  return queryToken?.trim() || undefined;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) {
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function getHubRequestOrigin(req: http.IncomingMessage): string {
  const protoHeader = req.headers["x-forwarded-proto"];
  const rawProto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const proto = rawProto?.split(",")[0]?.trim() || "http";

  const hostHeader = req.headers["x-forwarded-host"] ?? req.headers.host ?? "127.0.0.1";
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const host = rawHost.split(",")[0]?.trim() || "127.0.0.1";

  return `${proto}://${host}`;
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
  }
}

async function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function startHubServer(options: HubServerOptions): Promise<HubServerHandle> {
  const baseDir = options.baseDir ?? defaultHubBaseDir();
  const requireAuth = options.requireAuth ?? true;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  const initialAuth = await readHubAuth(baseDir);
  let sharedTokenHash = options.sharedTokenHash ?? initialAuth.sharedTokenHash;
  let namedTokenHashes = new Set(options.namedTokenHashes ?? initialAuth.namedTokenHashes);
  const projectTokenHashes = new Map<string, string>(
    Object.entries(initialAuth.projectTokenHashes),
  );

  let publicUrl = options.publicUrl;
  let publicProvider = options.publicProvider;
  let staticDomain = options.staticDomain;
  const configHash = options.configHash;
  let tunnelState: "connected" | "reconnecting" | "error" | "stopped" = publicUrl
    ? "connected"
    : "stopped";
  const allowedOrigins = options.allowedOrigins ?? [];
  const idleShutdownMs = options.idleShutdownMs ?? 60_000;
  const healthIntervalMs = options.healthIntervalMs ?? 15_000;
  const startedAt = new Date().toISOString();

  const windows = new Map<string, RegisteredWindowEntry>();
  const healthFailures = new Map<string, number>();
  const failedAuthByIp = new Map<string, number[]>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const persistAuth = async (): Promise<void> => {
    const projectObj: Record<string, string> = {};
    for (const [slug, hash] of projectTokenHashes.entries()) {
      projectObj[slug] = hash;
    }
    await writeHubAuth(
      {
        version: 1,
        sharedTokenHash,
        namedTokenHashes: Array.from(namedTokenHashes),
        projectTokenHashes: projectObj,
      },
      baseDir,
    );
  };

  const getClientRateLimitKey = (req: http.IncomingMessage): string => {
    const remote = req.socket.remoteAddress ?? "unknown";
    const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (isLoopback) {
      const fwd = req.headers["x-forwarded-for"];
      const fwdVal = Array.isArray(fwd) ? fwd[0] : fwd;
      const firstHop = fwdVal?.split(",")[0]?.trim();
      if (firstHop) {
        return firstHop;
      }
    }
    return remote;
  };

  const isAuthRateLimited = (req: http.IncomingMessage): boolean => {
    const ip = getClientRateLimitKey(req);
    const now = Date.now();
    const recent = (failedAuthByIp.get(ip) ?? []).filter((ts) => now - ts < 60_000);
    if (recent.length >= 30) {
      failedAuthByIp.set(ip, recent);
      return true;
    }
    return false;
  };

  const recordAuthFailure = (req: http.IncomingMessage): void => {
    const ip = getClientRateLimitKey(req);
    const now = Date.now();
    const recent = (failedAuthByIp.get(ip) ?? []).filter((ts) => now - ts < 60_000);
    recent.push(now);
    failedAuthByIp.set(ip, recent);
  };

  const isAuthorizedToken = (token: string | undefined, lockedSlug?: string): boolean => {
    if (!requireAuth) {
      return true;
    }
    if (!token) {
      return false;
    }
    const candidateHash = hashAuthToken(token);
    if (sharedTokenHash && timingSafeEqualString(candidateHash, sharedTokenHash)) {
      return true;
    }
    for (const namedHash of namedTokenHashes) {
      if (timingSafeEqualString(candidateHash, namedHash)) {
        return true;
      }
    }
    if (lockedSlug) {
      const projHash = projectTokenHashes.get(lockedSlug);
      if (projHash && timingSafeEqualString(candidateHash, projHash)) {
        return true;
      }
    }
    return false;
  };

  let boundPort = options.port;

  const persistRegistry = async (): Promise<void> => {
    await updateHubRegistry((reg) => {
      const hubInfo: HubProcessInfo = {
        pid: process.pid,
        port: boundPort,
        localBaseUrl: `http://127.0.0.1:${boundPort}`,
        publicUrl,
        publicProvider,
        staticDomain,
        configHash,
        tunnelState,
        startedAt,
      };
      reg.hub = hubInfo;
      reg.windows = {};
      for (const [slug, entry] of windows.entries()) {
        reg.windows[slug] = entry;
      }
    }, baseDir);
  };

  const refreshIdleTimer = (): void => {
    if (stopped || idleShutdownMs <= 0) {
      return;
    }
    if (windows.size > 0) {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      return;
    }
    if (!idleTimer) {
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        if (!stopped && windows.size === 0) {
          options.log?.info("WorkspaceMCP Hub idle with 0 registered windows; shutting down.");
          void options.onIdleShutdown?.();
        }
      }, idleShutdownMs);
      idleTimer.unref?.();
    }
  };

  const pruneStaleWindows = async (): Promise<void> => {
    let changed = false;
    for (const [slug, entry] of Array.from(windows.entries())) {
      if (!isProcessAlive(entry.pid)) {
        windows.delete(slug);
        healthFailures.delete(slug);
        changed = true;
        continue;
      }
      let healthy = false;
      try {
        const res = await fetch(`http://127.0.0.1:${entry.port}/healthz`, {
          signal: AbortSignal.timeout(2_000),
        });
        healthy = res.ok;
      } catch {
        healthy = false;
      }
      if (healthy) {
        healthFailures.delete(slug);
      } else {
        const count = (healthFailures.get(slug) ?? 0) + 1;
        if (count >= 2) {
          windows.delete(slug);
          healthFailures.delete(slug);
          changed = true;
        } else {
          healthFailures.set(slug, count);
        }
      }
    }
    if (changed) {
      await persistRegistry().catch(() => undefined);
      refreshIdleTimer();
    }
  };

  const forwardToWindow = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    entry: RegisteredWindowEntry,
    targetPathAndQuery: string,
    preReadBody?: Buffer,
    rpcId: string | number | null = null,
  ): Promise<void> => {
    const targetUrl = `http://127.0.0.1:${entry.port}${targetPathAndQuery}`;
    let body: Buffer | undefined = preReadBody;
    if (body === undefined && req.method !== "GET" && req.method !== "HEAD") {
      body = await readRawBody(req, maxBodyBytes);
    }

    const headers: Record<string, string> = {};
    const skipHeaders = new Set([
      "host",
      "connection",
      "content-length",
      "keep-alive",
      "transfer-encoding",
      "te",
      "trailer",
      "upgrade",
      "proxy-connection",
      "expect",
    ]);
    for (const [key, value] of Object.entries(req.headers)) {
      if (!value) {
        continue;
      }
      const lower = key.toLowerCase();
      if (skipHeaders.has(lower)) {
        continue;
      }
      headers[key] = Array.isArray(value) ? value.join(", ") : value;
    }
    headers["x-workspacemcp-hub-secret"] = options.hubSecret;
    headers["x-workspacemcp-project-slug"] = entry.slug;
    if (!headers["x-forwarded-host"] && req.headers.host) {
      headers["x-forwarded-host"] = req.headers.host;
    }

    const controller = new AbortController();
    const timeoutHandle = setTimeout(
      () => controller.abort(new Error("UPSTREAM_TIMEOUT")),
      upstreamTimeoutMs,
    );
    const onClientClose = () => {
      if (!res.writableFinished) {
        controller.abort(new Error("CLIENT_DISCONNECTED"));
      }
    };
    res.on("close", onClientClose);

    try {
      const upstream = await fetch(targetUrl, {
        method: req.method,
        headers,
        body: body && body.length > 0 ? new Uint8Array(body) : undefined,
        redirect: "manual",
        signal: controller.signal,
      });

      const responseHeaders: Record<string, string> = {};
      upstream.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === "transfer-encoding" || lower === "connection") {
          return;
        }
        responseHeaders[key] = value;
      });
      const responseBuf = Buffer.from(await upstream.arrayBuffer());
      if (!res.writableEnded) {
        res.writeHead(upstream.status, responseHeaders);
        res.end(responseBuf);
      }
    } catch {
      if (res.writableEnded || controller.signal.reason?.message === "CLIENT_DISCONNECTED") {
        return;
      }
      if (controller.signal.reason?.message === "UPSTREAM_TIMEOUT") {
        sendJson(res, 504, {
          jsonrpc: "2.0",
          id: rpcId,
          error: {
            code: -32000,
            message: `Upstream window "${entry.slug}" timed out after ${Math.round(upstreamTimeoutMs / 1000)}s.`,
            data: { code: "PROJECT_UNAVAILABLE" },
          },
        });
        return;
      }
      windows.delete(entry.slug);
      healthFailures.delete(entry.slug);
      await persistRegistry().catch(() => undefined);
      refreshIdleTimer();
      sendJson(res, 503, {
        jsonrpc: "2.0",
        id: rpcId,
        error: {
          code: -32002,
          message: `Project "${entry.name}" (${entry.slug}) closed or became unreachable.`,
          data: { code: "PROJECT_UNAVAILABLE" },
        },
      });
    } finally {
      clearTimeout(timeoutHandle);
      res.off("close", onClientClose);
    }
  };

  const verifyHubControlSecret = (req: http.IncomingMessage): boolean => {
    const raw = req.headers["x-workspacemcp-hub-secret"];
    const val = Array.isArray(raw) ? raw[0] : raw;
    return Boolean(val && timingSafeEqualString(val, options.hubSecret));
  };

  const handleMcpEndpoint = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    pathInfo: RoutePathInfo,
    targetSubPath: string,
  ): Promise<void> => {
    const tunnelHost = publicUrl
      ? (() => {
          try {
            return new URL(publicUrl).hostname;
          } catch {
            return undefined;
          }
        })()
      : undefined;
    if (!isAllowedOrigin(req, { tunnelHost, allowedOrigins })) {
      options.log?.warn(
        `Rejected Hub request due to disallowed Origin: ${String(req.headers.origin)}`,
      );
      sendJson(res, 403, { error: "ORIGIN_NOT_ALLOWED", message: "Origin not allowed." });
      return;
    }

    const origin = getHubRequestOrigin(req);
    const metaSuffix =
      pathInfo.mode === "locked" ? `/p/${encodeURIComponent(pathInfo.slug)}/mcp` : "";
    const wwwAuth = {
      "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${metaSuffix}"`,
    };

    const token = extractBearerOrQueryToken(req, url);
    const lockedSlug = pathInfo.mode === "locked" ? pathInfo.slug : undefined;
    if (!isAuthorizedToken(token, lockedSlug)) {
      if (isAuthRateLimited(req)) {
        sendJson(res, 429, {
          error: "TOO_MANY_REQUESTS",
          message: "Too many failed authentication attempts. Wait a minute and try again.",
        });
        return;
      }
      recordAuthFailure(req);
      sendJson(
        res,
        401,
        {
          error: "AUTHENTICATION_FAILED",
          message:
            "Authentication required. Re-copy your MCP config or token from the WorkspaceMCP sidebar in VS Code (or re-authorize via OAuth).",
        },
        wwwAuth,
      );
      return;
    }

    if (req.method !== "POST") {
      if (pathInfo.mode === "locked") {
        const locked = windows.get(pathInfo.slug);
        if (!locked || !locked.exposed) {
          sendJson(res, 404, {
            error: "PROJECT_NOT_FOUND",
            message: `Project "${pathInfo.slug}" is not open or not exposed.`,
          });
          return;
        }
        await forwardToWindow(req, res, locked, `${targetSubPath}${url.search}`);
        return;
      }
      const exposed = Array.from(windows.values())
        .filter((w) => w.exposed)
        .sort((a, b) => b.lastHeartbeat - a.lastHeartbeat);
      if (!exposed[0]) {
        sendJson(res, 503, {
          error: "PROJECT_UNAVAILABLE",
          message: "No VS Code / Antigravity projects are currently open and exposed.",
        });
        return;
      }
      await forwardToWindow(req, res, exposed[0], `${targetSubPath}${url.search}`);
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `Request body exceeds ${maxBodyBytes} byte limit.` },
        });
        return;
      }
      throw err;
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody.toString("utf8"));
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON." },
      });
      return;
    }

    const decision = resolveRoute(parsedBody, Array.from(windows.values()), pathInfo);
    if (decision.kind === "error") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: decision.id,
        error: {
          code: decision.jsonRpcCode,
          message: decision.message,
          data: {
            code: decision.code,
            projects: decision.projects,
          },
        },
      });
      return;
    }

    await forwardToWindow(
      req,
      res,
      decision.target,
      `${targetSubPath}${url.search}`,
      rawBody,
      decision.kind === "forward" &&
        parsedBody &&
        typeof parsedBody === "object" &&
        !Array.isArray(parsedBody) &&
        "id" in parsedBody
        ? ((parsedBody as { id?: string | number | null }).id ?? null)
        : null,
    );
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/healthz") {
      if (!verifyHubControlSecret(req)) {
        sendJson(res, 200, { ok: true, role: "hub" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        role: "hub",
        pid: process.pid,
        port: boundPort,
        publicUrl: publicUrl ?? null,
        tunnelState,
        windowCount: windows.size,
        windows: Array.from(windows.values()).map((w) => ({
          slug: w.slug,
          name: w.name,
          folder: w.folder,
          port: w.port,
          exposed: w.exposed,
          lastHeartbeat: w.lastHeartbeat,
        })),
      });
      return;
    }

    if (pathname.startsWith("/_hub/")) {
      if (!verifyHubControlSecret(req)) {
        sendJson(res, 401, { error: "HUB_UNAUTHORIZED" });
        return;
      }
      const rawBody = await readRawBody(req, maxBodyBytes);
      let parsed: Record<string, unknown> = {};
      try {
        parsed =
          rawBody.length > 0
            ? (JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>)
            : {};
      } catch {
        sendJson(res, 400, { error: "INVALID_JSON" });
        return;
      }

      if (req.method === "POST" && pathname === "/_hub/auth") {
        if ("sharedTokenHash" in parsed) {
          sharedTokenHash =
            typeof parsed.sharedTokenHash === "string" && parsed.sharedTokenHash.trim()
              ? parsed.sharedTokenHash.trim()
              : undefined;
        }
        if (Array.isArray(parsed.namedTokenHashes)) {
          namedTokenHashes = new Set(
            parsed.namedTokenHashes.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            ),
          );
        }
        if (parsed.projectTokenHashes && typeof parsed.projectTokenHashes === "object") {
          projectTokenHashes.clear();
          for (const [slug, h] of Object.entries(
            parsed.projectTokenHashes as Record<string, unknown>,
          )) {
            if (typeof h === "string" && h.trim()) {
              projectTokenHashes.set(slug, h.trim());
            }
          }
        }
        await persistAuth();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/_hub/shutdown") {
        sendJson(res, 200, { ok: true });
        void options.onShutdownRequest?.();
        return;
      }

      if (req.method === "POST" && pathname === "/_hub/register") {
        const slug = String(parsed.slug ?? "").trim();
        const port = Number(parsed.port);
        const pid = Number(parsed.pid);
        const name = String(parsed.name ?? parsed.workspaceName ?? slug).trim();
        const folder = String(parsed.folder ?? name).trim();
        if (!slug || !Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) {
          sendJson(res, 400, { error: "INVALID_REGISTRATION" });
          return;
        }
        let authDirty = false;
        if (typeof parsed.sharedTokenHash === "string" && parsed.sharedTokenHash.trim()) {
          sharedTokenHash = parsed.sharedTokenHash.trim();
          authDirty = true;
        }
        if (Array.isArray(parsed.namedTokenHashes)) {
          namedTokenHashes = new Set(
            parsed.namedTokenHashes.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            ),
          );
          authDirty = true;
        }
        if (typeof parsed.tokenHash === "string" && parsed.tokenHash.trim()) {
          projectTokenHashes.set(slug, parsed.tokenHash.trim());
          authDirty = true;
        }
        if (authDirty) {
          await persistAuth();
        }
        const now = Date.now();
        const existing = windows.get(slug);
        const entry: RegisteredWindowEntry = {
          slug,
          name,
          folder,
          branch: typeof parsed.branch === "string" ? parsed.branch : existing?.branch,
          dirty: typeof parsed.dirty === "boolean" ? parsed.dirty : existing?.dirty,
          port,
          pid,
          exposed:
            typeof parsed.exposed === "boolean" ? parsed.exposed : (existing?.exposed ?? true),
          startedAt: existing?.startedAt ?? new Date(now).toISOString(),
          lastHeartbeat: now,
        };
        windows.set(slug, entry);
        healthFailures.delete(slug);
        await persistRegistry();
        refreshIdleTimer();
        sendJson(res, 200, {
          ok: true,
          slug,
          port: boundPort,
          publicUrl: publicUrl ?? null,
          localBaseUrl: `http://127.0.0.1:${boundPort}`,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/_hub/heartbeat") {
        const slug = String(parsed.slug ?? "").trim();
        const existing = windows.get(slug);
        if (existing) {
          existing.lastHeartbeat = Date.now();
          if (typeof parsed.branch === "string") {
            existing.branch = parsed.branch;
          }
          if (typeof parsed.dirty === "boolean") {
            existing.dirty = parsed.dirty;
          }
          if (typeof parsed.exposed === "boolean") {
            existing.exposed = parsed.exposed;
          }
          await persistRegistry();
        }
        sendJson(res, 200, { ok: Boolean(existing) });
        return;
      }

      if (req.method === "POST" && pathname === "/_hub/expose") {
        const slug = String(parsed.slug ?? "").trim();
        const existing = windows.get(slug);
        if (existing && typeof parsed.exposed === "boolean") {
          existing.exposed = parsed.exposed;
          existing.lastHeartbeat = Date.now();
          await persistRegistry();
        }
        sendJson(res, 200, { ok: Boolean(existing) });
        return;
      }

      if (req.method === "POST" && pathname === "/_hub/unregister") {
        const slug = String(parsed.slug ?? "").trim();
        const pid = Number(parsed.pid);
        const existing = windows.get(slug);
        if (existing && (!Number.isInteger(pid) || existing.pid === pid)) {
          windows.delete(slug);
          healthFailures.delete(slug);
          await persistRegistry();
          refreshIdleTimer();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/_hub/focus") {
        const slug = String(parsed.slug ?? "").trim();
        const existing = windows.get(slug);
        if (existing) {
          existing.lastHeartbeat = Date.now();
          await persistRegistry();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: "UNKNOWN_HUB_CONTROL_ROUTE" });
      return;
    }

    // Forward OAuth discovery & endpoints (/.well-known/*, /oauth/*) to a healthy exposed window
    if (pathname.startsWith("/.well-known/") || pathname.startsWith("/oauth/")) {
      const slugMatch = pathname.match(/^\/\.well-known\/[^/]+\/p\/([^/]+)/);
      const requestedSlug = slugMatch?.[1] ? decodeURIComponent(slugMatch[1]) : undefined;
      const exposedSorted = Array.from(windows.values())
        .filter((w) => w.exposed)
        .sort((a, b) => a.slug.localeCompare(b.slug));
      const targetEntry =
        (requestedSlug ? windows.get(requestedSlug) : undefined) ??
        exposedSorted[0] ??
        Array.from(windows.values()).sort((a, b) => a.slug.localeCompare(b.slug))[0];
      if (!targetEntry) {
        sendJson(res, 503, {
          error: "PROJECT_UNAVAILABLE",
          message: "No VS Code / Antigravity project window is currently open to handle OAuth.",
        });
        return;
      }
      await forwardToWindow(req, res, targetEntry, `${pathname}${url.search}`);
      return;
    }

    // Legacy locked route: /p/<slug>/mcp
    const projectMatch = pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
    if (projectMatch) {
      const slug = decodeURIComponent(projectMatch[1]!);
      const subPath = projectMatch[2] || "/mcp";
      await handleMcpEndpoint(req, res, url, { mode: "locked", slug }, subPath);
      return;
    }

    // Primary single-connector route: /mcp (and /mcp/lite, /mcp/core, /mcp/full)
    if (pathname === "/mcp" || /^\/mcp\/(?:lite|core|full)$/.test(pathname)) {
      await handleMcpEndpoint(req, res, url, { mode: "single" }, pathname);
      return;
    }

    sendJson(res, 404, { error: "NOT_FOUND" });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", onError);
      const addr = server.address();
      if (addr && typeof addr === "object") {
        boundPort = addr.port;
      }
      resolve();
    });
  });

  const existingReg = await readHubRegistry(baseDir);
  for (const [slug, entry] of Object.entries(existingReg.windows)) {
    if (isProcessAlive(entry.pid)) {
      windows.set(slug, entry);
    }
  }
  await persistRegistry();
  refreshIdleTimer();

  const healthTimer =
    healthIntervalMs > 0
      ? setInterval(() => {
          void pruneStaleWindows();
        }, healthIntervalMs)
      : undefined;
  healthTimer?.unref?.();

  return {
    get port() {
      return boundPort;
    },
    hubSecret: options.hubSecret,
    listWindows() {
      return Array.from(windows.values());
    },
    async setPublicTunnelInfo(info) {
      publicUrl = info.publicUrl;
      publicProvider = info.publicProvider;
      staticDomain = info.staticDomain;
      if (info.tunnelState) {
        tunnelState = info.tunnelState;
      } else {
        tunnelState = publicUrl ? "connected" : "stopped";
      }
      await persistRegistry();
    },
    setAuthHashes(nextShared, nextNamed) {
      sharedTokenHash = nextShared;
      if (nextNamed) {
        namedTokenHashes = new Set(nextNamed);
      }
      void persistAuth().catch(() => undefined);
    },
    setRouteRootToFocusedWindow() {
      // Single-connector /mcp routing is now always active per Multi-Project Contract
    },
    pruneStaleWindows,
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (healthTimer) {
        clearInterval(healthTimer);
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
