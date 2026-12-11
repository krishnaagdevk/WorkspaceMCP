import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { startHubServer } from "./hubServer.js";
import { hashAuthToken, readHubRegistry } from "./registry.js";
import { startNgrokTunnel } from "../ngrok/tunnel.js";
import type { Logger } from "../logger.js";

async function startMockWindowServer(label: string): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/oauth/authorize") {
      res.writeHead(302, {
        Location: "https://chatgpt.com/connector_platform_oauth_redirect?code=test_code&state=s1",
      });
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        window: label,
        url: req.url,
        hubSecretSeen: Boolean(req.headers["x-workspacemcp-hub-secret"]),
        body: Buffer.concat(chunks).toString("utf8"),
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    port: addr.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("WorkspaceMCP Hub Server", () => {
  it("routes single /mcp by JSON-RPC project arg, enforces auth, handles locked /p/<slug>/mcp, and prunes dead windows", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-hub-test-"));
    const winA = await startMockWindowServer("window-a");
    const winB = await startMockWindowServer("window-b");
    const winHidden = await startMockWindowServer("window-hidden");
    const sharedToken = "local_shared_secret_token";
    const tokenA = "local_project_a_only";
    const tokenB = "local_project_b_only";
    const hub = await startHubServer({
      port: 0,
      hubSecret: "hub-secret-1234567890",
      baseDir: tmpDir,
      requireAuth: true,
      sharedTokenHash: hashAuthToken(sharedToken),
      idleShutdownMs: 0,
      healthIntervalMs: 0,
    });

    try {
      const register = async (
        slug: string,
        name: string,
        port: number,
        token: string,
        exposed = true,
      ) => {
        const res = await fetch(`http://127.0.0.1:${hub.port}/_hub/register`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-WorkspaceMCP-Hub-Secret": hub.hubSecret,
          },
          body: JSON.stringify({
            slug,
            name,
            folder: name,
            port,
            pid: process.pid,
            exposed,
            tokenHash: hashAuthToken(token),
          }),
        });
        assert.equal(res.status, 200);
      };

      await register("app-1111", "Frontend", winA.port, tokenA, true);
      await register("app-2222", "Backend", winB.port, tokenB, true);
      await register("hidden-9999", "Hidden", winHidden.port, tokenA, false);

      // Registry never contains tokens
      const regRaw = await fs.readFile(path.join(tmpDir, "hub-registry.json"), "utf8");
      assert.equal(regRaw.includes(sharedToken), false);
      assert.equal(regRaw.includes(tokenA), false);

      // Unauthenticated -> 401 with WWW-Authenticate and zero project names/counts
      const unauth = await fetch(`http://127.0.0.1:${hub.port}/mcp`, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(unauth.status, 401);
      const unauthText = await unauth.text();
      assert.equal(unauthText.includes("app-1111"), false);
      assert.match(
        unauth.headers.get("www-authenticate") ?? "",
        /\.well-known\/oauth-protected-resource/,
      );

      // Invalid JSON -> -32700 parse error
      const badJson = await fetch(`http://127.0.0.1:${hub.port}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${sharedToken}` },
        body: "{bad",
      });
      assert.equal(badJson.status, 400);
      const badJsonBody = (await badJson.json()) as { error: { code: number } };
      assert.equal(badJsonBody.error.code, -32700);

      // Single /mcp without project when 2 windows are open -> PROJECT_REQUIRED
      const reqProj = await fetch(`http://127.0.0.1:${hub.port}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${sharedToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "read_file", arguments: { path: "README.md" } },
        }),
      });
      assert.equal(reqProj.status, 200);
      const reqProjBody = (await reqProj.json()) as { error: { data: { code: string } } };
      assert.equal(reqProjBody.error.data.code, "PROJECT_REQUIRED");

      // Hidden project -> PROJECT_NOT_FOUND
      const hiddenRes = await fetch(`http://127.0.0.1:${hub.port}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${sharedToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "read_file", arguments: { project: "hidden-9999", path: "a.ts" } },
        }),
      });
      const hiddenBody = (await hiddenRes.json()) as { error: { data: { code: string } } };
      assert.equal(hiddenBody.error.data.code, "PROJECT_NOT_FOUND");

      // Parallel calls on single /mcp routed to A and B simultaneously
      const [resA, resB] = await Promise.all([
        fetch(`http://127.0.0.1:${hub.port}/mcp`, {
          method: "POST",
          headers: { Authorization: `Bearer ${sharedToken}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "read_file", arguments: { project: "app-1111", path: "a.ts" } },
          }),
        }),
        fetch(`http://127.0.0.1:${hub.port}/mcp`, {
          method: "POST",
          headers: { Authorization: `Bearer ${sharedToken}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "read_file", arguments: { project: "Backend", path: "b.ts" } },
          }),
        }),
      ]);
      const bodyA = (await resA.json()) as { window: string; hubSecretSeen: boolean };
      const bodyB = (await resB.json()) as { window: string; hubSecretSeen: boolean };
      assert.equal(bodyA.window, "window-a");
      assert.equal(bodyB.window, "window-b");
      assert.equal(bodyA.hubSecretSeen, true);

      // Legacy locked /p/<slug>/mcp enforces wrong-project token -> 401 and mismatch arg -> PROJECT_MISMATCH
      const wrongProjToken = await fetch(`http://127.0.0.1:${hub.port}/p/app-2222/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list" }),
      });
      assert.equal(wrongProjToken.status, 401);

      const lockedMismatch = await fetch(`http://127.0.0.1:${hub.port}/p/app-1111/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "read_file", arguments: { project: "app-2222" } },
        }),
      });
      const mismatchBody = (await lockedMismatch.json()) as { error: { data: { code: string } } };
      assert.equal(mismatchBody.error.data.code, "PROJECT_MISMATCH");

      // OAuth discovery & 302 redirect preservation (including Expect: 100-continue hop-by-hop header)
      const oauthRes = await fetch(
        `http://127.0.0.1:${hub.port}/.well-known/oauth-protected-resource/p/app-1111/mcp`,
      );
      assert.equal(oauthRes.status, 200);
      const authRedirectRes = await new Promise<{ status: number; location?: string }>(
        (resolve, reject) => {
          const req = http.request(
            `http://127.0.0.1:${hub.port}/oauth/authorize`,
            {
              method: "POST",
              headers: {
                Expect: "100-continue",
                Connection: "keep-alive",
                "Content-Length": "10",
              },
            },
            (res) => {
              res.resume();
              resolve({
                status: res.statusCode ?? 0,
                location: Array.isArray(res.headers.location)
                  ? res.headers.location[0]
                  : res.headers.location,
              });
            },
          );
          req.on("error", reject);
          req.end("token=test");
        },
      );
      assert.equal(authRedirectRes.status, 302);
      assert.equal(
        authRedirectRes.location,
        "https://chatgpt.com/connector_platform_oauth_redirect?code=test_code&state=s1",
      );

      // Window closed mid-request -> 503 PROJECT_UNAVAILABLE and pruned from registry
      await winA.close();
      const closedRes = await fetch(`http://127.0.0.1:${hub.port}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${sharedToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "read_file", arguments: { project: "app-1111" } },
        }),
      });
      assert.equal(closedRes.status, 503);
      const reg = await readHubRegistry(tmpDir);
      assert.equal(reg.windows["app-1111"], undefined);
      assert.ok(reg.windows["app-2222"]);
    } finally {
      await hub.stop();
      await winA.close().catch(() => undefined);
      await winB.close().catch(() => undefined);
      await winHidden.close().catch(() => undefined);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not silently fall back to ephemeral ngrok URL when staticDomain is requested without opt-in", async () => {
    const noopLog = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    } as unknown as Logger;
    await assert.rejects(
      () =>
        startNgrokTunnel(
          12345,
          {
            authtoken: "invalid_test_token",
            staticDomain: "unit-test.ngrok-free.app",
            allowEphemeralFallback: false,
          },
          noopLog,
        ),
      /allowEphemeralFallback|authentication failed/i,
    );
  });
});
