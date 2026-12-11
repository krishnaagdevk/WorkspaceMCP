import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import { EXECUTION_LIMIT_DEFAULTS } from "../config/executionLimitsDefaults.js";
import { ProcessManager } from "./processManager.js";
import { JobManager } from "./jobManager.js";

describe("JobManager", () => {
  it("returns status=done for fast commands", async () => {
    const pm = new ProcessManager(EXECUTION_LIMIT_DEFAULTS);
    const jm = new JobManager(pm);
    try {
      const res = await jm.runWithBudget({
        key: "fast-1",
        command: "echo fast-job-ok",
        cwd: os.tmpdir(),
        syncBudgetMs: 5000,
        maxLifetimeMs: 10000,
      });
      assert.equal(res.kind, "done");
      if (res.kind === "done") {
        assert.equal(res.success, true);
        assert.match(res.stdout, /fast-job-ok/);
      }
    } finally {
      jm.disposeAll();
      pm.disposeAll();
    }
  });

  it("promotes long commands to running job_id, deduplicates repeats, and supports polling", async () => {
    const pm = new ProcessManager(EXECUTION_LIMIT_DEFAULTS);
    const jm = new JobManager(pm);
    const cmd =
      process.platform === "win32"
        ? "ping -n 3 127.0.0.1 >nul & echo done-after-wait"
        : "sleep 1.2 && echo done-after-wait";
    try {
      const first = await jm.runWithBudget({
        key: "slow-1",
        command: cmd,
        cwd: os.tmpdir(),
        syncBudgetMs: 250,
        maxLifetimeMs: 15000,
      });
      assert.equal(first.kind, "running");
      if (first.kind !== "running") {
        return;
      }
      assert.ok(first.job_id);
      assert.match(first.next_step, /wait_for_process_output/);

      // Identical command while running returns same job_id
      const second = await jm.runWithBudget({
        key: "slow-1",
        command: cmd,
        cwd: os.tmpdir(),
        syncBudgetMs: 250,
        maxLifetimeMs: 15000,
      });
      assert.equal(second.kind, "running");
      if (second.kind === "running") {
        assert.equal(second.job_id, first.job_id);
      }

      // Poll until done
      let finalPoll = await jm.pollJob(first.job_id, 4000);
      if (finalPoll.status === "running") {
        finalPoll = await jm.pollJob(first.job_id, 4000);
      }
      assert.equal(finalPoll.status, "done");
      assert.equal(finalPoll.exitCode, 0);
    } finally {
      jm.disposeAll();
      pm.disposeAll();
    }
  });
});
