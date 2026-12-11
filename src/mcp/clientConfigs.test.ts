import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAiSetupPrompt,
  buildClaudeCodeMcpConfig,
  buildClientMcpConfig,
  buildCodexMcpConfig,
  buildCursorMcpConfig,
  buildKimiCliMcpConfig,
  buildVsCodeMcpConfig,
} from "./clientConfigs.js";

describe("clientConfigs", () => {
  const url = "http://127.0.0.1:41234/mcp";
  const token = "local_tok_123";

  it("builds Claude Code .mcp.json config with type=http and Bearer header", () => {
    const parsed = JSON.parse(buildClaudeCodeMcpConfig({ endpointUrl: url, token }));
    assert.deepEqual(parsed, {
      mcpServers: {
        workspacemcp: {
          type: "http",
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    });
  });

  it("builds Cursor .cursor/mcp.json config and omits headers when token missing", () => {
    const withToken = JSON.parse(buildCursorMcpConfig({ endpointUrl: url, token }));
    assert.deepEqual(withToken, {
      mcpServers: {
        workspacemcp: {
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    });

    const withoutToken = JSON.parse(buildCursorMcpConfig({ endpointUrl: url }));
    assert.deepEqual(withoutToken, {
      mcpServers: {
        workspacemcp: { url },
      },
    });
  });

  it("builds VS Code .vscode/mcp.json config under servers key", () => {
    const parsed = JSON.parse(buildVsCodeMcpConfig({ endpointUrl: url, token }));
    assert.deepEqual(parsed, {
      servers: {
        workspacemcp: {
          type: "http",
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    });
  });

  it("builds Codex config.toml with and without token", () => {
    const withToken = buildCodexMcpConfig({ endpointUrl: url, token });
    assert.equal(
      withToken,
      [
        "[mcp_servers.workspacemcp]",
        `url = "${url}"`,
        "",
        "[mcp_servers.workspacemcp.http_headers]",
        `Authorization = "Bearer ${token}"`,
      ].join("\n")
    );

    const withoutToken = buildCodexMcpConfig({ endpointUrl: url });
    assert.equal(
      withoutToken,
      ["[mcp_servers.workspacemcp]", `url = "${url}"`].join("\n")
    );
  });

  it("builds Kimi CLI ~/.kimi/mcp.json config with httpUrl and Bearer header", () => {
    const parsed = JSON.parse(buildKimiCliMcpConfig({ endpointUrl: url, token }));
    assert.deepEqual(parsed, {
      mcpServers: {
        workspacemcp: {
          httpUrl: url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    });
  });

  it("dispatches all targets via buildClientMcpConfig", () => {
    for (const target of ["gemini", "claudeCode", "cursor", "vscode", "codex", "kimi"] as const) {
      const out = buildClientMcpConfig(target, { endpointUrl: url, token });
      assert.ok(out.includes(url));
      assert.ok(out.includes(token));
    }
  });

  it("builds starter prompt without any token or access_token", () => {
    const prompt = buildAiSetupPrompt({
      endpointUrl: "https://demo.ngrok-free.app/mcp",
      projectSlug: "app-1234",
      projectName: "MyApp",
      lockedProjectUrl: "https://demo.ngrok-free.app/p/app-1234/mcp",
      openProjects: [
        { slug: "app-1234", name: "MyApp", branch: "main", exposed: true },
        { slug: "hidden-5678", name: "Hidden", branch: "dev", exposed: false },
      ],
    });
    assert.ok(prompt.includes("https://demo.ngrok-free.app/mcp"));
    assert.equal(prompt.includes("local_"), false);
    assert.equal(prompt.includes("access_token"), false);
    assert.ok(prompt.includes("Never ask me for the token"));
    assert.ok(prompt.includes("list_projects"));
    assert.ok(prompt.includes("app-1234"));
    assert.equal(prompt.includes("hidden-5678"), false);
  });
});
