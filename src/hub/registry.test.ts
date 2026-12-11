import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  hubRegistryPath,
  readHubRegistry,
  updateHubRegistry,
} from "./registry.js";

describe("hub registry", () => {
  it("handles concurrent updates without losing entries", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-reg-test-"));
    try {
      await Promise.all([
        updateHubRegistry((reg) => {
          reg.windows["proj-a"] = {
            slug: "proj-a",
            name: "Project A",
            folder: "proj-a",
            port: 41001,
            pid: process.pid,
            exposed: true,
            startedAt: new Date().toISOString(),
            lastHeartbeat: Date.now(),
          };
        }, tmpDir),
        updateHubRegistry((reg) => {
          reg.windows["proj-b"] = {
            slug: "proj-b",
            name: "Project B",
            folder: "proj-b",
            port: 41002,
            pid: process.pid,
            exposed: true,
            startedAt: new Date().toISOString(),
            lastHeartbeat: Date.now(),
          };
        }, tmpDir),
      ]);
      const reg = await readHubRegistry(tmpDir);
      assert.ok(reg.windows["proj-a"]);
      assert.ok(reg.windows["proj-b"]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("recovers cleanly from a corrupted registry file", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-reg-corrupt-"));
    try {
      await fs.writeFile(hubRegistryPath(tmpDir), "{not valid json!!!", "utf8");
      const reg = await readHubRegistry(tmpDir);
      assert.deepEqual(reg, { version: 1, windows: {} });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
