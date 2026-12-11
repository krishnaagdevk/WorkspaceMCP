import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  appendTokenToMcpUrl,
  AuthenticationManager,
  extractAuthTokenFromHeaders,
  extractAuthTokenFromQuery,
} from "./authenticationManager.js";

describe("extractAuthTokenFromHeaders", () => {
  it("reads Bearer token", () => {
    const token = extractAuthTokenFromHeaders({ authorization: "Bearer local_abc" });
    assert.equal(token, "local_abc");
  });

  it("reads custom header", () => {
    const token = extractAuthTokenFromHeaders({ "x-workspacemcp-token": "local_xyz" });
    assert.equal(token, "local_xyz");
  });

  it("reads access_token query param", () => {
    const url = new URL("https://example.ngrok-free.app/mcp?access_token=local_abc");
    assert.equal(extractAuthTokenFromQuery(url), "local_abc");
  });

  it("appends token to MCP URL", () => {
    const out = appendTokenToMcpUrl("https://host/mcp", "local_t");
    assert.ok(out.includes("access_token=local_t"));
  });

  it("supports per-client named tokens alongside the default token", async () => {
    const map = new Map<string, string>();
    const secrets = {
      get: async (k: string) => map.get(k),
      store: async (k: string, v: string) => {
        map.set(k, v);
      },
      delete: async (k: string) => {
        map.delete(k);
      },
    } as never;

    const auth = new AuthenticationManager(secrets);
    const mainToken = await auth.ensureToken();
    const claudeToken = await auth.createNamedToken("Claude");
    const geminiToken = await auth.createNamedToken("Gemini");

    assert.equal(await auth.validateToken(mainToken), true);
    assert.equal(await auth.validateToken(claudeToken.token), true);
    assert.equal(await auth.validateToken(geminiToken.token), true);

    assert.deepEqual(await auth.resolveTokenIdentity(mainToken), {
      valid: true,
      isPrimary: true,
      scope: "full",
    });
    assert.deepEqual(await auth.resolveTokenIdentity(claudeToken.token), {
      valid: true,
      tokenName: "Claude",
      tokenId: claudeToken.id,
      scope: "full",
      isPrimary: false,
    });
    assert.deepEqual(await auth.resolveTokenIdentity("bad-token"), { valid: false });

    assert.equal(await auth.revokeNamedToken(claudeToken.id), true);
    assert.equal(await auth.validateToken(claudeToken.token), false);
    assert.equal(await auth.validateToken(mainToken), true);
    assert.equal(await auth.validateToken(geminiToken.token), true);
    assert.equal((await auth.listNamedTokens()).length, 1);
  });

  it("updates token metadata and reads back its value", async () => {
    const map = new Map<string, string>();
    const secrets = {
      get: async (k: string) => map.get(k),
      store: async (k: string, v: string) => {
        map.set(k, v);
      },
      delete: async (k: string) => {
        map.delete(k);
      },
    } as never;
    const auth = new AuthenticationManager(secrets);
    const rec = await auth.createNamedToken("Kimi", { expiresAt: "2099-01-01T00:00:00.000Z" });
    assert.equal(await auth.getNamedTokenValue(rec.id), rec.token);

    assert.equal(
      await auth.updateNamedToken(rec.id, {
        name: "Kimi Chat",
        scope: "read",
        profile: "lite",
        expiresAt: null,
      }),
      true,
    );
    const [summary] = await auth.listNamedTokens();
    assert.equal(summary.name, "Kimi Chat");
    assert.equal(summary.scope, "read");
    assert.equal(summary.profile, "lite");
    assert.equal(summary.expiresAt, undefined);
    assert.equal((await auth.resolveTokenIdentity(rec.token)).scope, "read");
    assert.equal(await auth.updateNamedToken("missing", { name: "x" }), false);
  });
});
