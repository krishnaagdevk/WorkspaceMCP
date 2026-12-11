import * as http from "node:http";
import * as https from "node:https";
import type { ExecutionLimits } from "../config/executionLimitsDefaults.js";
import { redactSecrets, truncateUtf8 } from "./outputRedaction.js";

const BLOCKED_HOSTS = new Set(["metadata.google.internal", "169.254.169.254"]);

export interface HttpRequestInput {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | null;
  timeoutMs: number;
}

export interface HttpRequestResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  durationMs: number;
  truncated: boolean;
  error: string | null;
}

export const DEFAULT_ALLOWED_LOCAL_PORTS: Array<number | string> = [
  "3000-3999",
  "4000-4999",
  "5000-5999",
  "8000-8999",
];

const ALWAYS_BLOCKED_PORTS = new Set([22, 2375, 2376]);

export interface PortRange {
  min: number;
  max: number;
}

export function parsePortRanges(entries: ReadonlyArray<number | string>): PortRange[] {
  const ranges: PortRange[] = [];
  for (const entry of entries) {
    if (typeof entry === "number" && Number.isInteger(entry) && entry > 0 && entry <= 65535) {
      ranges.push({ min: entry, max: entry });
      continue;
    }
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      const single = trimmed.match(/^(\d+)$/);
      if (single) {
        const p = Number.parseInt(single[1], 10);
        if (p > 0 && p <= 65535) {
          ranges.push({ min: p, max: p });
        }
        continue;
      }
      const range = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
      if (range) {
        const a = Number.parseInt(range[1], 10);
        const b = Number.parseInt(range[2], 10);
        if (a > 0 && b <= 65535 && a <= b) {
          ranges.push({ min: a, max: b });
        }
      }
    }
  }
  return ranges;
}

export function resolveUrlPort(url: URL): number {
  if (url.port) {
    return Number.parseInt(url.port, 10);
  }
  return url.protocol === "https:" ? 443 : 80;
}

export function classifyLocalPort(
  port: number,
  opts: {
    allowedEntries?: ReadonlyArray<number | string>;
    processPorts?: ReadonlyArray<number>;
    blockedPorts?: ReadonlyArray<number>;
  } = {},
): "blocked" | "allowed" | "prompt" {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return "blocked";
  }
  if (ALWAYS_BLOCKED_PORTS.has(port) || opts.blockedPorts?.includes(port)) {
    return "blocked";
  }
  if (opts.processPorts?.includes(port)) {
    return "allowed";
  }
  const ranges = parsePortRanges(opts.allowedEntries ?? DEFAULT_ALLOWED_LOCAL_PORTS);
  if (ranges.some((r) => port >= r.min && port <= r.max)) {
    return "allowed";
  }
  return "prompt";
}

export function validateLocalHttpUrl(urlString: string): URL {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    throw new Error("Invalid URL.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs are supported.");
  }

  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host)) {
    throw new Error("Destination is not allowed.");
  }

  const allowed =
    host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");

  if (!allowed) {
    throw new Error("Only localhost URLs are allowed.");
  }

  return url;
}

export async function httpRequestLocal(
  input: HttpRequestInput,
  limits: ExecutionLimits,
): Promise<HttpRequestResult> {
  const url = validateLocalHttpUrl(input.url);
  const method = input.method.toUpperCase();
  const started = Date.now();

  const safeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    const lower = k.toLowerCase();
    if (
      lower === "authorization" ||
      lower === "cookie" ||
      lower === "set-cookie" ||
      lower.startsWith("x-workspacemcp-") ||
      lower.startsWith("x-repobridge-")
    ) {
      continue;
    }
    safeHeaders[k] = v;
  }

  return new Promise((resolveResult) => {
    let settled = false;
    // Total deadline: http `timeout` is idle-socket only, so a streaming endpoint (SSE/HMR) would hang forever.
    const deadline = setTimeout(() => {
      req.destroy();
      resolve({
        status: 0,
        headers: {},
        body: "",
        durationMs: Date.now() - started,
        truncated: false,
        error: "Request timed out.",
      });
    }, input.timeoutMs);
    const resolve = (r: HttpRequestResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      resolveResult(r);
    };
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      {
        method,
        headers: safeHeaders,
        timeout: input.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let capped = false;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= limits.maxHttpResponseBytes * 2) {
            chunks.push(chunk);
          } else if (!capped) {
            capped = true;
            res.destroy(); // stop downloading unbounded bodies
          }
        });
        const finishResponse = (): void => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const truncatedResult = truncateUtf8(redactSecrets(raw), limits.maxHttpResponseBytes);
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            const lower = k.toLowerCase();
            if (lower === "set-cookie" || lower === "authorization") {
              headers[k] = "[REDACTED]";
            } else if (typeof v === "string") {
              headers[k] = v;
            } else if (Array.isArray(v)) {
              headers[k] = v.join(", ");
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers,
            body: truncatedResult.text,
            durationMs: Date.now() - started,
            truncated: truncatedResult.truncated,
            error: null,
          });
        };
        res.on("close", () => {
          if (!capped) {
            return;
          }
          finishResponse();
        });
        res.on("end", finishResponse);
      },
    );

    req.on("timeout", () => {
      req.destroy();
      resolve({
        status: 0,
        headers: {},
        body: "",
        durationMs: Date.now() - started,
        truncated: false,
        error: "Request timed out.",
      });
    });

    req.on("error", (err) => {
      resolve({
        status: 0,
        headers: {},
        body: "",
        durationMs: Date.now() - started,
        truncated: false,
        error: err.message,
      });
    });

    if (input.body) {
      req.write(input.body);
    }
    req.end();
  });
}

export async function waitForLocalServer(
  options: {
    url: string;
    timeoutMs?: number;
    intervalMs?: number;
    expectedStatus?: number[];
  },
  limits: ExecutionLimits,
): Promise<{
  ready: boolean;
  url: string;
  status?: number;
  elapsedMs: number;
  lastError?: string;
}> {
  validateLocalHttpUrl(options.url);
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 15_000, 100), 120_000);
  const intervalMs = Math.min(Math.max(options.intervalMs ?? 250, 50), 5_000);
  const started = Date.now();
  let lastError: string | undefined;

  while (true) {
    const remaining = timeoutMs - (Date.now() - started);
    const probeTimeout = Math.max(Math.min(2_000, remaining), 100);
    const res = await httpRequestLocal(
      { method: "GET", url: options.url, timeoutMs: probeTimeout },
      limits,
    );

    if (!res.error && res.status > 0) {
      const okStatus = options.expectedStatus?.length
        ? options.expectedStatus.includes(res.status)
        : res.status < 500;
      if (okStatus) {
        return {
          ready: true,
          url: options.url,
          status: res.status,
          elapsedMs: Date.now() - started,
        };
      }
      lastError = `HTTP ${res.status}`;
    } else if (res.error) {
      lastError = res.error;
    }

    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) {
      return {
        ready: false,
        url: options.url,
        elapsedMs: elapsed,
        lastError,
      };
    }

    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, timeoutMs - elapsed)));
  }
}
