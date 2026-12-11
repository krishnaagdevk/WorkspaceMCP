import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthenticationManager } from "./authenticationManager.js";
import type { Logger } from "../logger.js";

interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  clientName?: string;
  redirectUris: string[];
  createdAt: number;
  lastUsedAt: number;
}

interface AuthCodeEntry {
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectHost: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  issuedFromTokenId: string;
  expiresAt: number;
}

interface RefreshTokenEntry {
  clientId: string;
  clientName: string;
  redirectHost: string;
  grantTokenId: string;
  issuedFromTokenId: string;
  scope: string;
  expiresAt: number;
}

export interface OAuthHandlerOptions {
  auth: AuthenticationManager;
  requireAuth: boolean;
  log: Logger;
  confirmConsent?: (info: { clientName: string; redirectHost: string }) => Promise<boolean>;
  onAuthChanged?: () => void | Promise<void>;
}

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
// Local tool: tokens do not expire in practice; revoke from the sidebar instead.
// expires_in is omitted from token responses (optional per RFC 6749) so clients never schedule a refresh.
const REFRESH_TOKEN_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const MAX_FORM_BYTES = 64 * 1024;
const OAUTH_CLIENTS_SECRET_KEY = "workspacemcp.oauth.clients.v1";
const OAUTH_REFRESH_SECRET_KEY = "workspacemcp.oauth.refresh.v1";
const MAX_STORED_CLIENTS = 20;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;

export function getRequestOrigin(req: IncomingMessage): string {
  const protoHeader = req.headers["x-forwarded-proto"];
  const rawProto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const proto = rawProto?.split(",")[0]?.trim() || "http";

  const hostHeader = req.headers["x-forwarded-host"] ?? req.headers["host"] ?? "127.0.0.1";
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const host = rawHost.split(",")[0]?.trim() || "127.0.0.1";

  return `${proto}://${host}`;
}

export class McpOAuthHandler {
  private readonly auth: AuthenticationManager;
  private readonly requireAuth: boolean;
  private readonly log: Logger;
  private readonly confirmConsent?: (info: {
    clientName: string;
    redirectHost: string;
  }) => Promise<boolean>;
  private readonly onAuthChanged?: () => void | Promise<void>;
  private readonly clients = new Map<string, RegisteredClient>();
  private readonly authCodes = new Map<string, AuthCodeEntry>();
  private readonly refreshTokens = new Map<string, RefreshTokenEntry>();
  private readonly registrationTimes: number[] = [];
  private loadedFromSecrets = false;

