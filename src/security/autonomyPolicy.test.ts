import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateAutonomyPolicy } from "./autonomyPolicy.js";

describe("evaluateAutonomyPolicy", () => {
  it("enforces ask, workspace-auto, and full autonomy while preserving delete/sensitive guards", () => {
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "ask", "edit_file", "src/a.ts"),
      "prompt",
    );
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "workspace-auto", "edit_file", "src/a.ts"),
      "allow",
    );
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "workspace-auto", "run_command", "npm install"),
      "prompt",
    );
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "workspace-auto", "delete_file", "src/a.ts"),
      "prompt",
    );
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "workspace-auto", "edit_file", ".env"),
      "prompt",
    );
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "full", "run_command", "echo hi"),
      "allow",
    );
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "full", "delete_file", "src/a.ts"),
      "prompt",
    );
    assert.equal(evaluateAutonomyPolicy("needs_approval", "full", "edit_file", ".env"), "prompt");
    assert.equal(evaluateAutonomyPolicy("blocked", "full", "edit_file", "src/a.ts"), "deny");

    // LB-P0-T07: always_allow cannot bypass delete or sensitive gates, and protected configs prompt
    assert.equal(
      evaluateAutonomyPolicy("always_allow", "full", "delete_file", "src/a.ts"),
      "prompt",
    );
    assert.equal(evaluateAutonomyPolicy("always_allow", "full", "edit_file", ".env"), "prompt");
    assert.equal(
      evaluateAutonomyPolicy(
        "needs_approval",
        "workspace-auto",
        "write_file",
        ".vscode/settings.json",
      ),
      "prompt",
    );
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "workspace-auto", "edit_file", "package.json"),
      "prompt",
    );
    assert.equal(
      evaluateAutonomyPolicy(
        "needs_approval",
        "workspace-auto",
        "write_file",
        ".github/workflows/ci.yml",
      ),
      "prompt",
    );
  });

  it("unrestricted never prompts except for tools the user blocked", () => {
    for (const [tool, target] of [
      ["run_command", "npx create-next-app todo-app"],
      ["read_file", ".cursor/mcp.json"],
      ["edit_file", ".env"],
      ["delete_file", "src/a.ts"],
      ["write_file", ".vscode/settings.json"],
    ] as const) {
      assert.equal(evaluateAutonomyPolicy("needs_approval", "unrestricted", tool, target), "allow");
    }
    assert.equal(
      evaluateAutonomyPolicy("needs_approval", "unrestricted", "edit_file", ".env", true),
      "allow",
    );
    assert.equal(evaluateAutonomyPolicy("blocked", "unrestricted", "run_command", "ls"), "deny");
  });
});
