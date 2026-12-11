import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  deriveCommandGrantPrefix,
  derivePathGrantPrefix,
  SessionApprovalStore,
} from "./sessionApprovals.js";

describe("SessionApprovalStore", () => {
  it("derives safe folder prefixes and ignores root, dot-dirs, scripts, or sensitive paths", () => {
    assert.equal(derivePathGrantPrefix("src/mcp/tools.ts"), "src/");
    assert.equal(derivePathGrantPrefix("README.md"), undefined);
    assert.equal(derivePathGrantPrefix("config/.env"), undefined);
    assert.equal(derivePathGrantPrefix(".github/workflows/ci.yml"), undefined);
    assert.equal(derivePathGrantPrefix(".vscode/tasks.json"), undefined);
    assert.equal(derivePathGrantPrefix("scripts/build.mjs"), undefined);
  });

  it("grants and matches non-sensitive path prefixes while still blocking sensitive files", () => {
    const store = new SessionApprovalStore();
    store.grantPathPrefix("write", "src/", "Claude");

    assert.equal(store.isPathGranted("write", "src/index.ts", "Claude"), true);
    assert.equal(store.isPathGranted("write", "src/index.ts", "Gemini"), false);
    assert.equal(store.isPathGranted("write", "src/.env", "Claude"), false);
    assert.equal(store.isPathGranted("create", "src/index.ts", "Claude"), false);
    assert.equal(store.isPathGranted("write", "package.json", "Claude"), false);
  });

  it("derives command prefixes safely and rejects interpreters, bare npm run, and chaining", () => {
    assert.equal(deriveCommandGrantPrefix("npm test -- --watch"), "npm test");
    assert.equal(deriveCommandGrantPrefix("npm run build"), "npm run build");
    assert.equal(deriveCommandGrantPrefix("npm run"), undefined);
    assert.equal(deriveCommandGrantPrefix("python -c 'evil()'"), undefined);
    assert.equal(deriveCommandGrantPrefix("node -e 'evil()'"), undefined);
    assert.equal(deriveCommandGrantPrefix("pytest -q"), "pytest");
    assert.equal(deriveCommandGrantPrefix("npm test && rm -rf /"), undefined);

    const store = new SessionApprovalStore();
    store.grantCommandPrefix("npm test", "Claude");
    assert.equal(store.isCommandGranted("npm test", "Claude"), true);
    assert.equal(store.isCommandGranted("npm test -- --grep foo", "Claude"), true);
    assert.equal(store.isCommandGranted("npm test", "Gemini"), false);
    assert.equal(store.isCommandGranted("npm test && echo pwned", "Claude"), false);
    assert.equal(store.isCommandGranted("npm test\nrm -rf x", "Claude"), false);
    assert.equal(store.isCommandGranted("npm test & calc", "Claude"), false);
    assert.equal(store.isCommandGranted("npm test > package.json", "Claude"), false);
    assert.equal(store.isCommandGranted("npm install", "Claude"), false);
  });

  it("clears all grants", () => {
    const store = new SessionApprovalStore();
    store.grantPathPrefix("write", "src/");
    store.grantCommandPrefix("pytest");
    assert.equal(store.count, 2);
    store.clear();
    assert.equal(store.count, 0);
    assert.equal(store.isPathGranted("write", "src/a.ts"), false);
    assert.equal(store.isCommandGranted("pytest"), false);
  });
});
