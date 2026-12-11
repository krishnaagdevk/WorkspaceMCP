import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  MCP_TOOL_DEFINITIONS,
  getToolAnnotations,
  isToolInProfile,
  selectDefaultProfileForClient,
} from "./toolDefinitions.js";

describe("MCP_TOOL_DEFINITIONS", () => {
  it("has unique tool names and complete boolean annotations", () => {
    const seen = new Set<string>();
    for (const tool of MCP_TOOL_DEFINITIONS) {
      assert.equal(seen.has(tool.name), false, `Duplicate tool definition: ${tool.name}`);
      seen.add(tool.name);

      const ann = getToolAnnotations(tool.name);
      assert.equal(typeof ann.readOnlyHint, "boolean", `${tool.name}.readOnlyHint`);
      assert.equal(typeof ann.destructiveHint, "boolean", `${tool.name}.destructiveHint`);
      assert.equal(typeof ann.idempotentHint, "boolean", `${tool.name}.idempotentHint`);
      assert.equal(typeof ann.openWorldHint, "boolean", `${tool.name}.openWorldHint`);
    }
  });

  it("matches every server.registerTool call across MCP tool files with annotations", () => {
    const files = ["src/mcp/tools.ts", "src/mcp/executionTools.ts", "src/mcp/lspTools.ts"];
    const registered = new Set<string>();
    const registerPattern = /server\.registerTool\(\s*"([a-z0-9_]+)"\s*,\s*\{([\s\S]*?)\}/g;

    for (const rel of files) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      let match: RegExpExecArray | null;
      while ((match = registerPattern.exec(content)) !== null) {
        const toolName = match[1];
        const configSnippet = match[2];
        assert.equal(registered.has(toolName), false, `Duplicate registerTool: ${toolName}`);
        registered.add(toolName);
        assert.match(
          configSnippet,
          new RegExp(`annotations:\\s*getToolAnnotations\\("${toolName}"\\)`),
          `${rel}: ${toolName} must pass annotations: getToolAnnotations("${toolName}")`,
        );
      }
    }

    const defined = new Set(MCP_TOOL_DEFINITIONS.map((t) => t.name));
    assert.deepEqual([...registered].sort(), [...defined].sort());
  });

  it("filters tools cleanly across lite, core, and full profiles", () => {
    const liteCount = MCP_TOOL_DEFINITIONS.filter((t) => isToolInProfile(t.name, "lite")).length;
    const coreCount = MCP_TOOL_DEFINITIONS.filter((t) => isToolInProfile(t.name, "core")).length;
    const fullCount = MCP_TOOL_DEFINITIONS.filter((t) => isToolInProfile(t.name, "full")).length;

    assert.ok(liteCount >= 12 && liteCount < coreCount);
    assert.ok(coreCount < fullCount);
    assert.equal(fullCount, MCP_TOOL_DEFINITIONS.length);
  });

  it("selects lite profile for Gemini/Kimi clients by default", () => {
    assert.equal(selectDefaultProfileForClient("gemini-cli"), "lite");
    assert.equal(selectDefaultProfileForClient("Kimi"), "lite");
    assert.equal(selectDefaultProfileForClient("Claude Desktop"), "core");
    assert.equal(selectDefaultProfileForClient("gemini-cli", "full"), "full");
  });
});
