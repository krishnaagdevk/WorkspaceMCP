import test from "node:test";
import assert from "node:assert/strict";
import { formatApprovalSummary } from "./approvalSummary.js";

test("LB-P3-T03: renders every operation type with all 5 parts and never offers session choice for High", () => {
  const cases = [
    {
      who: "Claude",
      operation: "edit_file",
      target: "src/app.ts",
      risk: "Low" as const,
      addedLines: 4,
      removedLines: 2,
    },
    {
      who: "ChatGPT",
      operation: "run_command",
      target: "npm install left-pad",
      risk: "High" as const,
    },
    {
      who: "Grok",
      operation: "delete_directory",
      target: "src/old/",
      risk: "High" as const,
      fileCount: 12,
      hasUndoSnapshot: true,
    },
    {
      who: "Grok",
      operation: "delete_directory",
      target: "src/huge/",
      risk: "High" as const,
      fileCount: 300,
      hasUndoSnapshot: false,
    },
    {
      who: "Gemini",
      operation: "read_file",
      target: ".env",
      risk: "High" as const,
      isSensitive: true,
    },
    { who: "Kimi", operation: "create_file", target: "src/new.ts", risk: "Low" as const },
  ];

  for (const c of cases) {
    const summary = formatApprovalSummary(c);
    assert.ok(summary.who.length > 0);
    assert.ok(summary.what.length > 0);
    assert.ok(summary.where.length > 0);
    assert.ok(["Low", "Medium", "High"].includes(summary.risk));
    assert.ok(summary.riskReason.length > 0);
    assert.ok(summary.ifDenied.length > 0);
    if (summary.risk === "High") {
      assert.equal(summary.choices.includes("Allow for this session"), false);
      assert.equal(summary.defaultFocusDeny, true);
    }
  }

  const huge = formatApprovalSummary(cases[3]!);
  assert.ok(!huge.headline.includes("keeps a copy"));
  const snap = formatApprovalSummary(cases[2]!);
  assert.ok(snap.headline.includes("WorkspaceMCP keeps a copy you can restore."));
});
