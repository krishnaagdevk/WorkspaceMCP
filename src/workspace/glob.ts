import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { WorkspaceFilesystem } from "./filesystem.js";
import { isSensitivePath, normalizeRelativePath } from "./security.js";
import { evaluateSensitivePath } from "../security/sensitivePathDetector.js";
import { getConfiguredSensitiveRules } from "../security/securityEngine.js";

export const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "out",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".pnpm-store",
  ".vscode-test",
  "target",
  "vendor",
  ".venv",
  "__pycache__",
]);

export function isIgnoredTempOrPackageFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith(".vsix") ||
    (lower.startsWith(".workspacemcp-") && lower.endsWith(".tmp")) ||
    (lower.includes(".workspacemcp.") && lower.endsWith(".tmp"))
  );
}

export interface GlobMatch {
  path: string;
  mtimeMs: number;
}

/**
 * Compiles a glob pattern (supports `**`, `*`, `?`, `{a,b}`) into a RegExp.
 */
export function compileGlob(pattern: string): RegExp {
  let normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized.includes("/") && !normalized.startsWith("**")) {
    normalized = `**/${normalized}`;
  }
  let regex = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i++;
    } else if (ch === "{") {
      const close = normalized.indexOf("}", i);
      if (close > i) {
        const parts = normalized
          .slice(i + 1, close)
          .split(",")
          .map((p) => p.replace(/[.+^$|()[\]\\]/g, "\\$&"));
        regex += `(?:${parts.join("|")})`;
        i = close + 1;
      } else {
        regex += "\\{";
        i++;
      }
    } else if (/[.+^$|()[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
      i++;
    } else {
      regex += ch;
      i++;
    }
  }

  regex += "$";
  return new RegExp(regex, "i");
}

export async function globWorkspaceFiles(
  fsApi: WorkspaceFilesystem,
  pattern: string,
  options?: {
    scopePath?: string;
    maxResults?: number;
    allowSensitive?: boolean;
  },
): Promise<{ files: string[]; truncated: boolean }> {
  const maxResults = Math.min(Math.max(options?.maxResults ?? 200, 1), 1000);
  const allowSensitive = options?.allowSensitive ?? false;
  const matcher = compileGlob(pattern.trim() || "**/*");
  const root = fsApi.rootReal;

  let startDir = root;
  if (options?.scopePath) {
    const displayScope = normalizeRelativePath(options.scopePath);
    const abs = await fsApi.resolveRelativePath(displayScope);
    const stat = await fs.stat(abs);
    if (!stat.isDirectory()) {
      throw new Error(`Scope path is not a directory: ${displayScope}`);
    }
    startDir = abs;
  }

  const matches: GlobMatch[] = [];
  const collectCap = Math.max(maxResults * 4, 1000);
  let hitCollectCap = false;
  const queue: string[] = [startDir];

  while (queue.length > 0 && !hitCollectCap) {
    const batch = queue.splice(0, 16);
    await Promise.all(
      batch.map(async (dir) => {
        if (hitCollectCap) {
          return;
        }
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }

        const fileChecks: Array<Promise<void>> = [];
        for (const entry of entries) {
          if (hitCollectCap) {
            break;
          }
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!DEFAULT_IGNORE_DIRS.has(entry.name)) {
              queue.push(full);
            }
            continue;
          }
          if (!entry.isFile() || isIgnoredTempOrPackageFile(entry.name)) {
            continue;
          }
          const rel = path.relative(root, full).replace(/\\/g, "/");
          const rules = getConfiguredSensitiveRules();
          const evalRes = evaluateSensitivePath(rel, rules);
          if (evalRes.hardDenied) {
            continue;
          }
          if (!allowSensitive && (evalRes.sensitive || isSensitivePath(rel))) {
            continue;
          }
          if (!matcher.test(rel)) {
            continue;
          }
          fileChecks.push(
            fs.stat(full).then(
              (st) => {
                if (matches.length >= collectCap) {
                  hitCollectCap = true;
                  return;
                }
                matches.push({ path: rel, mtimeMs: st.mtimeMs });
              },
              () => {},
            ),
          );
        }
        await Promise.all(fileChecks);
      }),
    );
  }

  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const truncated = hitCollectCap || matches.length > maxResults;
  return {
    files: matches.slice(0, maxResults).map((m) => m.path),
    truncated,
  };
}
