import * as crypto from "node:crypto";
import type * as vscode from "vscode";
import { registerLiteralSecret } from "../execution/outputRedaction.js";

const SECRET_KEY = "workspacemcp.mcp.authToken";
const NAMED_TOKENS_KEY = "workspacemcp.mcp.namedTokens.v1";
const PROJECT_TOKEN_PREFIX = "workspacemcp.mcp.projectToken.";
const LEGACY_SECRET_KEY = "repobridge.mcp.authToken";

export type TokenScope = "read" | "edit" | "full";
export type TokenKind = "url" | "header";

export interface NamedAuthTokenRecord {
  id: string;
  name: string;
  token: string;
  kind?: TokenKind;
  scope?: TokenScope;
  profile?: "lite" | "core" | "full";
  expiresAt?: string;
  isOAuthGrant?: boolean;
  redirectHost?: string;
  issuedFromTokenId?: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface NamedAuthTokenSummary {
  id: string;
  name: string;
  kind: TokenKind;
  scope: TokenScope;
  profile?: "lite" | "core" | "full";
  expiresAt?: string;
  isOAuthGrant?: boolean;
  redirectHost?: string;
  createdAt: string;
  lastUsedAt?: string;
  preview: string;
}

export interface TokenValidationResult {
  valid: boolean;
  tokenName?: string;
  tokenId?: string;
  scope?: TokenScope;
  profile?: "lite" | "core" | "full";
  isPrimary?: boolean;
}

export class AuthenticationManager {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  getSecretStorage(): vscode.SecretStorage {
    return this.secrets;
  }

  async hasToken(): Promise<boolean> {
    const token = await this.secrets.get(SECRET_KEY);
    return Boolean(token?.trim());
  }

  async getToken(): Promise<string | undefined> {
    const token = await this.secrets.get(SECRET_KEY);
    const trimmed = token?.trim() || undefined;
    if (trimmed) {
      registerLiteralSecret(trimmed);
    }
    return trimmed;
  }

  async ensureToken(): Promise<string> {
    const existing = await this.getToken();
    if (existing) {
      return existing;
    }
    const legacy = (await this.secrets.get(LEGACY_SECRET_KEY))?.trim();
    if (legacy) {
      await this.secrets.store(SECRET_KEY, legacy);
      await this.secrets.delete(LEGACY_SECRET_KEY);
      return legacy;
    }
    return this.generateToken();
  }

  async generateToken(): Promise<string> {
    const token = `local_${crypto.randomBytes(32).toString("base64url")}`;
    await this.secrets.store(SECRET_KEY, token);
    registerLiteralSecret(token);
    return token;
  }

  async rotateToken(): Promise<string> {
    await this.secrets.delete(SECRET_KEY);
    // Revoke OAuth grants issued from the primary token
    const records = await this.loadNamedTokens();
    const filtered = records.filter((r) => !(r.isOAuthGrant && r.issuedFromTokenId === "primary"));
    if (filtered.length !== records.length) {
      await this.saveNamedTokens(filtered);
    }
    return this.generateToken();
  }

  private async loadNamedTokens(): Promise<NamedAuthTokenRecord[]> {
    const raw = await this.secrets.get(NAMED_TOKENS_KEY);
    if (!raw?.trim()) {
      return [];
    }
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter(
            (x): x is NamedAuthTokenRecord =>
              Boolean(x) &&
              typeof x === "object" &&
              typeof x.id === "string" &&
              typeof x.name === "string" &&
              typeof x.token === "string",
          )
        : [];
    } catch {
      return [];
    }
  }

  private async saveNamedTokens(records: NamedAuthTokenRecord[]): Promise<void> {
    await this.secrets.store(NAMED_TOKENS_KEY, JSON.stringify(records));
  }

  async createNamedToken(
    name: string,
    options?: { kind?: TokenKind; scope?: TokenScope; expiresAt?: string },
  ): Promise<NamedAuthTokenRecord> {
    const cleanName = name.trim() || "MCP Client";
    const token = `local_${crypto.randomBytes(32).toString("base64url")}`;
    registerLiteralSecret(token);
    const record: NamedAuthTokenRecord = {
      id: crypto.randomUUID(),
      name: cleanName,
      token,
      kind: options?.kind ?? "header",
      scope: options?.scope ?? "full",
      expiresAt: options?.expiresAt,
      createdAt: new Date().toISOString(),
    };
    const existing = await this.loadNamedTokens();
    existing.push(record);
    await this.saveNamedTokens(existing);
    return record;
  }