  constructor(options: OAuthHandlerOptions) {
    this.auth = options.auth;
    this.requireAuth = options.requireAuth;
    this.log = options.log;
    this.confirmConsent = options.confirmConsent;
    this.onAuthChanged = options.onAuthChanged;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loadedFromSecrets) {
      return;
    }
    this.loadedFromSecrets = true;
    try {
      const secrets = this.auth.getSecretStorage();
      const rawClients = await secrets.get(OAUTH_CLIENTS_SECRET_KEY);
      if (rawClients) {
        const list = JSON.parse(rawClients) as RegisteredClient[];
        if (Array.isArray(list)) {
          for (const c of list) {
            if (c?.clientId && Array.isArray(c.redirectUris)) {
              this.clients.set(c.clientId, c);
            }
          }
        }
      }
      const rawRefresh = await secrets.get(OAUTH_REFRESH_SECRET_KEY);
      if (rawRefresh) {
        const entries = JSON.parse(rawRefresh) as Array<[string, RefreshTokenEntry]>;
        if (Array.isArray(entries)) {
          for (const [k, v] of entries) {
            if (k && v && v.expiresAt > Date.now()) {
              this.refreshTokens.set(k, v);
            }
          }
        }
      }
    } catch {
      // ignore corrupt persisted state
    }
  }

  private async persistClients(): Promise<void> {
    try {
      await this.auth
        .getSecretStorage()
        .store(OAUTH_CLIENTS_SECRET_KEY, JSON.stringify([...this.clients.values()]));
    } catch {
      // ignore
    }
  }

  private async persistRefreshTokens(): Promise<void> {
    try {
      await this.auth
        .getSecretStorage()
        .store(OAUTH_REFRESH_SECRET_KEY, JSON.stringify([...this.refreshTokens.entries()]));
    } catch {
      // ignore
    }
  }

  /**
   * Handles OAuth discovery, registration, authorization, and token endpoints.
   * Returns true if the request was handled, false if the path is not an OAuth route.
   */
  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const pathname = url.pathname;
    const origin = getRequestOrigin(req);

    if (
      pathname === "/.well-known/oauth-protected-resource" ||
      pathname.startsWith("/.well-known/oauth-protected-resource/")
    ) {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return true;
      }
      const suffix = pathname.slice("/.well-known/oauth-protected-resource".length);
      const resourcePath = suffix && suffix !== "/" ? suffix : "/mcp";
      sendJson(res, 200, {
        resource: `${origin}${resourcePath}`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header", "query"],
        scopes_supported: ["mcp:tools"],
      });
      return true;
    }

    if (
      pathname === "/.well-known/oauth-authorization-server" ||
      pathname.startsWith("/.well-known/oauth-authorization-server/") ||
      pathname === "/.well-known/openid-configuration" ||
      pathname.startsWith("/.well-known/openid-configuration/")
    ) {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return true;
      }
      sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          "none",
          "client_secret_post",
          "client_secret_basic",
        ],
        scopes_supported: ["mcp:tools"],
      });
      return true;
    }

    if (pathname === "/oauth/register") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return true;
      }
      await this.ensureLoaded();
      await this.handleRegister(req, res);
      return true;
    }

    if (pathname === "/oauth/authorize") {
      await this.ensureLoaded();
      if (req.method === "GET") {
        this.handleAuthorizeGet(res, url);
        return true;
      }
      if (req.method === "POST") {
        await this.handleAuthorizePost(req, res);
        return true;
      }
      sendMethodNotAllowed(res);
      return true;
    }

    if (pathname === "/oauth/token") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return true;
      }
      await this.ensureLoaded();
      await this.handleToken(req, res);
      return true;
    }

    return false;
  }

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = Date.now();
    while (
      this.registrationTimes.length > 0 &&
      now - this.registrationTimes[0] > REGISTER_WINDOW_MS
    ) {
      this.registrationTimes.shift();
    }
    if (this.registrationTimes.length >= MAX_STORED_CLIENTS) {
      sendJson(res, 429, {
        error: "too_many_requests",
        error_description: "OAuth client registration rate limit exceeded.",
      });
      return;
    }

    let body: Record<string, unknown>;
    try {
      const raw = await readBodyString(req, MAX_FORM_BYTES);
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      sendJson(res, 400, {
        error: "invalid_client_metadata",
        error_description: "Malformed JSON body",
      });
      return;
    }

    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter(
          (u): u is string => typeof u === "string" && isValidRedirectUri(u),
        )
      : [];
    if (redirectUris.length === 0) {
      sendJson(res, 400, {
        error: "invalid_redirect_uri",
        error_description: "At least one valid https (or loopback http) redirect_uri is required.",
      });
      return;
    }
    const clientName = typeof body.client_name === "string" ? body.client_name : undefined;
    const authMethod =
      typeof body.token_endpoint_auth_method === "string"
        ? body.token_endpoint_auth_method
        : "client_secret_post";

    const clientId = `lb_client_${randomUUID()}`;
    const clientSecret =
      authMethod === "none" ? undefined : `lb_secret_${randomBytes(24).toString("hex")}`;

    if (this.clients.size >= MAX_STORED_CLIENTS) {
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      for (const [k, v] of this.clients.entries()) {
        if (v.lastUsedAt < oldestTime) {
          oldestTime = v.lastUsedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        this.clients.delete(oldestKey);
      }
    }

    this.clients.set(clientId, {
      clientId,
      clientSecret,
      clientName,
      redirectUris,
      createdAt: now,
      lastUsedAt: now,
    });
    this.registrationTimes.push(now);
    await this.persistClients();

    this.log.info(`OAuth dynamic client registered: ${clientName ?? clientId}`);

    sendJson(res, 201, {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_secret_expires_at: 0,
      redirect_uris: redirectUris,
      ...(clientName ? { client_name: clientName } : {}),
      token_endpoint_auth_method: authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  private validateAuthorizeParams(params: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
  }): { ok: true; client: RegisteredClient; redirectHost: string } | { ok: false; error: string } {
    const client = this.clients.get(params.clientId);
    if (!client) {
      this.log.warn(`OAuth authorize rejected: unknown client_id=${params.clientId}`);
      return { ok: false, error: "Unknown or unregistered client_id." };
    }
    if (!params.redirectUri || !isValidRedirectUri(params.redirectUri)) {
      this.log.warn(`OAuth authorize rejected: invalid redirect_uri=${params.redirectUri}`);
      return { ok: false, error: "Invalid or missing redirect_uri." };
    }
    if (!client.redirectUris.includes(params.redirectUri)) {
      this.log.warn(
        `OAuth authorize rejected: unregistered redirect_uri=${params.redirectUri} for client_id=${params.clientId}`,
      );
      return { ok: false, error: "redirect_uri is not registered for this client." };
    }
    if (!params.codeChallenge || params.codeChallengeMethod !== "S256") {
      this.log.warn(
        `OAuth authorize rejected: PKCE S256 required for client_id=${params.clientId}`,
      );
      return { ok: false, error: "PKCE with code_challenge_method=S256 is required." };
    }
    client.lastUsedAt = Date.now();
    const redirectHost = new URL(params.redirectUri).host;
    return { ok: true, client, redirectHost };
  }

  private handleAuthorizeGet(res: ServerResponse, url: URL): void {
    const responseType = url.searchParams.get("response_type") ?? "";
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
    const scope = url.searchParams.get("scope") ?? "mcp:tools";

    if (responseType !== "code") {
      sendHtml(res, 400, renderErrorPage("Unsupported response_type. Expected 'code'."));
      return;
    }

    const validation = this.validateAuthorizeParams({
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
    });
    if (!validation.ok) {
      sendHtml(res, 400, renderErrorPage(validation.error));
      return;
    }

    const clientName = validation.client.clientName ?? (clientId || "MCP Client");
    sendHtml(
      res,
      200,
      renderAuthorizePage({
        clientName,
        clientId,
        redirectUri,
        redirectHost: validation.redirectHost,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        requireAuth: this.requireAuth,
      }),
    );
  }

  private async handleAuthorizePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let params: URLSearchParams;
    try {
      const raw = await readBodyString(req, MAX_FORM_BYTES);
      params = new URLSearchParams(raw);
    } catch {
      sendHtml(res, 400, renderErrorPage("Invalid form submission."));
      return;
    }

    const action = params.get("action") ?? "authorize";
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const state = params.get("state") ?? "";
    const codeChallenge = params.get("code_challenge") ?? "";
    const codeChallengeMethod = params.get("code_challenge_method") ?? "";
    const scope = params.get("scope") ?? "mcp:tools";
    const token = (params.get("token") ?? "").trim();

    const validation = this.validateAuthorizeParams({
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
    });
    if (!validation.ok) {
      sendHtml(res, 400, renderErrorPage(validation.error));
      return;
    }

    const clientName = validation.client.clientName ?? (clientId || "MCP Client");

    if (action === "deny") {
      const target = new URL(redirectUri);
      target.searchParams.set("error", "access_denied");
      if (state) {
        target.searchParams.set("state", state);
      }
      redirect(res, target.toString());
      return;
    }

    let issuedFromTokenId = "primary";
    if (this.requireAuth) {
      const identity = await this.auth.resolveTokenIdentity(token);
      if (!identity.valid) {
        sendHtml(
          res,
          403,
          renderAuthorizePage({
            clientName,
            clientId,
            redirectUri,
            redirectHost: validation.redirectHost,
            state,
            codeChallenge,
            codeChallengeMethod,
            scope,
            requireAuth: this.requireAuth,
            error: "Invalid WorkspaceMCP authentication token. Copy it from VS Code and try again.",
          }),
        );
        return;
      }
      issuedFromTokenId = identity.isPrimary ? "primary" : (identity.tokenId ?? "named");
    }

    if (this.confirmConsent) {
      const confirmed = await this.confirmConsent({
        clientName,
        redirectHost: validation.redirectHost,
      });
      if (!confirmed) {
        const target = new URL(redirectUri);
        target.searchParams.set("error", "access_denied");
        if (state) {
          target.searchParams.set("state", state);
        }
        redirect(res, target.toString());
        return;
      }
    }

    this.pruneExpired();
    const code = `lb_code_${randomBytes(24).toString("hex")}`;
    this.authCodes.set(code, {
      clientId,
      clientName,
      redirectUri,
      redirectHost: validation.redirectHost,
      codeChallenge,
      codeChallengeMethod,
      scope,
      issuedFromTokenId,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });

    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state) {
      target.searchParams.set("state", state);
    }
    this.log.info(`OAuth authorization code issued for ${clientName}`);
    redirect(res, target.toString());
  }

  private async handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let params: URLSearchParams;
    try {
      const raw = await readBodyString(req, MAX_FORM_BYTES);
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        const json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        params = new URLSearchParams();
        for (const [k, v] of Object.entries(json)) {
          if (typeof v === "string") {
            params.set(k, v);
          }
        }
      } else {
        params = new URLSearchParams(raw);
      }
    } catch {
      sendJson(res, 400, {
        error: "invalid_request",
        error_description: "Malformed token request",
      });
      return;
    }

    const grantType = params.get("grant_type");

    if (grantType === "authorization_code") {
      const code = params.get("code") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const codeVerifier = params.get("code_verifier") ?? "";
      const clientId = extractClientId(req, params);

      const entry = this.authCodes.get(code);
      this.authCodes.delete(code);

      if (!entry || entry.expiresAt < Date.now()) {
        this.log.error(`OAuth token error: invalid or expired code (known=${Boolean(entry)})`);
        sendJson(res, 400, {
          error: "invalid_grant",
          error_description: "Invalid or expired authorization code",
        });
        return;
      }
      if (entry.redirectUri !== redirectUri) {
        this.log.error(
          `OAuth token error: redirect_uri mismatch (expected=${entry.redirectUri}, got=${redirectUri})`,
        );
        sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
        return;
      }
      if (!clientId || entry.clientId !== clientId || !this.clientSecretOk(req, params, clientId)) {
        this.log.error(
          `OAuth token error: client_id mismatch (expected=${entry.clientId}, got=${clientId})`,
        );
        sendJson(res, 400, { error: "invalid_grant", error_description: "client_id mismatch" });
        return;
      }
      if (!verifyPkce(codeVerifier, entry.codeChallenge, entry.codeChallengeMethod)) {
        this.log.error("OAuth token error: PKCE verification failed");
        sendJson(res, 400, {
          error: "invalid_grant",
          error_description: "PKCE verification failed",
        });
        return;
      }

      let accessToken = "workspacemcp-no-auth";
      let grantTokenId = "no-auth";
      if (this.requireAuth) {
        const grant = await this.auth.createOAuthGrantToken({
          clientName: entry.clientName,
          redirectHost: entry.redirectHost,
          issuedFromTokenId: entry.issuedFromTokenId,
        });
        accessToken = grant.token;
        grantTokenId = grant.id;
        await this.onAuthChanged?.();
      }
      const refreshToken = `lb_refresh_${randomBytes(24).toString("hex")}`;
      this.refreshTokens.set(refreshToken, {
        clientId: entry.clientId,
        clientName: entry.clientName,
        redirectHost: entry.redirectHost,
        grantTokenId,
        issuedFromTokenId: entry.issuedFromTokenId,
        scope: entry.scope,
        expiresAt: Date.now() + REFRESH_TOKEN_TTL_MS,
      });
      await this.persistRefreshTokens();

      this.log.info(`OAuth access token issued for ${entry.clientName}`);
      sendJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        refresh_token: refreshToken,
        scope: entry.scope,
      });
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = params.get("refresh_token") ?? "";
      const refreshClientId = extractClientId(req, params);
      const entry = this.refreshTokens.get(refreshToken);
      this.refreshTokens.delete(refreshToken);
      if (
        !entry ||
        entry.expiresAt < Date.now() ||
        (refreshClientId &&
          (entry.clientId !== refreshClientId ||
            !this.clientSecretOk(req, params, refreshClientId)))
      ) {
        await this.persistRefreshTokens();
        sendJson(res, 400, {
          error: "invalid_grant",
          error_description: "Invalid or expired refresh token",
        });
        return;
      }

      let accessToken = "workspacemcp-no-auth";
      let nextGrantTokenId = "no-auth";
      if (this.requireAuth) {
        const active = await this.auth.hasActiveGrant(entry.grantTokenId);
        if (!active) {
          await this.persistRefreshTokens();
          sendJson(res, 400, {
            error: "invalid_grant",
            error_description: "OAuth grant has been revoked",
          });
          return;
        }
        await this.auth.revokeNamedToken(entry.grantTokenId);
        const nextGrant = await this.auth.createOAuthGrantToken({
          clientName: entry.clientName,
          redirectHost: entry.redirectHost,
          issuedFromTokenId: entry.issuedFromTokenId,
        });
        accessToken = nextGrant.token;
        nextGrantTokenId = nextGrant.id;
        await this.onAuthChanged?.();
      }

      const nextRefreshToken = `lb_refresh_${randomBytes(24).toString("hex")}`;
      this.refreshTokens.set(nextRefreshToken, {
        ...entry,
        grantTokenId: nextGrantTokenId,
        expiresAt: Date.now() + REFRESH_TOKEN_TTL_MS,
      });
      await this.persistRefreshTokens();

      sendJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        refresh_token: nextRefreshToken,
        scope: entry.scope,
      });
      return;
    }

    sendJson(res, 400, {
      error: "unsupported_grant_type",
      error_description: "Unsupported grant_type",
    });
  }

  /** If the client was issued a secret and presents one, it must match (absent secret relies on PKCE). */
  private clientSecretOk(req: IncomingMessage, params: URLSearchParams, clientId: string): boolean {
    const expected = this.clients.get(clientId)?.clientSecret;
    const given = extractClientSecret(req, params);
    if (!expected || !given) {
      return true;
    }
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.authCodes.entries()) {
      if (v.expiresAt < now) {
        this.authCodes.delete(k);
      }
    }
    for (const [k, v] of this.refreshTokens.entries()) {
      if (v.expiresAt < now) {
        this.refreshTokens.delete(k);
      }
    }
  }
}

