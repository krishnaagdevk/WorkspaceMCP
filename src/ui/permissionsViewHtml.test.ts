import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOL_DEFINITIONS } from "../security/toolPermissions.js";
import { renderPermissionsScreenBody } from "./permissionsViewHtml.js";

test("LB-P3-T07: renders every tool in MCP_TOOL_DEFINITIONS with native radio inputs and Always asks for never-auto tools", () => {
  const html = renderPermissionsScreenBody({});
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.ok(html.includes(tool.name), `Missing tool in permissions view: ${tool.name}`);
  }
  assert.ok(html.includes("Always asks"));
  assert.ok(!html.includes('data-tool="delete_file" data-level="always_allow"'));
  assert.ok(html.includes("<fieldset"));
  assert.ok(html.includes('type="radio"'));
});
