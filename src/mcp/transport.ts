import type { IncomingMessage, ServerResponse } from "node:http";

export function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Malformed JSON body"));
      }
    });

    req.on("error", reject);
  });
}

export interface OriginCheckOptions {
  tunnelHost?: string;
  allowedOrigins?: string[];
}

/** Hosted chat UIs that legitimately call MCP; the auth token is still required for every request. */
const KNOWN_CHAT_HOSTS = [
  "chatgpt.com",
  "chat.openai.com",
  "gemini.google.com",
  "grok.com",
  "x.ai",
  "claude.ai",
  "kimi.com",
  "kimi.moonshot.cn",
];

export function isAllowedOrigin(req: IncomingMessage, options?: OriginCheckOptions): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host.endsWith(".localhost")
  ) {
    return true;
  }
  if (KNOWN_CHAT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    return true;
  }
  if (options?.tunnelHost) {
    const tunnelHost = options.tunnelHost.toLowerCase().replace(/:\d+$/, "");
    if (tunnelHost && host === tunnelHost) {
      return true;
    }
  }
  if (options?.allowedOrigins && options.allowedOrigins.length > 0) {
    for (const entry of options.allowedOrigins) {
      const trimmed = entry.trim().toLowerCase();
      if (!trimmed) {
        continue;
      }
      if (trimmed === origin.toLowerCase()) {
        return true;
      }
      try {
        const u = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
        if (u.hostname.toLowerCase() === host) {
          return true;
        }
      } catch {
        // ignore invalid entry
      }
    }
  }
  return false;
}

export function setCorsHeaders(
  res: ServerResponse,
  req?: IncomingMessage,
  options?: OriginCheckOptions,
): void {
  const origin = req?.headers.origin;
  if (origin && req && isAllowedOrigin(req, options)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Mcp-Session-Id, mcp-session-id, Authorization, X-WorkspaceMCP-Token, X-Localbridge-Token, X-Repobridge-Token, X-WorkspaceMCP-Session",
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Mcp-Session-Id, mcp-session-id, X-WorkspaceMCP-Session",
  );
}