  async getOrCreateUrlToken(
    name: string,
    scope: TokenScope = "full",
  ): Promise<NamedAuthTokenRecord> {
    const cleanName = name.trim() || "URL Connector";
    const existing = await this.loadNamedTokens();
    const now = Date.now();
    const reusable = existing.find(
      (r) =>
        r.kind === "url" &&
        !r.isOAuthGrant &&
        r.name === cleanName &&
        (!r.expiresAt || Date.parse(r.expiresAt) > now),
    );
    if (reusable) {
      registerLiteralSecret(reusable.token);
      return reusable;
    }
    return this.createNamedToken(cleanName, { kind: "url", scope });
  }

  /** Secret value of one named token (for "copy token" in the token manager). */
  async getNamedTokenValue(id: string): Promise<string | undefined> {
    return (await this.loadNamedTokens()).find((r) => r.id === id)?.token;
  }

  /** Edits metadata only; the secret is unchanged. `expiresAt: null` removes the expiry. */
  async updateNamedToken(
    id: string,
    patch: {
      name?: string;
      scope?: TokenScope;
      profile?: "lite" | "core" | "full" | null;
      expiresAt?: string | null;
    },
  ): Promise<boolean> {
    const records = await this.loadNamedTokens();
    const rec = records.find((r) => r.id === id);
    if (!rec) {
      return false;
    }
    if (patch.name?.trim()) {
      rec.name = patch.name.trim();
    }
    if (patch.scope) {
      rec.scope = patch.scope;
    }
    if (patch.profile !== undefined) {
      if (patch.profile === null) {
        delete rec.profile;
      } else {
        rec.profile = patch.profile;
      }
    }
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt === null) {
        delete rec.expiresAt;
      } else {
        rec.expiresAt = patch.expiresAt;
      }
    }
    await this.saveNamedTokens(records);
    return true;
  }

  async createOAuthGrantToken(opts: {
    clientName: string;
    redirectHost: string;
    issuedFromTokenId: string;
    scope?: TokenScope;
  }): Promise<NamedAuthTokenRecord> {
    const token = `local_oauth_${crypto.randomBytes(32).toString("base64url")}`;
    registerLiteralSecret(token);
    const record: NamedAuthTokenRecord = {
      id: crypto.randomUUID(),
      name: opts.clientName.trim() || "OAuth Client",
      token,
      kind: "header",
      scope: opts.scope ?? "full",
      isOAuthGrant: true,
      redirectHost: opts.redirectHost,
      issuedFromTokenId: opts.issuedFromTokenId,
      createdAt: new Date().toISOString(),
    };
    const existing = await this.loadNamedTokens();
    existing.push(record);
    await this.saveNamedTokens(existing);
    return record;
  }

  async hasActiveGrant(id: string): Promise<boolean> {
    const records = await this.loadNamedTokens();
    return records.some((r) => r.id === id);
  }

  async listNamedTokens(): Promise<NamedAuthTokenSummary[]> {
    const records = await this.loadNamedTokens();
    return records.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind ?? "header",
      scope: r.scope ?? "full",
      profile: r.profile,
      expiresAt: r.expiresAt,
      isOAuthGrant: r.isOAuthGrant,
      redirectHost: r.redirectHost,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
      preview: r.token.length > 10 ? `${r.token.slice(0, 8)}…${r.token.slice(-4)}` : "••••",
    }));
  }

  async revokeNamedToken(idOrName: string): Promise<boolean> {
    const records = await this.loadNamedTokens();
    const revokedIds = new Set(
      records.filter((r) => r.id === idOrName || r.name === idOrName).map((r) => r.id),
    );
    if (revokedIds.size === 0) {
      return false;
    }
    const filtered = records.filter(
      (r) =>
        !revokedIds.has(r.id) &&
        !(r.isOAuthGrant && r.issuedFromTokenId && revokedIds.has(r.issuedFromTokenId)),
    );
    await this.saveNamedTokens(filtered);
    return true;
  }

  async resolveTokenIdentity(provided: string | undefined): Promise<TokenValidationResult> {
    const candidate = provided?.trim();
    if (!candidate) {
      return { valid: false };
    }
    const expected = await this.getToken();
    if (expected && timingSafeEqual(candidate, expected)) {
      return { valid: true, isPrimary: true, scope: "full" };
    }
    const named = await this.loadNamedTokens();
    const matched = named.find((r) => timingSafeEqual(candidate, r.token));
    if (!matched) {
      return { valid: false };
    }
    registerLiteralSecret(matched.token);
    if (matched.expiresAt && Date.parse(matched.expiresAt) <= Date.now()) {
      return { valid: false };
    }
    const now = Date.now();
    const lastUsed = matched.lastUsedAt ? Date.parse(matched.lastUsedAt) : 0;
    if (now - lastUsed > 60_000) {
      matched.lastUsedAt = new Date(now).toISOString();
      void this.saveNamedTokens(named).catch(() => undefined);
    }
    return {
      valid: true,
      tokenName: matched.name,
      tokenId: matched.id,
      scope: matched.scope ?? "full",
      ...(matched.profile ? { profile: matched.profile } : {}),
      isPrimary: false,
    };
  }

  async validateToken(provided: string | undefined): Promise<boolean> {
    const result = await this.resolveTokenIdentity(provided);
    return result.valid;
  }

  async getProjectToken(slug: string): Promise<string | undefined> {
    const token = await this.secrets.get(`${PROJECT_TOKEN_PREFIX}${slug}`);
    return token?.trim() || undefined;
  }

  async ensureProjectToken(slug: string): Promise<string> {
    const existing = await this.getProjectToken(slug);
    if (existing) {
      return existing;
    }
    const token = `local_${crypto.randomBytes(32).toString("base64url")}`;
    await this.secrets.store(`${PROJECT_TOKEN_PREFIX}${slug}`, token);
    return token;
  }

  async rotateProjectToken(slug: string): Promise<string> {
    const token = `local_${crypto.randomBytes(32).toString("base64url")}`;
    await this.secrets.store(`${PROJECT_TOKEN_PREFIX}${slug}`, token);
    return token;
  }

  async listNamedTokenValues(): Promise<string[]> {
    const named = await this.loadNamedTokens();
    return named.map((t) => t.token);
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

/** For MCP clients (e.g. Claude) that only accept a server URL, not custom headers. */
export function extractAuthTokenFromQueryWithParam(
  url: URL,
  options?: { allowLegacyQueryNames?: boolean },
): { token: string; paramName: string } | undefined {
  const keys =
    options?.allowLegacyQueryNames === false
      ? ["access_token"]
      : ["access_token", "token", "api_key"];
  for (const key of keys) {
    const value = url.searchParams.get(key);
    if (value?.trim()) {
      return { token: value.trim(), paramName: key };
    }
  }
  return undefined;
}

export function extractAuthTokenFromQuery(
  url: URL,
  options?: { allowLegacyQueryNames?: boolean },
): string | undefined {
  return extractAuthTokenFromQueryWithParam(url, options)?.token;
}

export function extractAuthToken(
  headers: Record<string, string | string[] | undefined>,
  url: URL,
  options?: { allowLegacyQueryNames?: boolean },
): string | undefined {
  return extractAuthTokenFromHeaders(headers) ?? extractAuthTokenFromQuery(url, options);
}

export function appendTokenToMcpUrl(baseUrl: string, token: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set("access_token", token);
  return url.toString();
}

export function extractAuthTokenFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const auth = headers.authorization;
  const authStr = Array.isArray(auth) ? auth[0] : auth;
  if (authStr?.startsWith("Bearer ")) {
    return authStr.slice("Bearer ".length).trim();
  }

  const custom =
    headers["x-workspacemcp-token"] ??
    headers["x-repobridge-token"] ??
    headers["x-repo-bridge-token"];
  const customStr = Array.isArray(custom) ? custom[0] : custom;
  return customStr?.trim() || undefined;
}
