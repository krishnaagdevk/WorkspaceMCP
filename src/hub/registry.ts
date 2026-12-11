import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export interface HubProcessInfo {
  pid: number;
  port: number;
  publicUrl?: string;
  localBaseUrl: string;
  publicProvider?: "ngrok" | "cloudflare";
  staticDomain?: string;
  configHash?: string;
  tunnelState?: "connected" | "reconnecting" | "error" | "stopped";
  startedAt: string;
}

export interface RegisteredWindowEntry {
  slug: string;
  name: string;
  /** Folder basename only (never full filesystem paths). */
  folder: string;
  branch?: string;
  dirty?: boolean;
  port: number;
  pid: number;
  exposed: boolean;
  startedAt: string;
  lastHeartbeat: number;
}

export interface HubRegistryData {
  version: 1;
  hub?: HubProcessInfo;
  windows: Record<string, RegisteredWindowEntry>;
}

export interface HubAuthData {
  version: 1;
  sharedTokenHash?: string;
  namedTokenHashes: string[];
  /** Optional per-project token hashes keyed by slug (kept outside hub-registry.json). */
  projectTokenHashes: Record<string, string>;
}

export function defaultHubBaseDir(): string {
  return path.join(os.homedir(), ".workspacemcp");
}

export function hubRegistryPath(baseDir: string = defaultHubBaseDir()): string {
  return path.join(baseDir, "hub-registry.json");
}

export function hubAuthPath(baseDir: string = defaultHubBaseDir()): string {
  return path.join(baseDir, "hub-auth.json");
}

export function hubSecretPath(baseDir: string = defaultHubBaseDir()): string {
  return path.join(baseDir, "hub-secret");
}

export function hubLockPath(baseDir: string = defaultHubBaseDir()): string {
  return path.join(baseDir, "hub.lock");
}

export function hubRegistryLockPath(baseDir: string = defaultHubBaseDir()): string {
  return path.join(baseDir, "hub-registry.lock");
}

export function hashAuthToken(token: string): string {
  return crypto.createHash("sha256").update(token.trim()).digest("hex");
}

export async function getOrCreateHubSecret(baseDir: string = defaultHubBaseDir()): Promise<string> {
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const filePath = hubSecretPath(baseDir);
  try {
    const existing = (await fs.readFile(filePath, "utf8")).trim();
    if (existing.length >= 32) {
      return existing;
    }
  } catch {
    // create below
  }
  const secret = crypto.randomBytes(32).toString("hex");
  await writeAtomicText(filePath, `${secret}\n`);
  await bestEffortPrivateChmod(filePath);
  return secret;
}

export async function readHubRegistry(
  baseDir: string = defaultHubBaseDir(),
): Promise<HubRegistryData> {
  const filePath = hubRegistryPath(baseDir);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<HubRegistryData>;
    const windows: Record<string, RegisteredWindowEntry> = {};
    if (parsed.windows && typeof parsed.windows === "object") {
      for (const [key, val] of Object.entries(parsed.windows)) {
        if (
          val &&
          typeof val === "object" &&
          typeof val.slug === "string" &&
          typeof val.port === "number"
        ) {
          windows[key] = {
            slug: val.slug,
            name: typeof val.name === "string" && val.name ? val.name : val.slug,
            folder: typeof val.folder === "string" && val.folder ? val.folder : val.slug,
            branch: typeof val.branch === "string" ? val.branch : undefined,
            dirty: typeof val.dirty === "boolean" ? val.dirty : undefined,
            port: val.port,
            pid: typeof val.pid === "number" ? val.pid : 0,
            exposed: typeof val.exposed === "boolean" ? val.exposed : true,
            startedAt: typeof val.startedAt === "string" ? val.startedAt : new Date().toISOString(),
            lastHeartbeat: typeof val.lastHeartbeat === "number" ? val.lastHeartbeat : Date.now(),
          };
        }
      }
    }
    return {
      version: 1,
      hub: parsed.hub,
      windows,
    };
  } catch {
    return { version: 1, windows: {} };
  }
}

export async function writeHubRegistry(
  data: HubRegistryData,
  baseDir: string = defaultHubBaseDir(),
): Promise<void> {
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const filePath = hubRegistryPath(baseDir);
  await writeAtomicText(filePath, `${JSON.stringify(data, null, 2)}\n`);
  await bestEffortPrivateChmod(filePath);
}

/**
 * Cross-process locked read-modify-write for hub-registry.json.
 */
export async function updateHubRegistry<T>(
  mutator: (data: HubRegistryData) => T | Promise<T>,
  baseDir: string = defaultHubBaseDir(),
): Promise<T> {
  return withFileLock(hubRegistryLockPath(baseDir), async () => {
    const current = await readHubRegistry(baseDir);
    const result = await mutator(current);
    await writeHubRegistry(current, baseDir);
    return result;
  });
}

export async function readHubAuth(baseDir: string = defaultHubBaseDir()): Promise<HubAuthData> {
  try {
    const raw = await fs.readFile(hubAuthPath(baseDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<HubAuthData>;
    return {
      version: 1,
      sharedTokenHash:
        typeof parsed.sharedTokenHash === "string" ? parsed.sharedTokenHash : undefined,
      namedTokenHashes: Array.isArray(parsed.namedTokenHashes)
        ? parsed.namedTokenHashes.filter((x): x is string => typeof x === "string")
        : [],
      projectTokenHashes:
        parsed.projectTokenHashes && typeof parsed.projectTokenHashes === "object"
          ? parsed.projectTokenHashes
          : {},
    };
  } catch {
    return { version: 1, namedTokenHashes: [], projectTokenHashes: {} };
  }
}

export async function writeHubAuth(
  data: HubAuthData,
  baseDir: string = defaultHubBaseDir(),
): Promise<void> {
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const filePath = hubAuthPath(baseDir);
  await writeAtomicText(filePath, `${JSON.stringify(data, null, 2)}\n`);
  await bestEffortPrivateChmod(filePath);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export async function withFileLock<T>(
  lockFile: string,
  fn: () => Promise<T>,
  timeoutMs: number = 5_000,
): Promise<T> {
  await fs.mkdir(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await fs.open(lockFile, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      await handle.close();
      acquired = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw err;
      }
      // Check for stale lock
      try {
        const raw = await fs.readFile(lockFile, "utf8");
        const parsed = JSON.parse(raw) as { pid?: number; at?: number };
        if (
          (parsed.pid && !isProcessAlive(parsed.pid)) ||
          (typeof parsed.at === "number" && Date.now() - parsed.at > 15_000)
        ) {
          await fs.unlink(lockFile).catch(() => undefined);
          continue;
        }
      } catch {
        // retry
      }
      if (Date.now() >= deadline) {
        // Break lock on timeout to prevent permanent deadlock
        await fs.unlink(lockFile).catch(() => undefined);
        continue;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  try {
    return await fn();
  } finally {
    await fs.unlink(lockFile).catch(() => undefined);
  }
}

async function bestEffortPrivateChmod(filePath: string): Promise<void> {
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // best-effort on Windows
  }
}

async function writeAtomicText(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  const retryCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.rename(tmpPath, targetPath);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !retryCodes.has(code) || attempt === 4) {
        await fs.writeFile(targetPath, content, { encoding: "utf8", mode: 0o600 });
        await fs.unlink(tmpPath).catch(() => undefined);
        return;
      }
      await new Promise((r) => setTimeout(r, 20 * 2 ** attempt));
    }
  }
}
