import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { createHash } from "node:crypto";
import { McpOAuthHandler } from "./oauthServer.js";
import { AuthenticationManager } from "./authenticationManager.js";
import type { Logger } from "../logger.js";

function createFakeAuth(expectedToken = "local_test_token_123"): AuthenticationManager {
  const store = new Map<string, string>([["workspacemcp.mcp.authToken", expectedToken]]);
  const secrets = {
    async get(key: string) {
      return store.get(key);
    },
    async store(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as never;
  return new AuthenticationManager(secrets);
}

const noopLog: Logger = {
  info() {},
  warn() {},
  error() {},
  show() {},
  dispose() {},
} as unknown as Logger;

async function withOAuthServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const oauth = new McpOAuthHandler({
    auth: createFakeAuth(),
    requireAuth: true,
    log: noopLog,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await oauth.handleRequest(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end("Not Found");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

describe("McpOAuthHandler", () => {
  it("serves RFC 9728 protected resource and RFC 8414 authorization server metadata using forwarded origin", async () => {
    await withOAuthServer(async (baseUrl) => {
      const prRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "demo.ngrok-free.app",
        },
      });
      assert.equal(prRes.status, 200);
      const pr = (await prRes.json()) as { resource: string; authorization_servers: string[] };
      assert.equal(pr.resource, "https://demo.ngrok-free.app/mcp");
      assert.deepEqual(pr.authorization_servers, ["https://demo.ngrok-free.app"]);

      const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "demo.ngrok-free.app",
        },
      });
      assert.equal(asRes.status, 200);
      const as = (await asRes.json()) as {
        authorization_endpoint: string;
        token_endpoint: string;
        registration_endpoint: string;
      };
      assert.equal(as.authorization_endpoint, "https://demo.ngrok-free.app/oauth/authorize");
      assert.equal(as.token_endpoint, "https://demo.ngrok-free.app/oauth/token");
      assert.equal(as.registration_endpoint, "https://demo.ngrok-free.app/oauth/register");
    });
  });

  it("completes dynamic client registration, PKCE authorization, token exchange, and refresh", async () => {
    await withOAuthServer(async (baseUrl) => {
      const redirectUri = "https://gemini.google.com/oauth/callback";
      const regRes = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Gemini",
          redirect_uris: [redirectUri],
        }),
      });
      assert.equal(regRes.status, 201);
      const reg = (await regRes.json()) as { client_id: string; client_secret: string };
      assert(reg.client_id.startsWith("lb_client_"));

      const verifier = "test-pkce-verifier-string-1234567890";
      const challenge = createHash("sha256").update(verifier).digest("base64url");

      const authGet = await fetch(
        `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=xyz&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      );
      assert.equal(authGet.status, 200);
      const html = await authGet.text();
      assert(html.includes("Authorize WorkspaceMCP"));
      assert(html.includes('id="toggle-token"'), "token field has a show/hide toggle");
      assert(html.includes("formnovalidate"), "Deny must work without entering a token");

      const badPost = await fetch(`${baseUrl}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          action: "authorize",
          client_id: reg.client_id,
          redirect_uri: redirectUri,
          state: "xyz",
          code_challenge: challenge,
          code_challenge_method: "S256",
          token: "wrong_token",
        }),
        redirect: "manual",
      });
      assert.equal(badPost.status, 403);

      const goodPost = await fetch(`${baseUrl}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          action: "authorize",
          client_id: reg.client_id,
          redirect_uri: redirectUri,
          state: "xyz",
          code_challenge: challenge,
          code_challenge_method: "S256",
          token: "local_test_token_123",
        }),
        redirect: "manual",
      });
      assert.equal(goodPost.status, 302);
      const location = goodPost.headers.get("location");
      assert(location);
      const callbackUrl = new URL(location);
      const code = callbackUrl.searchParams.get("code");
      assert(code);
      assert.equal(callbackUrl.searchParams.get("state"), "xyz");

      const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: reg.client_id,
          code_verifier: verifier,
        }),
      });
      assert.equal(tokenRes.status, 200);
      const tokens = (await tokenRes.json()) as {
        access_token: string;
        token_type: string;
        refresh_token: string;
      };
      assert.notEqual(tokens.access_token, "local_test_token_123");
      assert(tokens.access_token.startsWith("local_oauth_"));
      assert.equal(tokens.token_type, "Bearer");
      assert(tokens.refresh_token.startsWith("lb_refresh_"));

      const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
        }),
      });
      assert.equal(refreshRes.status, 200);
      const refreshed = (await refreshRes.json()) as {
        access_token: string;
        refresh_token: string;
      };
      assert.notEqual(refreshed.access_token, "local_test_token_123");
      assert.notEqual(refreshed.access_token, tokens.access_token);
      assert(refreshed.access_token.startsWith("local_oauth_"));
      assert.notEqual(refreshed.refresh_token, tokens.refresh_token);

      const wrongClient = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshed.refresh_token,
          client_id: "lb_client_someone_else",
        }),
      });
      assert.equal(wrongClient.status, 400);
    });
  });

  it("rejects mismatched PKCE code_verifier, missing PKCE, and unregistered redirect_uri", async () => {
    await withOAuthServer(async (baseUrl) => {
      const redirectUri = "https://gemini.google.com/oauth/callback";
      const regRes = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Gemini",
          redirect_uris: [redirectUri],
        }),
      });
      const reg = (await regRes.json()) as { client_id: string };

      // Unregistered redirect_uri -> 400
      const badRedirect = await fetch(
        `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=abc&code_challenge_method=S256`,
      );
      assert.equal(badRedirect.status, 400);

      // Missing PKCE -> 400
      const missingPkce = await fetch(
        `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      );
      assert.equal(missingPkce.status, 400);

      const challenge = createHash("sha256").update("correct-verifier").digest("base64url");

      const authRes = await fetch(`${baseUrl}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          action: "authorize",
          client_id: reg.client_id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          token: "local_test_token_123",
        }),
        redirect: "manual",
      });
      const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;

      const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: reg.client_id,
          code_verifier: "wrong-verifier",
        }),
      });
      assert.equal(tokenRes.status, 400);
    });
  });
});
