import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface ScriptEntry {
  name: string;
  text: string;
}

export interface ResolvedCheckScript {
  command: string;
  sourceFile: string;
  scriptEntries: ScriptEntry[];
  fingerprint: string;
}

export interface WorkspaceStateLike {
  get<T>(key: string, defaultValue?: T): T;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

const TRUSTED_FINGERPRINTS_KEY = "workspacemcp.trustedScriptFingerprints";

function findNearestFile(
  startDir: string,
  rootDir: string,
  fileNames: string[],
): string | undefined {
  let current = path.resolve(startDir);
  const root = path.resolve(rootDir);

  while (true) {
    for (const fileName of fileNames) {
      const candidate = path.join(current, fileName);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    if (current === root) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return undefined;
}

/**
 * Checks whether a command is one of the project check/test commands whose
 * execution can be pre-trusted by script content fingerprint.
 */
export function isProjectCheckCommand(command: string): boolean {
  const trimmed = command.trim();
  return (
    /^(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+[A-Za-z0-9:_-]+)\b/i.test(trimmed) ||
    /^pytest\b/i.test(trimmed) ||
    /^python(?:3)?\s+-m\s+(?:pytest|unittest)\b/i.test(trimmed) ||
    /^go\s+test\b/i.test(trimmed) ||
    /^cargo\s+test\b/i.test(trimmed)
  );
}

function extractNpmScriptName(command: string): string | undefined {
  const trimmed = command.trim();
  const testMatch = trimmed.match(/^(?:npm|pnpm|yarn|bun)\s+test\b/i);
  if (testMatch) {
    return "test";
  }
  const runMatch = trimmed.match(/^(?:npm|pnpm|yarn|bun)\s+run\s+([A-Za-z0-9:_-]+)/i);
  if (runMatch) {
    return runMatch[1];
  }
  return undefined;
}

/**
 * Resolves the underlying script/config text for a check command and computes
 * a deterministic SHA-256 fingerprint over workspace root, command, and script content.
 */
export function resolveCheckScript(
  root: string,
  cwd: string,
  command: string,
): ResolvedCheckScript {
  const normalizedRoot = path.resolve(root);
  const normalizedCwd = path.resolve(cwd);
  const npmScriptName = extractNpmScriptName(command);

  let sourceFile = "workspace";
  const scriptEntries: ScriptEntry[] = [];

  if (npmScriptName) {
    const pkgPath = findNearestFile(normalizedCwd, normalizedRoot, ["package.json"]);
    if (pkgPath) {
      sourceFile = path.relative(normalizedRoot, pkgPath) || "package.json";
      try {
        const raw = fs.readFileSync(pkgPath, "utf8");
        const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
        const scripts = parsed.scripts ?? {};
        for (const key of [`pre${npmScriptName}`, npmScriptName, `post${npmScriptName}`]) {
          const val = scripts[key];
          if (typeof val === "string") {
            scriptEntries.push({ name: key, text: val });
          }
        }
      } catch {
        scriptEntries.push({ name: npmScriptName, text: "<unreadable package.json>" });
      }
    }
    if (scriptEntries.length === 0) {
      scriptEntries.push({ name: npmScriptName, text: "<missing script>" });
    }
  } else {
    const cfgPath = findNearestFile(normalizedCwd, normalizedRoot, [
      "pyproject.toml",
      "setup.cfg",
      "pytest.ini",
      "go.mod",
      "Cargo.toml",
    ]);
    if (cfgPath) {
      sourceFile = path.relative(normalizedRoot, cfgPath) || path.basename(cfgPath);
      try {
        const content = fs.readFileSync(cfgPath, "utf8");
        scriptEntries.push({ name: path.basename(cfgPath), text: content });
      } catch {
        scriptEntries.push({ name: path.basename(cfgPath), text: "<unreadable>" });
      }
    } else {
      scriptEntries.push({ name: "command", text: command.trim() });
    }
  }

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        root: normalizedRoot,
        command: command.trim(),
        sourceFile,
        scriptEntries,
      }),
    )
    .digest("hex");

  return {
    command: command.trim(),
    sourceFile,
    scriptEntries,
    fingerprint,
  };
}

export class ScriptApprovalStore {
  constructor(private readonly state?: WorkspaceStateLike) {}

  private loadSet(): Set<string> {
    const list = this.state?.get<string[]>(TRUSTED_FINGERPRINTS_KEY, []) ?? [];
    return new Set(Array.isArray(list) ? list : []);
  }

  isTrusted(fingerprint: string): boolean {
    return this.loadSet().has(fingerprint);
  }

  async trust(fingerprints: string[]): Promise<void> {
    if (!this.state || fingerprints.length === 0) {
      return;
    }
    const set = this.loadSet();
    for (const fp of fingerprints) {
      set.add(fp);
    }
    await this.state.update(TRUSTED_FINGERPRINTS_KEY, [...set]);
  }
}
