import { spawn } from "node:child_process";
import * as path from "node:path";
import { WorkspaceMCPError } from "../core/errors.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";

const MAX_DIFF_BYTES = 256 * 1024;

export class GitContextProvider {
  constructor(private readonly cwd: string) {}

  async status(): Promise<string> {
    const out = await this.runGit(["status", "--porcelain=v1", "-b"]);
    const branchLine = out.split("\n").find((l) => l.startsWith("##"));
    const branch = branchLine?.replace(/^##\s*/, "").split("...")[0] ?? "unknown";
    const lines = out.split("\n").filter((l) => l && !l.startsWith("##"));
    const modified: string[] = [];
    const untracked: string[] = [];
    const deleted: string[] = [];
    const staged: string[] = [];

    for (const line of lines) {
      const code = line.slice(0, 2);
      const file = line.slice(3).trim();
      if (code.includes("?")) {
        untracked.push(file);
      } else if (code[0] !== " " && code[0] !== "?") {
        staged.push(file);
      }
      if (code[1] === "M") {
        modified.push(file);
      }
      if (code[1] === "D" || code === " D") {
        deleted.push(file);
      }
    }

    return [
      `Branch: ${branch}`,
      `Modified: ${modified.length ? modified.join(", ") : "(none)"}`,
      `Untracked: ${untracked.length ? untracked.join(", ") : "(none)"}`,
      `Deleted: ${deleted.length ? deleted.join(", ") : "(none)"}`,
      `Staged: ${staged.length ? staged.join(", ") : "(none)"}`,
    ].join("\n");
  }

  async branch(): Promise<string> {
    const branch = (await this.runGit(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const upstream = (
      await this.runGit(["rev-parse", "--abbrev-ref", "@{upstream}"]).catch(() => "")
    ).trim();
    return [`Current branch: ${branch}`, upstream ? `Upstream: ${upstream}` : ""]
      .filter(Boolean)
      .join("\n");
  }

  async log(maxCount = 20): Promise<string> {
    const out = await this.runGit(["log", `-n`, String(maxCount), "--oneline"]);
    return out.trim() || "No commits.";
  }

  async show(revision: string, includeSensitive = false): Promise<string> {
    const rev = revision?.trim() || "HEAD";
    if (rev.startsWith("-") || /[\s\0]/.test(rev)) {
      throw new WorkspaceMCPError(
        "INVALID_ARGUMENT",
        "Invalid git revision: flags and whitespace are not allowed.",
      );
    }
    const { stdout: full, truncated } = await this.runGitCapped(["show", "--stat", "--patch", rev]);
    const filtered = includeSensitive ? full : redactSensitiveDiffSections(full);
    if (truncated || Buffer.byteLength(filtered, "utf8") > MAX_DIFF_BYTES) {
      return `${filtered.trim()}\n\n(show output truncated — exceeds ${MAX_DIFF_BYTES} bytes)`.trim();
    }
    return filtered.trim();
  }

  async stagedDiff(relativePath?: string, includeSensitive = false): Promise<string> {
    if (relativePath) {
      const norm = normalizeRelativePath(relativePath);
      if (isSensitivePath(norm) && !includeSensitive) {
        throw new WorkspaceMCPError(
          "SENSITIVE_ACCESS_DENIED",
          "Diff for sensitive paths requires explicit user approval.",
        );
      }
    }
    const args = ["diff", "--cached"];
    if (relativePath) {
      args.push("--", relativePath);
    }
    const out = await this.runGit(args);
    const filtered = includeSensitive ? out : redactSensitiveDiffSections(out);
    return filtered.trim() || "No staged changes.";
  }

  async diff(relativePath?: string, includeSensitive = false): Promise<string> {
    if (relativePath) {
      const norm = normalizeRelativePath(relativePath);
      if (isSensitivePath(norm) && !includeSensitive) {
        throw new WorkspaceMCPError(
          "SENSITIVE_ACCESS_DENIED",
          "Diff for sensitive paths requires explicit user approval.",
        );
      }
    }
    const fullDiffArgs = ["diff", "--no-color", "--no-ext-diff"];
    if (relativePath) {
      fullDiffArgs.push("--", relativePath);
    }
    const { stdout: full, truncated } = await this.runGitCapped(fullDiffArgs);
    const filtered = includeSensitive ? full : redactSensitiveDiffSections(full);
    if (truncated || Buffer.byteLength(filtered, "utf8") > MAX_DIFF_BYTES) {
      return `${filtered.trim()}\n\n(diff truncated — exceeds ${MAX_DIFF_BYTES} bytes)`.trim();
    }
    return filtered.trim() || "No diff.";
  }

  async blame(relativePath: string, startLine?: number, endLine?: number): Promise<string> {
    const start = Math.max(1, startLine ?? 1);
    const end = Math.min(start + 199, Math.max(start, endLine ?? start + 199));
    const args = ["blame", "--date=short", `-L`, `${start},${end}`, "--", relativePath];
    const out = await this.runGit(args);
    return out.trim() || "No blame output.";
  }

  private async runGit(args: string[], timeoutMs = 15_000): Promise<string> {
    const res = await this.runGitCapped(args, timeoutMs, Number.POSITIVE_INFINITY);
    return res.stdout;
  }

  private runGitCapped(
    args: string[],
    timeoutMs = 15_000,
    maxBytes = MAX_DIFF_BYTES,
  ): Promise<{ stdout: string; truncated: boolean }> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, {
        cwd: this.cwd,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
        },
      });
      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;
      let truncated = false;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          child.kill();
        } catch {
          // ignore kill error
        }
        reject(
          new WorkspaceMCPError(
            "TIMEOUT",
            `Tool git timed out after ${Math.round(timeoutMs / 1000)} s`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on("data", (d: Buffer) => {
        if (truncated) {
          return;
        }
        stdoutBytes += d.length;
        if (stdoutBytes > maxBytes) {
          truncated = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          return;
        }
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("error", (err) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(
          new WorkspaceMCPError("OPERATION_NOT_SUPPORTED", `Git not available: ${err.message}`),
        );
      });
      child.on("close", (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (code !== 0 && !truncated) {
          reject(
            new WorkspaceMCPError(
              "OPERATION_NOT_SUPPORTED",
              stderr.trim() || `git ${args.join(" ")} failed with code ${code}`,
            ),
          );
          return;
        }
        resolve({ stdout, truncated });
      });
    });
  }
}

