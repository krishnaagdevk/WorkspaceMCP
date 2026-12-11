import { spawn } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { WorkspaceFilesystem } from "./filesystem.js";
import { compileGlob, DEFAULT_IGNORE_DIRS, isIgnoredTempOrPackageFile } from "./glob.js";
import { isSensitivePath, normalizeRelativePath } from "./security.js";
import { evaluateSensitivePath } from "../security/sensitivePathDetector.js";
import { getConfiguredSensitiveRules } from "../security/securityEngine.js";

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".svgz",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".tgz",
  ".7z",
  ".rar",
  ".vsix",
  ".kplugin",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".wasm",
  ".node",
  ".mp3",
  ".mp4",
  ".wav",
  ".mov",
  ".avi",
  ".mkv",
  ".sqlite",
  ".db",
]);

function isBinaryExtension(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function findVsCodeRipgrep(): string | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const vscodeApi = require("vscode") as { env?: { appRoot?: string } };
    const appRoot = vscodeApi.env?.appRoot;
    if (!appRoot) {
      return undefined;
    }
    const bin = process.platform === "win32" ? "rg.exe" : "rg";
    const candidate = path.join(appRoot, "node_modules", "@vscode", "ripgrep", "bin", bin);
    return fsSync.existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export interface SearchMatch {
  file: string;
  line: number;
  text: string;
  context?: string[];
}

export interface SearchOptions {
  allowSensitiveTargets?: boolean;
  maxFileBytes?: number;
  isRegex?: boolean;
  caseSensitive?: boolean;
  include?: string;
  maxResults?: number;
  contextLines?: number;
  respectGitignore?: boolean;
}

const MAX_REGEX_LENGTH = 500;
const MAX_LINE_CHARS = 300;
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*?]/;

