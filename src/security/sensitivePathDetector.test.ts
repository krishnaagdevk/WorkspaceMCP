import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateSensitivePath,
  isSensitivePath,
  normalizeForSensitiveMatch,
} from "./sensitivePathDetector.js";

describe("sensitivePathDetector", () => {
  it("normalizes case, trailing dots/spaces, and Windows ADS suffixes", () => {
    assert.equal(normalizeForSensitiveMatch(".ENV"), ".env");
    assert.equal(normalizeForSensitiveMatch(".Env.local"), ".env.local");
    assert.equal(normalizeForSensitiveMatch("ID_RSA"), "id_rsa");
    assert.equal(normalizeForSensitiveMatch(".env "), ".env");
    assert.equal(normalizeForSensitiveMatch(".env::$DATA"), ".env");

    assert.equal(isSensitivePath(".ENV"), true);
    assert.equal(isSensitivePath(".Env.local"), true);
    assert.equal(isSensitivePath("ID_RSA"), true);
    assert.equal(isSensitivePath(".env "), true);
    assert.equal(isSensitivePath(".env::$DATA"), true);
  });

  it("covers modern secret files while allowing .env.example/.sample/.template", () => {
    const shouldBeSensitive = [
      "prod.env",
      ".envrc",
      ".pypirc",
      ".yarnrc.yml",
      ".mcp.json",
      ".cursor/mcp.json",
      ".vscode/mcp.json",
      ".kimi/mcp.json",
      ".gemini/settings.json",
      "appsettings.production.json",
      "serviceAccountKey.json",
      "local.settings.json",
      "id_custom",
    ];
    for (const p of shouldBeSensitive) {
      assert.equal(isSensitivePath(p), true, `Expected sensitive: ${p}`);
    }

    const shouldBeAllowed = [
      ".env.example",
      ".env.sample",
      ".env.template",
      "id_rsa.pub",
      "src/index.ts",
    ];
    for (const p of shouldBeAllowed) {
      assert.equal(isSensitivePath(p), false, `Expected non-sensitive: ${p}`);
    }
  });

  it("evaluates user askPatterns, denyPatterns, and realRelativePath", () => {
    const res = evaluateSensitivePath("notes.txt", {
      askPatterns: ["**/internal/**"],
      denyPatterns: ["**/customer-data/**"],
      realRelativePath: "customer-data/users.csv",
    });
    assert.equal(res.sensitive, true);
    assert.equal(res.hardDenied, true);
    assert.equal(res.matchedRule, "**/customer-data/**");
  });
});