export function gitProviderForRoot(workspaceRoot: string): GitContextProvider {
  return new GitContextProvider(path.resolve(workspaceRoot));
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      const escMap: Record<string, number> = {
        n: 0x0a,
        r: 0x0d,
        t: 0x09,
        "\\": 0x5c,
        '"': 0x22,
      };
      if (next in escMap) {
        bytes.push(escMap[next]);
        i += 1;
        continue;
      }
    }
    const buf = Buffer.from(ch, "utf8");
    for (const b of buf) {
      bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripGitDiffPrefix(rawPath: string, prefix: "a/" | "b/"): string {
  const unquoted = unquoteGitPath(rawPath);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

export function redactSensitiveDiffSections(diffText: string): string {
  if (!diffText.includes("diff --git ")) {
    return diffText;
  }
  const chunks = diffText.split(/(?=^diff --git )/m);
  return chunks
    .map((chunk) => {
      const match = chunk.match(/^diff --git ("[^"]+"|\S+) ("[^"]+"|\S+)(?:\r?\n|$)/);
      if (!match) {
        return chunk;
      }
      const pathA = normalizeRelativePath(stripGitDiffPrefix(match[1], "a/"));
      const pathB = normalizeRelativePath(stripGitDiffPrefix(match[2], "b/"));
      if (isSensitivePath(pathA) || isSensitivePath(pathB)) {
        return `diff --git ${match[1]} ${match[2]}\n[Redacted sensitive file diff — use git_diff with explicit path for approval]\n`;
      }
      return chunk;
    })
    .join("");
}
