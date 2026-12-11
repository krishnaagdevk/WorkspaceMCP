import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceWizardStep,
  createInitialWizardState,
  markWizardTimedOut,
  markWizardVerified,
  selectWizardClient,
  WIZARD_CLIENTS,
} from "./wizardState.js";

test("LB-P3-T01: all 7 client paths exist with valid defaults and state transitions", () => {
  const ids = ["claude", "gemini-web", "gemini-cli", "chatgpt", "grok", "kimi", "other"] as const;
  for (const id of ids) {
    assert.ok(WIZARD_CLIENTS[id], `Missing client spec: ${id}`);
    assert.ok(WIZARD_CLIENTS[id].steps.length >= 3);
  }

  let state = createInitialWizardState("claude");
  assert.equal(state.step, "client");
  state = selectWizardClient(state, "gemini-cli");
  assert.equal(state.reachability, "local");
  assert.equal(WIZARD_CLIENTS[state.clientId].defaultProfile, "lite");
  state = advanceWizardStep(state, "verify");
  assert.equal(state.verifyStatus, "waiting");
  state = markWizardTimedOut(state);
  assert.equal(state.verifyStatus, "timeout");
  state = markWizardVerified(state, 15);
  assert.equal(state.verifyStatus, "connected");
  assert.equal(state.connectedToolCount, 15);
  assert.equal(state.step, "done");
});
