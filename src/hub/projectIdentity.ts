import * as crypto from "node:crypto";
import * as path from "node:path";

export interface ProjectIdentityLike {
  slug: string;
  name: string;
}

export type ProjectResolveResult<T extends ProjectIdentityLike> =
  | { kind: "ok"; project: T }
  | { kind: "ambiguous"; candidates: T[] }
  | { kind: "none" };

/**
 * Sanitize a raw name or override into a lowercase `[a-z0-9-]` slug segment.
 */
export function sanitizeIdentitySegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 48) || "project";
}

/**
 * Normalize an absolute filesystem path for deterministic hashing across
 * Windows drive casing / separator differences and trailing slashes.
 */
export function normalizeAbsolutePath(
  absolutePath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const resolved = path.resolve(absolutePath).replace(/[\\/]+$/, "");
  const posix = resolved.replace(/\\/g, "/");
  return platform === "win32" ? posix.toLowerCase() : posix;
}

/**
 * Build a deterministic, collision-proof slug: `<folder>-<4-hex-sha256>`.
 * If `override` is non-empty, returns the sanitized override instead.
 */
export function makeSlug(
  absolutePath: string,
  override?: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = override?.trim();
  if (trimmed) {
    return sanitizeIdentitySegment(trimmed);
  }
  const normalized = normalizeAbsolutePath(absolutePath, platform);
  const folderName = path.posix.basename(normalized) || "project";
  const base = sanitizeIdentitySegment(folderName);
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 4);
  return `${base}-${hash}`;
}

/**
 * Resolve a `project` reference against registered projects:
 * 1. Exact slug match
 * 2. Exact name match (case-insensitive)
 * 3. Unique slug prefix match
 */
export function resolveProjectRef<T extends ProjectIdentityLike>(
  ref: string,
  projects: readonly T[]
): ProjectResolveResult<T> {
  const needle = ref.trim();
  if (!needle) {
    return { kind: "none" };
  }
  const lower = needle.toLowerCase();

  // 1. Exact slug
  const exactSlug = projects.find((p) => p.slug.toLowerCase() === lower);
  if (exactSlug) {
    return { kind: "ok", project: exactSlug };
  }

  // 2. Exact name (case-insensitive)
  const exactNames = projects.filter((p) => p.name.toLowerCase() === lower);
  if (exactNames.length === 1) {
    return { kind: "ok", project: exactNames[0]! };
  }
  if (exactNames.length > 1) {
    return { kind: "ambiguous", candidates: exactNames };
  }

  // 3. Unique slug prefix
  const prefixMatches = projects.filter((p) => p.slug.toLowerCase().startsWith(lower));
  if (prefixMatches.length === 1) {
    return { kind: "ok", project: prefixMatches[0]! };
  }
  if (prefixMatches.length > 1) {
    return { kind: "ambiguous", candidates: prefixMatches };
  }

  return { kind: "none" };
}
