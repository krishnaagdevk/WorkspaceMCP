import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_WORKSPACEMCP_ERROR_CODES,
  WorkspaceMCPError,
  nextStepForCode,
  toWorkspaceMCPError,
  toolErrorFromWorkspaceMCP,
} from "./errors.js";

test("LB-P2-T01: every WorkspaceMCPErrorCode has a non-empty next_step without mentioning Turbo", () => {
  for (const code of ALL_WORKSPACEMCP_ERROR_CODES) {
    const step = nextStepForCode(code);
    assert.ok(step && step.trim().length > 0, `Missing next_step for ${code}`);
    assert.ok(!/turbo/i.test(step), `next_step for ${code} must not mention Turbo`);
  }
});

test("LB-P2-T01: toolErrorFromWorkspaceMCP returns text + JSON envelope + structuredContent", () => {
  const err = new WorkspaceMCPError("USER_PERMISSION_DENIED", "User clicked Deny");
  const res = toolErrorFromWorkspaceMCP(err);
  assert.equal(res.isError, true);
  assert.equal(res.content.length, 2);
  assert.ok(res.content[0]!.text.includes("[USER_PERMISSION_DENIED]"));
  assert.ok(!/turbo/i.test(res.content[0]!.text));
  const parsed = JSON.parse(res.content[1]!.text);
  assert.equal(parsed.error.code, "USER_PERMISSION_DENIED");
  assert.equal(parsed.error.retryable, false);
  assert.ok(parsed.error.next_step.includes("The user declined"));
  assert.deepEqual(res.structuredContent, parsed);
});

test("LB-P2-T01: toWorkspaceMCPError converts plain Error into coded WorkspaceMCPError", () => {
  const coded = toWorkspaceMCPError(new Error("Invalid URL."));
  assert.equal(coded.code, "INVALID_ARGUMENT");
  const unknown = toWorkspaceMCPError(new Error("Something unexpected"));
  assert.equal(unknown.code, "OPERATION_NOT_SUPPORTED");
});