function verifyPkce(verifier: string, challenge: string, method = "S256"): boolean {
  if (!verifier || method !== "S256") {
    return false;
  }
  const digest = createHash("sha256").update(verifier).digest("base64url");
  return digest === challenge;
}

function extractClientSecret(req: IncomingMessage, params: URLSearchParams): string {
  const fromBody = params.get("client_secret");
  if (fromBody) {
    return fromBody;
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Basic ")) {
    const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    return colon >= 0 ? decodeURIComponent(decoded.slice(colon + 1)) : "";
  }
  return "";
}

function extractClientId(req: IncomingMessage, params: URLSearchParams): string {
  const fromBody = params.get("client_id");
  if (fromBody) {
    return fromBody;
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      return colon >= 0 ? decoded.slice(0, colon) : decoded;
    } catch {
      return "";
    }
  }
  return "";
}

function isValidRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") {
      return true;
    }
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

function readBodyString(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function sendMethodNotAllowed(res: ServerResponse): void {
  res.writeHead(405, { "Content-Type": "text/plain" });
  res.end("Method Not Allowed");
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderErrorPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>WorkspaceMCP OAuth Error</title></head>
<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0">
  <div style="max-width:440px;padding:24px;background:#1c1c1e;border:1px solid #333;border-radius:12px">
    <h2 style="margin-top:0">WorkspaceMCP Authorization Error</h2>
    <p style="color:#f87171">${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

function renderAuthorizePage(opts: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  redirectHost: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  requireAuth: boolean;
  error?: string;
}): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Authorize WorkspaceMCP</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1115; color: #e5e7eb; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { width: 100%; max-width: 440px; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-sizing: border-box; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #9ca3af; line-height: 1.5; margin: 0 0 16px; }
    .error { background: #3b1d24; border: 1px solid #7f1d1d; color: #fca5a5; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 16px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    .token-row { position: relative; margin-bottom: 16px; }
    input[type="password"], input[type="text"] { width: 100%; box-sizing: border-box; padding: 10px 64px 10px 12px; border-radius: 8px; border: 1px solid #374151; background: #0f1115; color: #f9fafb; font-size: 14px; }
    .toggle { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); flex: none; padding: 4px 10px; font-size: 12px; background: #262b36; color: #d1d5db; border-radius: 6px; }
    .actions { display: flex; gap: 10px; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; }
    .primary { background: #3b82f6; color: #fff; }
    .secondary { background: #262b36; color: #d1d5db; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize WorkspaceMCP</h1>
    <p><strong>${escapeHtml(opts.clientName)}</strong> wants to connect to your WorkspaceMCP VS Code workspace.</p>
    <p style="font-size:16px;font-weight:600;color:#f9fafb;background:#111827;padding:10px 12px;border-radius:8px;border:1px solid #374151;">You will be sent back to ${escapeHtml(opts.redirectHost)}.</p>
    ${opts.error ? `<div class="error">${escapeHtml(opts.error)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(opts.codeChallengeMethod)}">
      <input type="hidden" name="scope" value="${escapeHtml(opts.scope)}">
      ${
        opts.requireAuth
          ? `<label for="token">WorkspaceMCP MCP Authentication Token</label>
             <div class="token-row">
               <input id="token" name="token" type="password" placeholder="local_..." autocomplete="off" spellcheck="false" required autofocus>
               <button type="button" class="toggle" id="toggle-token" aria-controls="token" aria-pressed="false">Show</button>
             </div>
             <script>
               (function () {
                 var input = document.getElementById("token");
                 var btn = document.getElementById("toggle-token");
                 btn.addEventListener("click", function () {
                   var show = input.type === "password";
                   input.type = show ? "text" : "password";
                   btn.textContent = show ? "Hide" : "Show";
                   btn.setAttribute("aria-pressed", show ? "true" : "false");
                   input.focus();
                 });
               })();
             </script>`
          : ""
      }
      <div class="actions">
        <button type="submit" name="action" value="deny" class="secondary" formnovalidate>Deny</button>
        <button type="submit" name="action" value="authorize" class="primary">Authorize</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}
