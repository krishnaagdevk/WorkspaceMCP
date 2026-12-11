import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clearLiteralSecrets, redactSecrets, registerLiteralSecret } from "./outputRedaction.js";

describe("outputRedaction", () => {
  it("redacts modern secret formats and leaves normal code intact", () => {
    const samples = [
      ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-"),
      ["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-"),
      "AIza" + "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGt5xA",
      "github_" + "pat_11AAAAAA00000000000000_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      "sk_" + "live_51N" + "0".repeat(22),
      "local_" + "abcdefghijklmnopqrstuvwxyz1234",
      "STRIPE_KEY=" + "sk_" + "test_1234567890abcdef1234",
      "postgres://admin:supersecret@db.example.com:5432/app",
    ];

    for (const s of samples) {
      const out = redactSecrets(s);
      assert.match(out, /\[REDACTED/, `Did not redact: ${s}`);
    }

    const code = "const apiKey: string = process.env.STRIPE_KEY ?? '';";
    assert.equal(redactSecrets(code), code);
  });

  it("redacts registered literal secrets", () => {
    clearLiteralSecrets();
    registerLiteralSecret("my_live_workspacemcp_secret_value_123");
    const out = redactSecrets("token is my_live_workspacemcp_secret_value_123 here");
    assert.equal(out, "token is [REDACTED] here");
    clearLiteralSecrets();
  });
});
