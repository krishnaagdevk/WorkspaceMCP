import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { spawn } from "node:child_process";
import type { PublicTunnelProvider } from "../tunnel/types.js";
import type { HubDaemonConfig } from "./hubDaemon.js";
import {
  defaultHubBaseDir,
  getOrCreateHubSecret,
  isProcessAlive,
  readHubRegistry,
  type HubProcessInfo,
} from "./registry.js";

export interface EnsureHubOptions {
  extensionPath: string;
  baseDir?: string;
  port: number;
  requireAuth: boolean;
  sharedTokenHash?: string;
  namedTokenHashes?: string[];
  routeRootToFocusedWindow: boolean;
  publicEnabled: boolean;
  publicProvider: PublicTunnelProvider;
  ngrokAuthtoken?: string;
  ngrokStaticDomain?: string;
  ngrokAllowEphemeralFallback?: boolean;
  cloudflaredPath?: string;
  allowedOrigins?: string[];
}

export interface HubConnectionInfo {
  port: number;
  localBaseUrl: string;
  publicUrl?: string;
  tunnelState?: "connected" | "reconnecting" | "error" | "stopped";
  hubSecret: string;
}

export function computeHubConfigHash(
  options: Pick<
    EnsureHubOptions,
    "requireAuth" | "publicEnabled" | "publicProvider" | "ngrokStaticDomain" | "allowedOrigins"
  >,
): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        requireAuth: options.requireAuth,
        publicEnabled: options.publicEnabled,
        publicProvider: options.publicProvider,
        ngrokStaticDomain: options.ngrokStaticDomain ?? "",
        allowedOrigins: options.allowedOrigins ?? [],
      }),
    )
    .digest("hex");
}

async function probeHubHealth(port: number, hubSecret?: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      headers: hubSecret ? { "x-workspacemcp-hub-secret": hubSecret } : undefined,
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) {
      return false;
    }
    const body = (await res.json()) as { ok?: boolean; role?: string };
    return body.ok === true && body.role === "hub";
  } catch {
    return false;
  }
}

export async function syncHubAuth(
  payload: {
    sharedTokenHash?: string;
    namedTokenHashes?: string[];
    projectTokenHashes?: Record<string, string>;
  },
  baseDir?: string,
): Promise<boolean> {
  const dir = baseDir ?? defaultHubBaseDir();
  const reg = await readHubRegistry(dir);
  if (!reg.hub || !isProcessAlive(reg.hub.pid)) {
    return false;
  }
  const hubSecret = await getOrCreateHubSecret(dir);
  try {
    const res = await fetch(`http://127.0.0.1:${reg.hub.port}/_hub/auth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-workspacemcp-hub-secret": hubSecret,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForRunningHub(
  baseDir: string,
  requirePublicUrl: boolean,
  timeoutMs: number,
): Promise<HubProcessInfo | undefined> {
  const deadline = Date.now() + timeoutMs;
  const errFile = path.join(baseDir, "hub-last-error.txt");
  while (Date.now() < deadline) {
    const reg = await readHubRegistry(baseDir);
    if (reg.hub && isProcessAlive(reg.hub.pid)) {
      const healthy = await probeHubHealth(reg.hub.port);
      if (healthy && (!requirePublicUrl || Boolean(reg.hub.publicUrl))) {
        return reg.hub;
      }
    }
    try {
      const errText = (await fs.readFile(errFile, "utf8")).trim();
      if (errText) {
        await fs.unlink(errFile).catch(() => undefined);
        throw new Error(errText);
      }
    } catch (err) {
      if (err instanceof Error && !("code" in err)) {
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return undefined;
}

export async function ensureHubRunning(options: EnsureHubOptions): Promise<HubConnectionInfo> {
  const baseDir = options.baseDir ?? defaultHubBaseDir();
  const hubSecret = await getOrCreateHubSecret(baseDir);
  const existingReg = await readHubRegistry(baseDir);
  const configHash = computeHubConfigHash(options);

  if (existingReg.hub && isProcessAlive(existingReg.hub.pid)) {
    const healthy = await probeHubHealth(existingReg.hub.port, hubSecret);
    if (healthy) {
      if (!existingReg.hub.configHash || existingReg.hub.configHash === configHash) {
        return {
          port: existingReg.hub.port,
          localBaseUrl: existingReg.hub.localBaseUrl,
          publicUrl: existingReg.hub.publicUrl,
          tunnelState: existingReg.hub.tunnelState,
          hubSecret,
        };
      }
      // Config changed: ask existing Hub to shut down and start a fresh one
      try {
        await fetch(`http://127.0.0.1:${existingReg.hub.port}/_hub/shutdown`, {
          method: "POST",
          headers: { "x-workspacemcp-hub-secret": hubSecret },
          signal: AbortSignal.timeout(2_000),
        });
        await new Promise((r) => setTimeout(r, 400));
      } catch {
        // ignore and proceed to spawn
      }
    }
  }

  await fs.mkdir(baseDir, { recursive: true });
  const errFile = path.join(baseDir, "hub-last-error.txt");
  await fs.unlink(errFile).catch(() => undefined);

  const daemonConfigPath = path.join(
    baseDir,
    `hub-config-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`,
  );
  const daemonConfig: HubDaemonConfig = {
    baseDir,
    port: options.port,
    requireAuth: options.requireAuth,
    sharedTokenHash: options.sharedTokenHash,
    namedTokenHashes: options.namedTokenHashes,
    routeRootToFocusedWindow: options.routeRootToFocusedWindow,
    publicEnabled: options.publicEnabled,
    publicProvider: options.publicProvider,
    ngrokAuthtoken: options.ngrokAuthtoken,
    ngrokStaticDomain: options.ngrokStaticDomain,
    ngrokAllowEphemeralFallback: options.ngrokAllowEphemeralFallback ?? false,
    cloudflaredPath: options.cloudflaredPath,
    allowedOrigins: options.allowedOrigins,
    configHash,
  };
  await fs.writeFile(daemonConfigPath, JSON.stringify(daemonConfig), {
    encoding: "utf8",
    mode: 0o600,
  });

  const daemonScript = path.join(options.extensionPath, "dist", "hubDaemon.js");
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      WORKSPACEMCP_HUB_CONFIG_PATH: daemonConfigPath,
    },
    windowsHide: true,
  });
  child.unref();

  const needsPublic =
    options.publicEnabled &&
    (options.publicProvider === "cloudflare" || Boolean(options.ngrokAuthtoken?.trim()));
  const started = await waitForRunningHub(baseDir, needsPublic, needsPublic ? 35_000 : 10_000);
  if (!started) {
    throw new Error("WorkspaceMCP Hub failed to start within timeout.");
  }

  return {
    port: started.port,
    localBaseUrl: started.localBaseUrl,
    publicUrl: started.publicUrl,
    hubSecret,
  };
}

