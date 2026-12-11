import { isSensitivePath, normalizeRelativePath } from "./sensitivePathDetector.js";

export type SessionPathScope = "write" | "create";

const SHELL_CHAINING_PATTERN = /(?:&&|\|\||[;|&`<>]|\$\(|\r?\n)/;
const DEFAULT_GRANT_TTL_MS = 30 * 60 * 1000; // 30 minutes

const DISALLOWED_PATH_PREFIXES = new Set([
  ".git/",
  ".github/",
  ".vscode/",
  ".husky/",
  ".circleci/",
  "scripts/",
]);

const BARE_INTERPRETERS = new Set([
  "python",
  "python3",
  "node",
  "sh",
  "bash",
  "zsh",
  "dash",
  "pwsh",
  "powershell",
  "cmd",
  "cmd.exe",
  "ruby",
  "perl",
  "php",
]);

const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "npx"]);
const TWO_TOKEN_PREFIXES = new Set(["git", "cargo", "go"]);

function normalizeClientKey(clientId?: string): string {
  return clientId?.trim() || "_default";
}

function isDisallowedPathPrefix(prefix: string): boolean {
  const lower = prefix.toLowerCase();
  if (lower.startsWith(".")) {
    return true;
  }
  return DISALLOWED_PATH_PREFIXES.has(lower);
}

/**
 * Derives a top-level folder prefix (e.g. `"src/"`) for session-scoped write/create grants.
 * Excludes root files, sensitive paths, dot-directories (`.github/`, `.vscode/`, etc.), and `scripts/`.
 */
export function derivePathGrantPrefix(relativePath: string): string | undefined {
  const normalized = normalizeRelativePath(relativePath);
  if (!normalized || normalized === "." || isSensitivePath(normalized)) {
    return undefined;
  }
  const slash = normalized.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const prefix = normalized.slice(0, slash + 1);
  if (isDisallowedPathPrefix(prefix)) {
    return undefined;
  }
  return prefix;
}

/**
 * Derives a safe command prefix (e.g. `"npm test"`, `"npm run lint"`, `"pytest"`)
 * for session-scoped command grants. Refuses chained commands, redirections,
 * bare interpreters (`python`, `node`, `bash`), and `npm run` without a script name.
 */
export function deriveCommandGrantPrefix(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || SHELL_CHAINING_PATTERN.test(trimmed)) {
    return undefined;
  }
  const tokens = trimmed.split(/\s+/);
  if (tokens.length === 0) {
    return undefined;
  }
  const first = tokens[0];
  const firstBase = first.toLowerCase().split(/[\\/]/).pop() ?? first.toLowerCase();
  if (BARE_INTERPRETERS.has(firstBase)) {
    return undefined;
  }
  if (PACKAGE_RUNNERS.has(firstBase)) {
    if (tokens.length >= 2 && tokens[1] === "run") {
      if (tokens.length >= 3 && !tokens[2].startsWith("-")) {
        return `${first} ${tokens[1]} ${tokens[2]}`;
      }
      return undefined;
    }
    if (tokens.length >= 2 && !tokens[1].startsWith("-")) {
      return `${first} ${tokens[1]}`;
    }
    return undefined;
  }
  if (TWO_TOKEN_PREFIXES.has(firstBase)) {
    if (tokens.length >= 2 && !tokens[1].startsWith("-")) {
      return `${first} ${tokens[1]}`;
    }
    return undefined;
  }
  return first;
}

export function matchesCommandPrefix(command: string, prefix: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_CHAINING_PATTERN.test(trimmed)) {
    return false;
  }
  return trimmed === prefix || trimmed.startsWith(`${prefix} `);
}

interface ExpiringGrant {
  expiresAt: number;
}

interface ClientGrants {
  pathPrefixes: Map<SessionPathScope, Map<string, ExpiringGrant>>;
  commandPrefixes: Map<string, ExpiringGrant>;
}

export class SessionApprovalStore {
  private readonly byClient = new Map<string, ClientGrants>();
  private readonly ttlMs: number;

  constructor(ttlMs = DEFAULT_GRANT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  private getClientGrants(clientId?: string): ClientGrants {
    const key = normalizeClientKey(clientId);
    let entry = this.byClient.get(key);
    if (!entry) {
      entry = {
        pathPrefixes: new Map(),
        commandPrefixes: new Map(),
      };
      this.byClient.set(key, entry);
    }
    return entry;
  }

  grantPathPrefix(scope: SessionPathScope, prefix: string, clientId?: string): void {
    const clean = normalizeRelativePath(prefix);
    if (!clean || clean === ".") {
      return;
    }
    const normalizedPrefix = clean.endsWith("/") ? clean : `${clean}/`;
    if (isDisallowedPathPrefix(normalizedPrefix)) {
      return;
    }
    const client = this.getClientGrants(clientId);
    let map = client.pathPrefixes.get(scope);
    if (!map) {
      map = new Map();
      client.pathPrefixes.set(scope, map);
    }
    map.set(normalizedPrefix, { expiresAt: Date.now() + this.ttlMs });
  }

  isPathGranted(scope: SessionPathScope, relativePath: string, clientId?: string): boolean {
    const normalized = normalizeRelativePath(relativePath);
    if (!normalized || isSensitivePath(normalized)) {
      return false;
    }
    const client = this.byClient.get(normalizeClientKey(clientId));
    const map = client?.pathPrefixes.get(scope);
    if (!map || map.size === 0) {
      return false;
    }
    const now = Date.now();
    for (const [prefix, meta] of map.entries()) {
      if (meta.expiresAt <= now) {
        map.delete(prefix);
        continue;
      }
      if (normalized.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }

  grantCommandPrefix(prefix: string, clientId?: string): void {
    const trimmed = prefix.trim();
    if (!trimmed || SHELL_CHAINING_PATTERN.test(trimmed)) {
      return;
    }
    const client = this.getClientGrants(clientId);
    client.commandPrefixes.set(trimmed, { expiresAt: Date.now() + this.ttlMs });
  }

  isCommandGranted(command: string, clientId?: string): boolean {
    const client = this.byClient.get(normalizeClientKey(clientId));
    if (!client || client.commandPrefixes.size === 0) {
      return false;
    }
    const now = Date.now();
    for (const [prefix, meta] of client.commandPrefixes.entries()) {
      if (meta.expiresAt <= now) {
        client.commandPrefixes.delete(prefix);
        continue;
      }
      if (matchesCommandPrefix(command, prefix)) {
        return true;
      }
    }
    return false;
  }

  get count(): number {
    const now = Date.now();
    let total = 0;
    for (const client of this.byClient.values()) {
      for (const [prefix, meta] of client.commandPrefixes.entries()) {
        if (meta.expiresAt <= now) {
          client.commandPrefixes.delete(prefix);
        } else {
          total++;
        }
      }
      for (const map of client.pathPrefixes.values()) {
        for (const [prefix, meta] of map.entries()) {
          if (meta.expiresAt <= now) {
            map.delete(prefix);
          } else {
            total++;
          }
        }
      }
    }
    return total;
  }

  clear(): void {
    this.byClient.clear();
  }
}
