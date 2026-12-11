import * as fsSync from "node:fs";
import * as path from "node:path";

const BLOCKED_ENV_NAME =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|_KEY$|AUTHTOKEN|NGROK|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AWS_|AZURE_|GITHUB_TOKEN|NPM_TOKEN|DATABASE_URL|CONNECTION_STRING|CREDENTIAL)/i;

const EXPLICIT_ALLOWED_ENV_KEYS = new Set(["PATH", "Path", "SSH_AUTH_SOCK"]);

const IMPORTANT_WINDOWS_KEYS = [
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramData",
  "SystemDrive",
  "USERNAME",
  "PATHEXT",
  "windir",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
] as const;

export function buildChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (!EXPLICIT_ALLOWED_ENV_KEYS.has(key) && BLOCKED_ENV_NAME.test(key)) {
      continue;
    }
    env[key] = value;
  }

  for (const key of IMPORTANT_WINDOWS_KEYS) {
    if (baseEnv[key] !== undefined && env[key] === undefined && !BLOCKED_ENV_NAME.test(key)) {
      env[key] = baseEnv[key];
    }
  }

  env.CI = "true";
  env.FORCE_COLOR = "0";
  return env;
}

export interface ShellInvocation {
  executable: string;
  args: string[];
  kind: "bash" | "powershell" | "cmd" | "custom";
}

export function findGitBashPath(
  env: NodeJS.ProcessEnv = process.env,
  existsFn: (p: string) => boolean = fsSync.existsSync,
): string | undefined {
  const candidates = [
    env.ProgramFiles ? path.join(env.ProgramFiles, "Git", "bin", "bash.exe") : undefined,
    env["ProgramFiles(x86)"]
      ? path.join(env["ProgramFiles(x86)"], "Git", "bin", "bash.exe")
      : undefined,
    env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe")
      : undefined,
  ].filter((p): p is string => Boolean(p));

  for (const c of candidates) {
    if (existsFn(c)) {
      return c;
    }
  }
  return undefined;
}

export function resolveShellInvocation(
  command: string,
  shell?: string,
  platform: NodeJS.Platform = process.platform,
  comSpec: string | undefined = process.env.ComSpec,
  existsFn: (p: string) => boolean = fsSync.existsSync,
  env: NodeJS.ProcessEnv = process.env,
): ShellInvocation {
  const trimmed = shell?.trim();
  const lower = trimmed?.toLowerCase();

  if (!trimmed || lower === "auto") {
    if (platform === "win32") {
      if (lower === "auto") {
        const gitBash = findGitBashPath(env, existsFn);
        if (gitBash) {
          return { executable: gitBash, args: ["-lc", command], kind: "bash" };
        }
        return {
          executable: "powershell.exe",
          args: ["-NoProfile", "-NonInteractive", "-Command", command],
          kind: "powershell",
        };
      }
      return { executable: comSpec || "cmd.exe", args: ["/d", "/s", "/c", command], kind: "cmd" };
    }
    return { executable: "/bin/sh", args: ["-c", command], kind: "bash" };
  }

  if (
    lower === "powershell" ||
    lower === "powershell.exe" ||
    lower === "pwsh" ||
    lower === "pwsh.exe"
  ) {
    const exe = lower!.startsWith("pwsh")
      ? trimmed
      : platform === "win32"
        ? "powershell.exe"
        : "pwsh";
    return {
      executable: exe,
      args: ["-NoProfile", "-NonInteractive", "-Command", command],
      kind: "powershell",
    };
  }

  if (lower === "cmd" || lower === "cmd.exe") {
    return {
      executable: comSpec || "cmd.exe",
      args: ["/d", "/s", "/c", command],
      kind: "cmd",
    };
  }

  return { executable: trimmed, args: ["-c", command], kind: "custom" };
}
