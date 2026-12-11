import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import {
  buildKimiPluginArchive,
  buildKimiPluginFiles,
  buildKimiPluginManifest,
} from "./kimiPlugin.js";

/** Minimal ZIP reader to verify generated `.kplugin` archives in unit tests. */
function readZipEntries(buf: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;

  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compressedSize;

    const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const payload = buf.subarray(dataStart, dataEnd);
    const content =
      method === 8 ? inflateRawSync(payload).toString("utf8") : payload.toString("utf8");
    result[name] = content;

    offset = dataEnd;
  }

  return result;
}

describe("kimiPlugin", () => {
  const endpointUrl = "https://example.ngrok-free.app/mcp";
  const token = "local_kimi_tok_123";

  it("embeds access_token in manifest URL when authMode is token", () => {
    const manifest = buildKimiPluginManifest({ endpointUrl, token, authMode: "token" });
    const mcpServers = manifest.mcpServers as Record<string, { url: string }>;
    assert.equal(mcpServers.workspacemcp.url, `${endpointUrl}?access_token=${token}`);
  });

  it("uses bare endpoint URL when authMode is oauth", () => {
    const manifest = buildKimiPluginManifest({ endpointUrl, token, authMode: "oauth" });
    const mcpServers = manifest.mcpServers as Record<string, { url: string }>;
    assert.equal(mcpServers.workspacemcp.url, endpointUrl);
  });

  it("packs all required plugin files into a valid .kplugin zip archive", () => {
    const files = buildKimiPluginFiles({ endpointUrl, token, authMode: "token" });
    const archive = buildKimiPluginArchive({ endpointUrl, token, authMode: "token" });

    assert.equal(archive.readUInt32LE(0), 0x04034b50);
    const extracted = readZipEntries(archive);
    assert.deepEqual(Object.keys(extracted).sort(), Object.keys(files).sort());

    const parsedManifest = JSON.parse(extracted["kimi.plugin.json"]);
    assert.equal(parsedManifest.name, "vscode-workspacemcp");
    assert.equal(parsedManifest.interface.defaultLocale, "en-US");
    assert.equal(
      parsedManifest.mcpServers.workspacemcp.url,
      `${endpointUrl}?access_token=${token}`,
    );

    const parsedLocale = JSON.parse(extracted["locales/zh-CN.json"]);
    assert.ok(parsedLocale.displayName);
    assert.ok(
      extracted["skills/workspacemcp-workspace/SKILL.md"].includes("name: workspacemcp-workspace"),
    );
  });
});
