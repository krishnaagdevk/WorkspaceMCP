import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WIZARD_CLIENTS } from "./wizardState.js";
import {
  formatWizardSteps,
  profileUrl,
  sessionMatchesClient,
  usesOAuthSignIn,
  usesUrlToken,
} from "./wizardLogic.js";

describe("profileUrl", () => {
  it("adds, replaces and removes the profile segment", () => {
    assert.equal(
      profileUrl("https://a.ngrok-free.app/mcp", "lite"),
      "https://a.ngrok-free.app/mcp/lite",
    );
    assert.equal(
      profileUrl("https://a.ngrok-free.app/mcp/core", "lite"),
      "https://a.ngrok-free.app/mcp/lite",
    );
    assert.equal(
      profileUrl("https://a.ngrok-free.app/mcp/lite/", "full"),
      "https://a.ngrok-free.app/mcp",
    );
    assert.equal(profileUrl("http://127.0.0.1:3100/mcp", "core"), "http://127.0.0.1:3100/mcp/core");
  });

  it("keeps query parameters", () => {
    assert.equal(profileUrl("https://h/mcp?x=1", "lite"), "https://h/mcp/lite?x=1");
  });
});

describe("sessionMatchesClient", () => {
  it("matches by client name or token label, and any session for 'other'", () => {
    assert.ok(sessionMatchesClient("claude", { clientName: "claude-ai" }));
    assert.ok(sessionMatchesClient("grok", { tokenName: "Grok URL" }));
    assert.ok(sessionMatchesClient("chatgpt", { clientName: "openai-mcp" }));
    assert.ok(!sessionMatchesClient("kimi", { clientName: "claude-ai" }));
    assert.ok(sessionMatchesClient("other", {}));
  });
});

describe("client auth classification", () => {
  it("separates OAuth sign-in, URL-token, and local clients", () => {
    assert.ok(usesOAuthSignIn(WIZARD_CLIENTS.claude));
    assert.ok(usesOAuthSignIn(WIZARD_CLIENTS.chatgpt));
    assert.ok(usesUrlToken(WIZARD_CLIENTS.grok));
    assert.ok(usesUrlToken(WIZARD_CLIENTS.kimi));
    assert.ok(!usesOAuthSignIn(WIZARD_CLIENTS["gemini-cli"]));
    assert.ok(!usesUrlToken(WIZARD_CLIENTS["gemini-cli"]));
  });

  it("formats numbered steps with the address", () => {
    const text = formatWizardSteps(WIZARD_CLIENTS.claude, "https://x/mcp/core");
    assert.match(text, /^1\. /);
    assert.match(text, /Address: https:\/\/x\/mcp\/core$/);
  });
});
