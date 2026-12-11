import type { NamedAuthTokenSummary, TokenScope } from "./authenticationManager.js";

export type TokenStatus = "active" | "expired" | "never-used";

export function formatAgo(iso: string | undefined, now = Date.now()): string {
  if (!iso) {
    return "never";
  }
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return "unknown";
  }
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) {
    return "just now";
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return `${m}m ago`;
  }
  const h = Math.floor(m / 60);
  if (h < 24) {
    return `${h}h ago`;
  }
  return `${Math.floor(h / 24)}d ago`;
}

export function tokenStatus(t: NamedAuthTokenSummary, now = Date.now()): TokenStatus {
  if (t.expiresAt && Date.parse(t.expiresAt) <= now) {
    return "expired";
  }
  return t.lastUsedAt ? "active" : "never-used";
}

export const SCOPE_LABEL: Record<TokenScope, string> = {
  read: "read-only",
  edit: "read + edit",
  full: "full access",
};

export function kindLabel(t: NamedAuthTokenSummary): string {
  if (t.isOAuthGrant) {
    return `OAuth sign-in${t.redirectHost ? ` (${t.redirectHost})` : ""}`;
  }
  return t.kind === "url" ? "URL token" : "header token";
}

export interface TokenRow {
  id: string;
  title: string;
  description: string;
  detail: string;
  status: TokenStatus;
  isOAuthGrant: boolean;
  kind: NamedAuthTokenSummary["kind"];
}

export function describeToken(t: NamedAuthTokenSummary, now = Date.now()): TokenRow {
  const status = tokenStatus(t, now);
  const expiry = t.expiresAt
    ? status === "expired"
      ? "expired"
      : `expires ${new Date(t.expiresAt).toLocaleDateString()}`
    : "no expiry";
  return {
    id: t.id,
    title: t.name,
    description: `${kindLabel(t)} · ${SCOPE_LABEL[t.scope]}${t.profile ? ` · ${t.profile} tools` : ""}`,
    detail: `${t.preview} · last used ${formatAgo(t.lastUsedAt, now)} · created ${formatAgo(t.createdAt, now)} · ${expiry}`,
    status,
    isOAuthGrant: Boolean(t.isOAuthGrant),
    kind: t.kind,
  };
}

/** Expired first (clean-up candidates), then never-used, then active by most recent use. */
export function sortTokens(
  list: NamedAuthTokenSummary[],
  now = Date.now(),
): NamedAuthTokenSummary[] {
  const rank: Record<TokenStatus, number> = { expired: 0, "never-used": 1, active: 2 };
  return [...list].sort((a, b) => {
    const r = rank[tokenStatus(a, now)] - rank[tokenStatus(b, now)];
    if (r !== 0) {
      return r;
    }
    return Date.parse(b.lastUsedAt ?? b.createdAt) - Date.parse(a.lastUsedAt ?? a.createdAt);
  });
}

/** Tokens not used for `days` days (or never used and created longer ago than that). */
export function staleTokens(
  list: NamedAuthTokenSummary[],
  days: number,
  now = Date.now(),
): NamedAuthTokenSummary[] {
  const cutoff = now - days * 86_400_000;
  return list.filter((t) => Date.parse(t.lastUsedAt ?? t.createdAt) < cutoff);
}

export const EXPIRY_CHOICES: Array<{ label: string; days: number | undefined }> = [
  { label: "Never expires", days: undefined },
  { label: "1 day", days: 1 },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
];

export function expiryIso(days: number | undefined, now = Date.now()): string | undefined {
  return days === undefined ? undefined : new Date(now + days * 86_400_000).toISOString();
}
