import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EXECUTION_LIMIT_DEFAULTS } from "../config/executionLimitsDefaults.js";
import { runShellCommand } from "./commandRunner.js";
import { parseTestSummary } from "./testRunner.js";
import * as path from "node:path";
import * as os from "node:os";

describe("runShellCommand", () => {
  it("runs a successful command", async () => {
    const cmd =
      process.platform === "win32" ? "echo hello-workspacemcp" : "echo hello-workspacemcp";
    const result = await runShellCommand({
      command: cmd,
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
      limits: EXECUTION_LIMIT_DEFAULTS,
    });
    assert.equal(result.timedOut, false);
    assert.ok(result.stdout.includes("hello-workspacemcp"));
    assert.equal(result.success, true);
  });

  it("times out fast commands", async () => {
    const cmd =
      process.platform === "win32"
        ? 'node -e "setTimeout(()=>{}, 999999)"'
        : "sleep 5";
    const result = await runShellCommand({
      command: cmd,
      cwd: os.tmpdir(),
      timeoutMs: 50,
      limits: EXECUTION_LIMIT_DEFAULTS,
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.success, false);
  });

  it("fails for nonexistent command", async () => {
    const result = await runShellCommand({
      command: "workspacemcp_nonexistent_cmd_xyz",
      cwd: path.resolve(os.tmpdir()),
      timeoutMs: 5000,
      limits: EXECUTION_LIMIT_DEFAULTS,
    });
    assert.equal(result.success, false);
  });

  it("cancels a running command via AbortSignal", async () => {
    const ac = new AbortController();
    const cmd = 'node -e "setTimeout(()=>{}, 999999)"';
    setTimeout(() => ac.abort(), 80);
    const result = await runShellCommand({
      command: cmd,
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
      limits: EXECUTION_LIMIT_DEFAULTS,
      signal: ac.signal,
    });
    assert.equal(result.success, false);
    assert.equal(result.error, "Command cancelled by client.");
  });

  it("parses structured test summaries", () => {
    const nodeSummary = parseTestSummary("ℹ pass 12\nℹ fail 1\nℹ skipped 2\n✖ broken test (3.1ms)", "");
    assert.equal(nodeSummary?.passed, 12);
    assert.equal(nodeSummary?.failed, 1);
    assert.equal(nodeSummary?.skipped, 2);
    assert.deepEqual(nodeSummary?.failedTests, ["broken test"]);
    assert.equal(nodeSummary?.failures?.[0]?.test, "broken test");
  });

  it("emits progress updates for streaming output", async () => {
    const updates: Array<{ bytes: number; elapsedMs: number }> = [];
    const result = await runShellCommand({
      command: "echo progress-hello",
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
      limits: EXECUTION_LIMIT_DEFAULTS,
      onProgress: (info) => updates.push(info),
    });
    assert.equal(result.success, true);
    assert.ok(result.stdout.includes("progress-hello"));
    assert.ok(updates.length >= 1);
    assert.ok(updates[0].bytes > 0);
  });
});
