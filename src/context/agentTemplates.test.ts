import test from "node:test";
import assert from "node:assert/strict";
import { listAgentTemplates } from "./agentTemplates.js";
import {
  isToolInProfile,
  MCP_TOOL_DEFINITIONS,
  selectDefaultProfileForClient,
} from "../mcp/toolDefinitions.js";

const ALL_TOOL_NAMES = new Set(MCP_TOOL_DEFINITIONS.map((t) => t.name));

test("LB-P2-T07: each client template is < 1500 chars, has no tokens/URLs, and names only tools in its default profile", () => {
  const templates = listAgentTemplates();
  assert.equal(templates.length, 5);

  for (const tpl of templates) {
    assert.ok(
      tpl.instructions.length <= 1500,
      `Template ${tpl.id} too long: ${tpl.instructions.length}`,
    );
    assert.ok(!/https?:\/\//i.test(tpl.instructions), `Template ${tpl.id} must not contain URLs`);
    assert.ok(!/local_/i.test(tpl.instructions), `Template ${tpl.id} must not contain tokens`);

    const profile = selectDefaultProfileForClient(tpl.id);
    const backticked = [...tpl.instructions.matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]!);
    assert.ok(backticked.length > 0, `Template ${tpl.id} should reference tools`);
    for (const candidate of backticked) {
      if (ALL_TOOL_NAMES.has(candidate)) {
        assert.ok(
          isToolInProfile(candidate, profile),
          `Template ${tpl.id} (profile=${profile}) names tool '${candidate}' not in its default profile`,
        );
      }
    }
  }
});
