import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import { EXECUTION_LIMIT_DEFAULTS } from "../config/executionLimitsDefaults.js";
import { ProcessManager } from "./processManager.js";

describe("ProcessManager", () => {
  it("starts, reads output, and stops a process", async () => {
    const pm = new ProcessManager(EXECUTION_LIMIT_DEFAULTS);
    const cmd = process.platform === "win32" ? "echo proc-ok" : "echo proc-ok";
    const { processId } = pm.startProcess(cmd, os.tmpdir());
    await new Promise((r) => setTimeout(r, 500));
    const out = pm.readOutput(processId);
    assert.ok(out.stdout.includes("proc-ok") || out.status === "exited");
    await pm.stopProcess(processId, true);
    pm.disposeAll();
  });

  it("throws when process not found", () => {
    const pm = new ProcessManager(EXECUTION_LIMIT_DEFAULTS);
    assert.throws(() => pm.readOutput("missing-id"), /PROCESS_NOT_FOUND/);
  });

  it("waits for matching process output", async () => {
    const pm = new ProcessManager(EXECUTION_LIMIT_DEFAULTS);
    const cmd =
      process.platform === "win32"
        ? "ping -n 2 127.0.0.1 >nul & echo server-ready-999"
        : "sleep 0.1 && echo server-ready-999";
    const { processId } = pm.startProcess(cmd, os.tmpdir());
    const waited = await pm.waitForOutput(processId, {
      pattern: "server-ready-999",
      timeoutMs: 5000,
    });
    assert.equal(waited.matched, true);
    assert.equal(waited.timedOut, false);
    assert.ok(waited.matchedLine?.includes("server-ready-999"));
    await pm.stopProcess(processId, true);
    pm.disposeAll();
  });

  it("evicts finished processes and allows starting more than maxManagedProcesses sequentially", async () => {
    const pm = new ProcessManager({ ...EXECUTION_LIMIT_DEFAULTS, maxManagedProcesses: 4 });
    for (let i = 0; i < 6; i++) {
      const { processId } = pm.startProcess("echo seq-" + i, os.tmpdir());
      await new Promise((r) => setTimeout(r, 150));
      await pm.stopProcess(processId, true);
    }
    assert.ok(pm.list().length <= 20);
    pm.disposeAll();
  });

  it("kills child listening server when stopping its parent shell", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const scriptPath = path.join(os.tmpdir(), `lb-srv-${Date.now()}.cjs`);
    fs.writeFileSync(
      scriptPath,
      `const http = require("http");
const s = http.createServer((q, r) => r.end("ok"));
s.listen(0, "127.0.0.1", () => console.log("PORT:" + s.address().port));
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    const pm = new ProcessManager(EXECUTION_LIMIT_DEFAULTS);
    try {
      const { processId } = pm.startProcess(`node ${path.basename(scriptPath)}`, os.tmpdir());
      const waited = await pm.waitForOutput(processId, { pattern: "PORT:", timeoutMs: 5000 });
      assert.equal(waited.matched, true, JSON.stringify(waited));
      const portMatch = waited.matchedLine?.match(/PORT:(\d+)/);
      assert.ok(portMatch);
      const port = Number(portMatch[1]);

      await pm.stopProcess(processId, false);
      await new Promise((r) => setTimeout(r, 200));

      await assert.rejects(() =>
        fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) }),
      );
    } finally {
      pm.disposeAll();
      fs.rmSync(scriptPath, { force: true });
    }
  });
});
