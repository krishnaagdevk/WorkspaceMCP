import { isSensitivePath } from "../security/sensitivePathDetector.js";

export type CommandRisk = "safe" | "approval" | "block";

export interface CommandClassification {
  risk: CommandRisk;
  reason?: string;
}

const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASS|KEY|AUTH|CREDENTIAL|PRIVATE|API)/i;

const BLOCK_PATTERNS: { pattern: RegExp; reason: string }[] = [
  {
    pattern: /169\.254\.169\.254|metadata\.google\.internal/i,
    reason: "Cloud metadata endpoints are not allowed.",
  },
  {
    pattern: /(?:\bprintenv\b|^\s*env\s*$|^\s*set\s*$|Get-ChildItem\s+Env:|gci\s+env:)/im,
    reason: "Dumping environment variables is not allowed.",
  },
  {
    pattern: /\b(type|cat|Get-Content|gc)\s+[^\s|&;]*\.env/i,
    reason: "Reading .env files via shell is not allowed. Use read_file with user approval.",
  },
  {
    pattern: /\brm\s+-rf\s+\/|\bformat\s+[a-z]:|\bdiskpart\b/i,
    reason: "Destructive system-wide commands are blocked.",
  },
  {
    pattern: /\bworkspacemcp\b.*\b(auth|token|secret)/i,
    reason: "Attempting to extract WorkspaceMCP credentials is blocked.",
  },
];

const APPROVAL_PATTERNS: { pattern: RegExp; reason: string }[] = [
  {
    pattern: /\b(npm|pnpm|yarn|bun)\s+(install|i\b|add|remove|uninstall|update)\b/i,
    reason: "Package install/modify",
  },
  { pattern: /\bpip\s+install\b/i, reason: "Python package install" },
  { pattern: /\bpoetry\s+add\b/i, reason: "Poetry dependency change" },
  { pattern: /\bdocker\s+/i, reason: "Docker command" },
  {
    pattern: /\bgit\s+(push|commit|reset|clean|rebase|merge|pull)\b/i,
    reason: "Git write/network operation",
  },
  { pattern: /\bgit\s+checkout\s+-f\b/i, reason: "Destructive git checkout" },
  { pattern: /\bgit\s+(?:-c\b|--exec-path\b)/i, reason: "Git execution flag requires approval" },
  { pattern: /\brg\s+--pre\b/i, reason: "ripgrep --pre executes external commands" },
  { pattern: /\bfind\b.*\s-exec(?:dir)?\b/i, reason: "find -exec executes commands" },
  { pattern: /\bxargs\b/i, reason: "xargs executes commands" },
  { pattern: /\bcurl\b.*\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i, reason: "Piping curl to shell" },
  { pattern: /\brm\s+-rf\b/i, reason: "Recursive delete" },
  { pattern: /\bdel\s+\/s\b/i, reason: "Recursive delete" },
  { pattern: /\bRemove-Item\s+-Recurse\b/i, reason: "Recursive delete" },
  { pattern: /\bmigrate\b|\bmigration\b/i, reason: "Database migration" },
];

const SAFE_TOOLING_PATTERNS: RegExp[] = [
  /^\s*(?:npx\s+)?tsc\s+--noEmit\b/i,
  /^\s*node\s+--check\b/i,
  /^\s*node\s+--version\b/i,
  /^\s*npm\s+--version\b/i,
];

const PROJECT_CHECK_PATTERNS: RegExp[] = [
  /^\s*npm\s+test\b/i,
  /^\s*npm\s+run\s+(?:compile|typecheck|lint|build|test|check)\b/i,
  /^\s*pnpm\s+(?:test|run\s+(?:compile|typecheck|lint|build|test|check))\b/i,
  /^\s*yarn\s+(?:test|run\s+(?:compile|typecheck|lint|build|test|check))\b/i,
  /^\s*bun\s+(?:test|run\s+(?:compile|typecheck|lint|build|test|check))\b/i,
  /^\s*pytest\b/i,
  /^\s*python(?:3)?\s+-m\s+(?:pytest|unittest)\b/i,
  /^\s*go\s+test\b/i,
  /^\s*cargo\s+test\b/i,
];

function stripAllowedStderrMerge(segment: string): string {
  return segment.replace(/\s+2>&1(?=\s|$)/g, "").trim();
}

function hasUnsafeShellSyntax(segment: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      if (ch === "\r" || ch === "\n") {
        return true;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < segment.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`" || ch === "\r" || ch === "\n") {
        return true;
      }
      if (ch === "$" && segment[i + 1] === "(") {
        return true;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "&" || ch === "<" || ch === ">" || ch === "`" || ch === "\r" || ch === "\n") {
      return true;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      return true;
    }
  }
  return false;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        current += segment[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += ch;
  }

  if (current) {
    tokens.push(current);
  }
  return tokens;
}

function hasSensitivePathArg(tokens: string[]): boolean {
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) {
      continue;
    }
    if (isSensitivePath(tok)) {
      return true;
    }
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0) {
      const rhs = tok.slice(eqIdx + 1);
      if (rhs && isSensitivePath(rhs)) {
        return true;
      }
    }
  }
  return false;
}

