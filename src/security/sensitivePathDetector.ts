import * as path from "node:path";

const SENSITIVE_BASENAMES = new Set([
  "credentials.json",
  "secrets.json",
  "service-account.json",
  ".npmrc",
  ".netrc",
  ".pgpass",
  ".git-credentials",
  "kubeconfig",
  ".envrc",
  ".pypirc",
  ".yarnrc.yml",
  ".mcp.json",
  "local.settings.json",
]);

const NON_SENSITIVE_ENV_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const SENSITIVE_EXTENSIONS = [
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".keystore",
  ".jks",
  ".tfstate",
  ".tfvars",
];

const SENSITIVE_PATH_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: ".git/config", regex: /(?:^|\/)\.git\/config$/i },
  { label: ".docker/config.json", regex: /(?:^|\/)\.docker\/config\.json$/i },
  { label: ".aws/credentials", regex: /(?:^|\/)\.aws\/credentials$/i },
  { label: ".kube/config", regex: /(?:^|\/)\.kube\/config$/i },
  { label: "config/secrets", regex: /(?:^|\/)config\/secrets(?:\/|$)/i },
  { label: "secrets", regex: /(?:^|\/)secrets(?:\/|$)/i },
  { label: "credentials", regex: /(?:^|\/)credentials(?:\/|$)/i },
  { label: ".ssh", regex: /(?:^|\/)\.ssh(?:\/|$)/i },
  { label: "**/.cursor/**/mcp.json", regex: /(?:^|\/)\.cursor\/(?:.*\/)?mcp\.json$/i },
  { label: "**/.vscode/**/mcp.json", regex: /(?:^|\/)\.vscode\/(?:.*\/)?mcp\.json$/i },
  { label: "**/.kimi/**/mcp.json", regex: /(?:^|\/)\.kimi\/(?:.*\/)?mcp\.json$/i },
  { label: "**/.gemini/settings.json", regex: /(?:^|\/)\.gemini\/settings\.json$/i },
];

export function normalizeRelativePath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

/**
 * Normalizes a path for case-insensitive sensitive matching:
 * - normalizes slashes and strips leading `./`
 * - strips Windows `::$DATA` alternate data stream suffixes
 * - strips trailing dots and spaces on each path segment (Windows/NTFS quirk)
 * - lower-cases the result
 */
export function normalizeForSensitiveMatch(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath);
  const segments = normalized.split("/").map((seg) => {
    const withoutStream = seg.replace(/::\$DATA$/i, "");
    return withoutStream.replace(/[. ]+$/, "").toLowerCase();
  });
  return segments.join("/");
}

function globToRegExp(globPattern: string): RegExp {
  const normalized = normalizeForSensitiveMatch(globPattern);
  const hasSlash = normalized.includes("/");
  const pattern = hasSlash ? normalized : `**/${normalized}`;

  let regexStr = "^";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.slice(i, i + 3) === "**/") {
      regexStr += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (pattern.slice(i, i + 2) === "**") {
      regexStr += ".*";
      i += 2;
      continue;
    }
    const ch = pattern[i];
    if (ch === "*") {
      regexStr += "[^/]*";
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    i++;
  }
  regexStr += "$";
  return new RegExp(regexStr, "i");
}

export function matchesSensitiveGlob(globPattern: string, relativePath: string): boolean {
  const trimmed = globPattern.trim();
  if (!trimmed) {
    return false;
  }
  const target = normalizeForSensitiveMatch(relativePath);
  if (!target) {
    return false;
  }
  return globToRegExp(trimmed).test(target);
}