export async function registerWindowWithHub(
  hub: HubConnectionInfo,
  payload: {
    slug: string;
    name: string;
    folder: string;
    branch?: string;
    dirty?: boolean;
    exposed?: boolean;
    port: number;
    pid: number;
    tokenHash?: string;
    sharedTokenHash?: string;
    namedTokenHashes?: string[];
  },
): Promise<{ publicUrl?: string; localBaseUrl: string }> {
  const res = await fetch(`http://127.0.0.1:${hub.port}/_hub/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WorkspaceMCP-Hub-Secret": hub.hubSecret,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`Hub registration failed (${res.status})`);
  }
  const body = (await res.json()) as { publicUrl?: string | null; localBaseUrl: string };
  return {
    publicUrl: body.publicUrl ?? undefined,
    localBaseUrl: body.localBaseUrl,
  };
}

export async function sendHubHeartbeat(
  hub: HubConnectionInfo,
  payload: {
    slug: string;
    branch?: string;
    dirty?: boolean;
    exposed?: boolean;
  },
): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${hub.port}/_hub/heartbeat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WorkspaceMCP-Hub-Secret": hub.hubSecret,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) {
      return false;
    }
    const body = (await res.json()) as { ok?: boolean };
    return body.ok === true;
  } catch {
    return false;
  }
}

export async function setHubProjectExposure(
  hub: HubConnectionInfo,
  slug: string,
  exposed: boolean,
): Promise<void> {
  await fetch(`http://127.0.0.1:${hub.port}/_hub/expose`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WorkspaceMCP-Hub-Secret": hub.hubSecret,
    },
    body: JSON.stringify({ slug, exposed }),
    signal: AbortSignal.timeout(2_000),
  }).catch(() => undefined);
}

export async function unregisterWindowFromHub(
  hub: HubConnectionInfo,
  slug: string,
  pid: number,
): Promise<void> {
  await fetch(`http://127.0.0.1:${hub.port}/_hub/unregister`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WorkspaceMCP-Hub-Secret": hub.hubSecret,
    },
    body: JSON.stringify({ slug, pid }),
    signal: AbortSignal.timeout(2_000),
  }).catch(() => undefined);
}

export async function notifyHubWindowFocus(hub: HubConnectionInfo, slug: string): Promise<void> {
  await fetch(`http://127.0.0.1:${hub.port}/_hub/focus`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WorkspaceMCP-Hub-Secret": hub.hubSecret,
    },
    body: JSON.stringify({ slug }),
    signal: AbortSignal.timeout(1_500),
  }).catch(() => undefined);
}