function clipLine(text: string, maxChars = MAX_LINE_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}…`;
}

async function loadGitignoreMatcher(
  workspaceRoot: string,
): Promise<((relPath: string, isDir: boolean) => boolean) | undefined> {
  try {
    const raw = await fs.readFile(path.join(workspaceRoot, ".gitignore"), "utf8");
    const patterns: Array<{ dirOnly: boolean; regex: RegExp }> = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("!")) {
        continue;
      }
      const dirOnly = line.endsWith("/");
      const clean = line.replace(/^\/+/, "").replace(/\/+$/, "");
      if (!clean) {
        continue;
      }
      const escaped = clean
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, ".*")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]");
      const regex = clean.includes("/")
        ? new RegExp(`^${escaped}(?:/.*)?$`)
        : new RegExp(`(?:^|/)${escaped}(?:/.*)?$`);
      patterns.push({ dirOnly, regex });
    }
    if (patterns.length === 0) {
      return undefined;
    }
    return (relPath: string, isDir: boolean) => {
      for (const p of patterns) {
        if (p.dirOnly && !isDir) {
          continue;
        }
        if (p.regex.test(relPath)) {
          return true;
        }
      }
      return false;
    };
  } catch {
    return undefined;
  }
}

export async function searchInWorkspace(
  fsApi: WorkspaceFilesystem,
  query: string,
  scopePath?: string,
  options?: SearchOptions,
): Promise<SearchMatch[]> {
  if (!query.trim()) {
    return [];
  }

  const allowSensitive = options?.allowSensitiveTargets ?? false;
  const maxFileBytes = options?.maxFileBytes ?? 2 * 1024 * 1024;
  const maxMatches = Math.min(Math.max(options?.maxResults ?? 200, 1), 500);
  const caseSensitive = options?.caseSensitive ?? true;
  const includeMatcher = options?.include?.trim() ? compileGlob(options.include.trim()) : undefined;
  const contextLines = Math.min(Math.max(options?.contextLines ?? 0, 0), 5);

  let regex: RegExp | undefined;
  if (options?.isRegex) {
    if (query.length > MAX_REGEX_LENGTH || NESTED_QUANTIFIER_RE.test(query)) {
      throw new Error("Search regex is too complex or too long.");
    }
    regex = new RegExp(query, caseSensitive ? "" : "i");
  } else if (!caseSensitive) {
    query = query.toLowerCase();
  }

  const matchLine = (line: string): boolean => {
    if (regex) {
      return regex.test(line);
    }
    return caseSensitive ? line.includes(query) : line.toLowerCase().includes(query);
  };

  /** Use real path so path.relative() is stable when /tmp vs /private/tmp differ (macOS CI). */
  const workspaceRoot = fsApi.rootReal;
  const gitignoreMatcher = options?.respectGitignore
    ? await loadGitignoreMatcher(workspaceRoot)
    : undefined;
  const matches: SearchMatch[] = [];

  if (scopePath) {
    const displayScope = normalizeRelativePath(scopePath);
    const abs = await fsApi.resolveRelativePath(displayScope);
    const stat = await fs.stat(abs);

    if (stat.isFile()) {
      const rules = getConfiguredSensitiveRules();
      const evalRes = evaluateSensitivePath(displayScope, rules);
      if (evalRes.hardDenied) {
        throw new Error(
          "SENSITIVE_ACCESS_DENIED: This file is blocked by your WorkspaceMCP deny rules.",
        );
      }
      if ((evalRes.sensitive || isSensitivePath(displayScope)) && !allowSensitive) {
        throw new Error("Sensitive file search requires user approval before reading.");
      }
      await searchFile(
        abs,
        workspaceRoot,
        matchLine,
        matches,
        maxMatches,
        allowSensitive,
        maxFileBytes,
        includeMatcher,
        contextLines,
        gitignoreMatcher,
      );
      return matches;
    }

    if (stat.isDirectory()) {
      const rgBin = !allowSensitive ? findVsCodeRipgrep() : undefined;
      if (rgBin && contextLines === 0) {
        try {
          const rgMatches = await searchWithRipgrep(
            rgBin,
            workspaceRoot,
            scopePath
              ? await fsApi.resolveRelativePath(normalizeRelativePath(scopePath))
              : workspaceRoot,
            query,
            {
              isRegex: options?.isRegex,
              caseSensitive,
              include: options?.include,
              maxMatches,
              respectGitignore: options?.respectGitignore,
              maxFileBytes,
              allowSensitive,
            },
          );
          if (rgMatches !== undefined) {
            return rgMatches;
          }
        } catch {
          // fall back to JS walker
        }
      }

      await walkAndSearch(
        abs,
        workspaceRoot,
        matchLine,
        matches,
        maxMatches,
        allowSensitive,
        maxFileBytes,
        includeMatcher,
        contextLines,
        gitignoreMatcher,
      );
      return matches;
    }
  }

  const rgBin = !allowSensitive ? findVsCodeRipgrep() : undefined;
  if (rgBin && contextLines === 0) {
    try {
      const rgMatches = await searchWithRipgrep(
        rgBin,
        workspaceRoot,
        scopePath
          ? await fsApi.resolveRelativePath(normalizeRelativePath(scopePath))
          : workspaceRoot,
        query,
        {
          isRegex: options?.isRegex,
          caseSensitive,
          include: options?.include,
          maxMatches,
          respectGitignore: options?.respectGitignore,
          maxFileBytes,
          allowSensitive,
        },
      );
      if (rgMatches !== undefined) {
        return rgMatches;
      }
    } catch {
      // fall back to JS walker
    }
  }

  await walkAndSearch(
    workspaceRoot,
    workspaceRoot,
    matchLine,
    matches,
    maxMatches,
    allowSensitive,
    maxFileBytes,
    includeMatcher,
    contextLines,
    gitignoreMatcher,
  );
  return matches;
}

async function walkAndSearch(
  startDir: string,
  workspaceRoot: string,
  matchLine: (line: string) => boolean,
  matches: SearchMatch[],
  maxMatches: number,
  allowSensitiveTargets: boolean,
  maxFileBytes: number,
  includeMatcher?: RegExp,
  contextLines: number = 0,
  gitignoreMatcher?: (relPath: string, isDir: boolean) => boolean,
): Promise<void> {
  const dirQueue: string[] = [startDir];

  while (dirQueue.length > 0 && matches.length < maxMatches) {
    const dirs = dirQueue.splice(0, 16);
    const candidateFiles: string[] = [];

    await Promise.all(
      dirs.map(async (dir) => {
        if (matches.length >= maxMatches) {
          return;
        }
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }

        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) {
            continue;
          }
          const relEntry = path.relative(workspaceRoot, full).replace(/\\/g, "/");
          if (entry.isDirectory()) {
            if (!DEFAULT_IGNORE_DIRS.has(entry.name) && !gitignoreMatcher?.(relEntry, true)) {
              dirQueue.push(full);
            }
          } else if (entry.isFile()) {
            if (
              !isIgnoredTempOrPackageFile(entry.name) &&
              !isBinaryExtension(entry.name) &&
              !gitignoreMatcher?.(relEntry, false)
            ) {
              candidateFiles.push(full);
            }
          }
        }
      }),
    );

    for (let i = 0; i < candidateFiles.length && matches.length < maxMatches; i += 16) {
      const batch = candidateFiles.slice(i, i + 16);
      await Promise.all(
        batch.map((filePath) =>
          searchFile(
            filePath,
            workspaceRoot,
            matchLine,
            matches,
            maxMatches,
            allowSensitiveTargets,
            maxFileBytes,
            includeMatcher,
            contextLines,
            gitignoreMatcher,
          ),
        ),
      );
    }
  }
}

async function searchFile(
  filePath: string,
  workspaceRoot: string,
  matchLine: (line: string) => boolean,
  matches: SearchMatch[],
  maxMatches: number,
  allowSensitiveTargets: boolean,
  maxFileBytes: number,
  includeMatcher?: RegExp,
  contextLines: number = 0,
  gitignoreMatcher?: (relPath: string, isDir: boolean) => boolean,
): Promise<void> {
  if (matches.length >= maxMatches) {
    return;
  }

  const relativeFile = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
  if (isIgnoredTempOrPackageFile(path.basename(filePath)) || isBinaryExtension(filePath)) {
    return;
  }
  const rules = getConfiguredSensitiveRules();
  const evalRes = evaluateSensitivePath(relativeFile, rules);
  if (evalRes.hardDenied) {
    return;
  }
  if ((evalRes.sensitive || isSensitivePath(relativeFile)) && !allowSensitiveTargets) {
    return;
  }
  if (gitignoreMatcher?.(relativeFile, false)) {
    return;
  }
  if (includeMatcher && !includeMatcher.test(relativeFile)) {
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (stat.size > maxFileBytes || stat.size === 0) {
      return;
    }
    const content = await fs.readFile(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      if (matches.length >= maxMatches) {
        return;
      }
      const line = lines[idx];
      if (matchLine(line)) {
        const ctx: string[] | undefined =
          contextLines > 0
            ? lines
                .slice(
                  Math.max(0, idx - contextLines),
                  Math.min(lines.length, idx + contextLines + 1),
                )
                .map((l, offset) => {
                  const lineNo = Math.max(0, idx - contextLines) + offset + 1;
                  return `${lineNo}: ${clipLine(l.trimEnd())}`;
                })
            : undefined;
        matches.push({
          file: relativeFile,
          line: idx + 1,
          text: clipLine(line.trimEnd()),
          ...(ctx ? { context: ctx } : {}),
        });
      }
    }
  } catch {
    // Skip unreadable files
  }
}

async function searchWithRipgrep(
  rgBin: string,
  workspaceRoot: string,
  searchRoot: string,
  query: string,
  opts: {
    isRegex?: boolean;
    caseSensitive: boolean;
    include?: string;
    maxMatches: number;
    respectGitignore?: boolean;
    maxFileBytes: number;
    allowSensitive: boolean;
  },
): Promise<SearchMatch[] | undefined> {
  const args = [
    "--json",
    "--line-number",
    "--max-filesize",
    String(opts.maxFileBytes),
    "--max-count",
    String(opts.maxMatches),
  ];
  if (!opts.isRegex) {
    args.push("--fixed-strings");
  }
  if (!opts.caseSensitive) {
    args.push("--ignore-case");
  }
  if (!opts.respectGitignore) {
    args.push("--no-ignore");
  }
  for (const dir of DEFAULT_IGNORE_DIRS) {
    args.push("--glob", `!${dir}/**`);
  }
  args.push("--glob", "!*.vsix", "--glob", "!.workspacemcp-*.tmp");
  if (opts.include?.trim()) {
    const inc = opts.include.trim().replace(/\\/g, "/");
    args.push("--glob", inc.includes("/") ? inc : `**/${inc}`);
  }
  args.push("--", query, searchRoot);

  return new Promise((resolve) => {
    const child = spawn(rgBin, args, {
      cwd: workspaceRoot,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve(undefined);
    }, 10_000);
    timer.unref?.();

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== 1) {
        resolve(undefined);
        return;
      }
      const matches: SearchMatch[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) {
          continue;
        }
        try {
          const ev = JSON.parse(line) as {
            type?: string;
            data?: {
              path?: { text?: string };
              line_number?: number;
              lines?: { text?: string };
            };
          };
          if (ev.type !== "match" || !ev.data?.path?.text || !ev.data.line_number) {
            continue;
          }
          const absPath = path.isAbsolute(ev.data.path.text)
            ? ev.data.path.text
            : path.resolve(workspaceRoot, ev.data.path.text);
          const rel = path.relative(workspaceRoot, absPath).replace(/\\/g, "/");
          const rules = getConfiguredSensitiveRules();
          const evalRes = evaluateSensitivePath(rel, rules);
          if (evalRes.hardDenied) {
            continue;
          }
          if (!opts.allowSensitive && (evalRes.sensitive || isSensitivePath(rel))) {
            continue;
          }
          matches.push({
            file: rel,
            line: ev.data.line_number,
            text: clipLine((ev.data.lines?.text ?? "").trimEnd()),
          });
          if (matches.length >= opts.maxMatches) {
            break;
          }
        } catch {
          // ignore malformed json line
        }
      }
      resolve(matches);
    });
  });
}
