import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildGeminiCliMcpConfig } from "./geminiConfig.js";
import { buildGeminiMdTemplate } from "./clientConfigs.js";

describe("buildGeminiCliMcpConfig", () => {
  it("includes httpUrl, timeout, and Authorization Bearer header when token is provided", () => {
    const raw = buildGeminiCliMcpConfig({
      endpointUrl: "http://127.0.0.1:41234/mcp",
      token: "local_abc123",
    });
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed, {
      mcpServers: {
        workspacemcp: {
          httpUrl: "http://127.0.0.1:41234/mcp",
          timeout: 120_000,
          headers: {
            Authorization: "Bearer local_abc123",
          },
        },
      },
    });
  });

  it("omits headers when no token is provided and supports trust and includeToolsProfile", () => {
    const raw = buildGeminiCliMcpConfig({
      endpointUrl: "http://127.0.0.1:41234/mcp",
      trust: true,
      includeToolsProfile: "lite",
    });
    const parsed = JSON.parse(raw);
    const entry = parsed.mcpServers.workspacemcp;
    assert.equal(entry.httpUrl, "http://127.0.0.1:41234/mcp");
    assert.equal(entry.timeout, 120_000);
    assert.equal(entry.trust, true);
    assert.equal(entry.headers, undefined);
    assert.ok(Array.isArray(entry.includeTools));
    assert.ok(entry.includeTools.includes("read_files"));
    assert.ok(!entry.includeTools.includes("git_blame"));
  });

  it("generates GEMINI.md template with batching rules", () => {
    const md = buildGeminiMdTemplate();
    assert.match(md, /read_files/);
    assert.match(md, /edit_file/);
    assert.match(md, /start_process/);
  });
});