function isSafeWorkspaceRelativeArg(arg: string): boolean {
  if (!arg) {
    return false;
  }
  if (
    arg.includes("..") ||
    /^[A-Za-z]:/.test(arg) ||
    arg.startsWith("/") ||
    arg.startsWith("\\") ||
    arg.startsWith("~") ||
    /%[A-Za-z_][A-Za-z0-9_]*%/.test(arg) ||
    /\$[A-Za-z_{]/.test(arg)
  ) {
    return false;
  }
  return !isSensitivePath(arg);
}

function isSafeDirectoryCommand(tokens: string[]): boolean {
  const cmd = tokens[0]?.toLowerCase();
  if (cmd !== "pwd" && cmd !== "ls" && cmd !== "dir") {
    return false;
  }
  if (cmd === "pwd") {
    return tokens.slice(1).every((arg) => arg.startsWith("-"));
  }
  return tokens.slice(1).every((arg) => arg.startsWith("-") || isSafeWorkspaceRelativeArg(arg));
}

function isSafeGitReadCommand(tokens: string[]): boolean {
  if (tokens[0]?.toLowerCase() !== "git") {
    return false;
  }
  const sub = tokens[1]?.toLowerCase();
  if (!sub) {
    return false;
  }

  const args = tokens.slice(2);
  if (sub === "status" || sub === "rev-parse" || sub === "ls-files") {
    return true;
  }
  if (sub === "branch") {
    // Only listing forms: -D/-m/-c/--set-upstream or a bare name would modify refs.
    const listOnly = new Set([
      "-a",
      "--all",
      "-r",
      "--remotes",
      "-v",
      "-vv",
      "--verbose",
      "--show-current",
      "--list",
    ]);
    return args.every((a) => listOnly.has(a.toLowerCase()));
  }
  if (sub === "remote") {
    return args.length === 1 && args[0] === "-v";
  }

  if (sub === "log" || sub === "diff" || sub === "show") {
    const forbidden = new Set(["-p", "--patch", "--output", "--no-index", "--ext-diff"]);
    for (const arg of args) {
      const lower = arg.toLowerCase();
      // git accepts unambiguous long-option prefixes, so --out=f also writes a file.
      if (forbidden.has(lower) || /^--ou/.test(lower)) {
        return false;
      }
    }
    if (sub === "show") {
      const hasSummaryOnly = args.some((a) => {
        const lower = a.toLowerCase();
        return lower === "--stat" || lower === "--name-only" || lower === "--name-status";
      });
      if (!hasSummaryOnly) {
        return false;
      }
    }
    return true;
  }

  return false;
}

function hasBlockedSecretEnvRead(command: string): boolean {
  const regex = /\$env:([A-Za-z_][A-Za-z0-9_]*)(\s*=)?/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(command)) !== null) {
    const varName = match[1];
    const isAssignment = Boolean(match[2]);
    if (!isAssignment && SECRET_ENV_NAME.test(varName)) {
      return true;
    }
  }
  return false;
}

/**
 * Splits a command on unquoted `&&`, `||`, `;`, and `|` operators.
 */
export function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += ch + command[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      if (current.trim()) {
        segments.push(current.trim());
      }
      current = "";
      i++;
      continue;
    }

    if (ch === ";" || ch === "|") {
      if (current.trim()) {
        segments.push(current.trim());
      }
      current = "";
      continue;
    }

    current += ch;
  }

  if (current.trim()) {
    segments.push(current.trim());
  }
  return segments;
}

function classifySingleSegment(segment: string): CommandClassification {
  for (const { pattern, reason } of BLOCK_PATTERNS) {
    if (pattern.test(segment)) {
      return { risk: "block", reason };
    }
  }

  if (hasBlockedSecretEnvRead(segment)) {
    return {
      risk: "block",
      reason: "Reading secret environment variables via PowerShell is not allowed.",
    };
  }

  const stripped = stripAllowedStderrMerge(segment);
  const tokens = tokenizeSegment(stripped);
  if (hasSensitivePathArg(tokens)) {
    return {
      risk: "block",
      reason:
        "Accessing sensitive files via shell is not allowed. Use read_file with user approval.",
    };
  }

  for (const { pattern, reason } of APPROVAL_PATTERNS) {
    if (pattern.test(segment)) {
      return { risk: "approval", reason };
    }
  }

  if (hasUnsafeShellSyntax(stripped)) {
    return {
      risk: "approval",
      reason: "Redirection, backgrounding, or subshell syntax requires approval.",
    };
  }

  if (isSafeDirectoryCommand(tokens)) {
    return { risk: "safe" };
  }

  if (isSafeGitReadCommand(tokens)) {
    return { risk: "safe" };
  }

  for (const pattern of SAFE_TOOLING_PATTERNS) {
    if (pattern.test(stripped)) {
      return { risk: "safe" };
    }
  }

  for (const pattern of PROJECT_CHECK_PATTERNS) {
    if (pattern.test(stripped)) {
      return {
        risk: "approval",
        reason: "Running project test or check scripts requires approval unless trusted.",
      };
    }
  }

  return { risk: "approval", reason: "Command requires user approval." };
}

export function classifyCommand(command: string): CommandClassification {
  const trimmed = command.trim();
  if (!trimmed) {
    return { risk: "block", reason: "Empty command." };
  }

  for (const { pattern, reason } of BLOCK_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { risk: "block", reason };
    }
  }

  if (hasBlockedSecretEnvRead(trimmed)) {
    return {
      risk: "block",
      reason: "Reading secret environment variables via PowerShell is not allowed.",
    };
  }

  const segments = splitCommandSegments(trimmed);
  if (segments.length === 0) {
    return { risk: "block", reason: "Empty command." };
  }

  let firstApproval: CommandClassification | undefined;
  for (const segment of segments) {
    const res = classifySingleSegment(segment);
    if (res.risk === "block") {
      return res;
    }
    if (res.risk === "approval" && !firstApproval) {
      firstApproval = res;
    }
  }

  return firstApproval ?? { risk: "safe" };
}
