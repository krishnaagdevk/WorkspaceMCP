import {
  makeSlug,
  normalizeAbsolutePath,
  sanitizeIdentitySegment,
} from "./projectIdentity.js";

export function sanitizeSlugSegment(raw: string): string {
  return sanitizeIdentitySegment(raw);
}

export function normalizeWorkspacePathForHash(
  fsPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  return normalizeAbsolutePath(fsPath, platform);
}

/**
 * Build a deterministic, collision-proof project slug: `<folder-name>-<4-char-hash>`.
 * If `override` is provided and non-empty, uses the sanitized override instead.
 */
export function buildProjectSlug(
  workspacePath: string,
  _folderName?: string,
  override?: string,
  platform: NodeJS.Platform = process.platform
): string {
  return makeSlug(workspacePath, override, platform);
}