function matchBuiltInSensitiveRule(relativePath: string): string | undefined {
  const normalized = normalizeForSensitiveMatch(relativePath);
  if (!normalized) {
    return undefined;
  }
  const base = path.posix.basename(normalized);

  if (NON_SENSITIVE_ENV_BASENAMES.has(base)) {
    return undefined;
  }

  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) {
    return "*.env";
  }

  if (SENSITIVE_BASENAMES.has(base)) {
    return base;
  }

  if (base.startsWith("id_") && !base.endsWith(".pub")) {
    return "id_*";
  }

  if (/^appsettings\.[^/]+\.json$/i.test(base)) {
    return "appsettings.*.json";
  }

  if (/^serviceaccount[^/]*\.json$/i.test(base)) {
    return "serviceAccount*.json";
  }

  const ext = path.posix.extname(base).toLowerCase();
  if (SENSITIVE_EXTENSIONS.includes(ext)) {
    return `*${ext}`;
  }

  for (const { label, regex } of SENSITIVE_PATH_PATTERNS) {
    if (regex.test(normalized)) {
      return label;
    }
  }

  return undefined;
}

export interface SensitiveEvaluationOptions {
  askPatterns?: string[];
  denyPatterns?: string[];
  realRelativePath?: string;
}

export interface SensitiveEvaluationResult {
  sensitive: boolean;
  hardDenied: boolean;
  matchedRule?: string;
}

function evaluateSinglePath(
  relativePath: string,
  askPatterns: string[],
  denyPatterns: string[]
): SensitiveEvaluationResult {
  for (const pattern of denyPatterns) {
    if (matchesSensitiveGlob(pattern, relativePath)) {
      return { sensitive: true, hardDenied: true, matchedRule: pattern };
    }
  }

  const builtIn = matchBuiltInSensitiveRule(relativePath);
  if (builtIn) {
    return { sensitive: true, hardDenied: false, matchedRule: builtIn };
  }

  for (const pattern of askPatterns) {
    if (matchesSensitiveGlob(pattern, relativePath)) {
      return { sensitive: true, hardDenied: false, matchedRule: pattern };
    }
  }

  return { sensitive: false, hardDenied: false };
}

export function evaluateSensitivePath(
  relativePath: string,
  options: SensitiveEvaluationOptions = {}
): SensitiveEvaluationResult {
  const askPatterns = options.askPatterns ?? [];
  const denyPatterns = options.denyPatterns ?? [];

  const primary = evaluateSinglePath(relativePath, askPatterns, denyPatterns);
  if (primary.hardDenied) {
    return primary;
  }

  if (options.realRelativePath && options.realRelativePath !== relativePath) {
    const resolved = evaluateSinglePath(options.realRelativePath, askPatterns, denyPatterns);
    if (resolved.hardDenied) {
      return resolved;
    }
    if (!primary.sensitive && resolved.sensitive) {
      return resolved;
    }
  }

  return primary;
}

export function isSensitivePath(relativePath: string, askPatterns: string[] = []): boolean {
  return evaluateSensitivePath(relativePath, { askPatterns }).sensitive;
}

export function isHardDeniedPath(
  relativePath: string,
  denyPatterns: string[] = [],
  realRelativePath?: string
): boolean {
  return evaluateSensitivePath(relativePath, { denyPatterns, realRelativePath }).hardDenied;
}

export function isSensitiveDirectoryPath(
  relativePath: string,
  askPatterns: string[] = [],
  denyPatterns: string[] = []
): boolean {
  const normalized = normalizeRelativePath(relativePath);
  const direct = evaluateSensitivePath(normalized, { askPatterns, denyPatterns });
  if (direct.sensitive) {
    return true;
  }
  const segments = normalized.split("/").filter(Boolean);
  for (let i = 1; i <= segments.length; i++) {
    const sub = segments.slice(0, i).join("/");
    if (evaluateSensitivePath(sub, { askPatterns, denyPatterns }).sensitive) {
      return true;
    }
  }
  return false;
}

export function requiresReadPermission(relativePath: string, askPatterns: string[] = []): boolean {
  if (isSensitivePath(relativePath, askPatterns)) {
    return true;
  }
  const base = path.posix.basename(normalizeForSensitiveMatch(relativePath));
  if (/\.(sqlite|sqlite3|db)$/i.test(base)) {
    return true;
  }
  if (base === "database.json" || base === "databases.json" || base === "db.json") {
    return true;
  }
  return false;
}
