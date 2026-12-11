import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Logger } from "../logger.js";
import type { PublicTunnelHandle, PublicTunnelProvider } from "../tunnel/types.js";
import { startHubServer, type HubServerHandle } from "./hubServer.js";
import {
  defaultHubBaseDir,
  getOrCreateHubSecret,
  hubLockPath,
  isProcessAlive,
  readHubRegistry,
} from "./registry.js";

export interface HubDaemonConfig {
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
  configHash?: string;
  idleShutdownMs?: number;
}

function createDaemonLogger(): Pick<Logger, "info" | "warn" | "error"> {
  return {
    info: (msg: string) => console.log(`[WorkspaceMCP Hub] ${msg}`),
    warn: (msg: string) => console.warn(`[WorkspaceMCP Hub WARN] ${msg}`),
    error: (msg: string) => console.error(`[WorkspaceMCP Hub ERROR] ${msg}`),
  };
}

async function acquireLock(lockFile: string): Promise<boolean> {
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(lockFile, "wx");
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
        "utf8",
      );
      await handle.close();
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw err;
      }
      try {
        const raw = await fs.readFile(lockFile, "utf8");
        const parsed = JSON.parse(raw) as { pid?: number };
        if (parsed.pid && isProcessAlive(parsed.pid)) {
          return false;
        }
      } catch {
        // corrupt lockfile, treat as stale
      }
      await fs.unlink(lockFile).catch(() => undefined);
    }
  }
  return false;
}

export async function runHubDaemon(config: HubDaemonConfig): Promise<void> {
  const baseDir = config.baseDir ?? defaultHubBaseDir();
  const lockFile = hubLockPath(baseDir);
  const acquired = await acquireLock(lockFile);
  if (!acquired) {
    return;
  }

  const log = createDaemonLogger();
  const hubSecret = await getOrCreateHubSecret(baseDir);
  let tunnel: PublicTunnelHandle | undefined;
  let hub: HubServerHandle | undefined;
  let tunnelMonitor: ReturnType<typeof setInterval> | undefined;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (tunnelMonitor) {
      clearInterval(tunnelMonitor);
      tunnelMonitor = undefined;
    }
    try {
      await tunnel?.stop();
    } catch {
      // ignore
    }
    try {
      await hub?.stop();
    } catch {
      // ignore
    }
    await fs.unlink(lockFile).catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  try {
    try {
      hub = await startHubServer({
        port: config.port,
        hubSecret,
        baseDir,
        requireAuth: config.requireAuth,
        sharedTokenHash: config.sharedTokenHash,
        namedTokenHashes: config.namedTokenHashes,
        routeRootToFocusedWindow: config.routeRootToFocusedWindow,
        allowedOrigins: config.allowedOrigins,
        configHash: config.configHash,
        idleShutdownMs: config.idleShutdownMs ?? 60_000,
        log,
        onIdleShutdown: shutdown,
        onShutdownRequest: shutdown,
      });
    } catch {
      // Fall back to an ephemeral loopback port if the preferred hub port is busy
      hub = await startHubServer({
        port: 0,
        hubSecret,
        baseDir,
        requireAuth: config.requireAuth,
        sharedTokenHash: config.sharedTokenHash,
        namedTokenHashes: config.namedTokenHashes,
        routeRootToFocusedWindow: config.routeRootToFocusedWindow,
        allowedOrigins: config.allowedOrigins,
        configHash: config.configHash,
        idleShutdownMs: config.idleShutdownMs ?? 60_000,
        log,
        onIdleShutdown: shutdown,
        onShutdownRequest: shutdown,
      });
    }

    const startConfiguredTunnel = async (): Promise<PublicTunnelHandle | undefined> => {
      if (!hub) {
        return undefined;
      }
      if (config.publicProvider === "cloudflare") {
        const { startCloudflareQuickTunnel } = await import("../cloudflare/quickTunnel.js");
        return startCloudflareQuickTunnel(hub.port, log as Logger, config.cloudflaredPath);
      }
      if (config.ngrokAuthtoken) {
        const { startNgrokTunnel } = await import("../ngrok/tunnel.js");
        return startNgrokTunnel(
          hub.port,
          {
            authtoken: config.ngrokAuthtoken,
            staticDomain: config.ngrokStaticDomain,
            allowEphemeralFallback: config.ngrokAllowEphemeralFallback ?? false,
          },
          log as Logger,
        );
      }
      return undefined;
    };

    if (config.publicEnabled) {
      tunnel = await startConfiguredTunnel();
      if (tunnel) {
        let publicBaseUrl = tunnel.connectorUrl.replace(/\/mcp\/?$/, "");
        await hub.setPublicTunnelInfo({
          publicUrl: publicBaseUrl,
          publicProvider: config.publicProvider,
          staticDomain: config.ngrokStaticDomain,
          tunnelState: "connected",
        });

        let consecutiveFailures = 0;
        let restartAttempts = 0;
        let restarting = false;
        tunnelMonitor = setInterval(async () => {
          if (shuttingDown || restarting || !hub) {
            return;
          }
          try {
            const res = await fetch(`${publicBaseUrl}/healthz`, {
              signal: AbortSignal.timeout(5_000),
            });
            if (res.ok) {
              consecutiveFailures = 0;
              restartAttempts = 0;
              return;
            }
          } catch {
            // probe failed
          }
          consecutiveFailures++;
          if (consecutiveFailures < 2) {
            return;
          }
          if (restartAttempts >= 5) {
            await hub.setPublicTunnelInfo({
              publicUrl: undefined,
              publicProvider: config.publicProvider,
              staticDomain: config.ngrokStaticDomain,
              tunnelState: "error",
            });
            if (tunnelMonitor) {
              clearInterval(tunnelMonitor);
              tunnelMonitor = undefined;
            }
            return;
          }

          restarting = true;
          restartAttempts++;
          try {
            await hub.setPublicTunnelInfo({
              publicUrl: publicBaseUrl,
              publicProvider: config.publicProvider,
              staticDomain: config.ngrokStaticDomain,
              tunnelState: "reconnecting",
            });
            await tunnel?.stop().catch(() => undefined);
            tunnel = await startConfiguredTunnel();
            if (tunnel) {
              publicBaseUrl = tunnel.connectorUrl.replace(/\/mcp\/?$/, "");
              consecutiveFailures = 0;
              await hub.setPublicTunnelInfo({
                publicUrl: publicBaseUrl,
                publicProvider: config.publicProvider,
                staticDomain: config.ngrokStaticDomain,
                tunnelState: "connected",
              });
            }
          } catch (err) {
            log.warn(
              `Hub tunnel restart attempt ${restartAttempts} failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          } finally {
            restarting = false;
          }
        }, 30_000);
        tunnelMonitor.unref?.();
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(msg);
    try {
      const reg = await readHubRegistry(baseDir);
      await fs.writeFile(
        path.join(baseDir, "hub-last-error.txt"),
        `${new Date().toISOString()} ${msg}\n`,
        "utf8",
      );
      void reg;
    } catch {
      // ignore
    }
    await shutdown();
  }
}

async function main(): Promise<void> {
  const configPath = process.env.WORKSPACEMCP_HUB_CONFIG_PATH;
  if (!configPath) {
    return;
  }
  const raw = await fs.readFile(configPath, "utf8");
  const config = JSON.parse(raw) as HubDaemonConfig;
  await fs.unlink(configPath).catch(() => undefined);
  await runHubDaemon(config);
}

if (process.env.WORKSPACEMCP_HUB_CONFIG_PATH) {
  void main();
}
