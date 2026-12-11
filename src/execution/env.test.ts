import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildChildEnv, resolveShellInvocation } from "./env.js";

describe("buildChildEnv", () => {
  it("strips secret-looking keys and preserves Windows runtime keys", () => {
    const env = buildChildEnv({
      PATH: "C:\\Windows\\System32",
      APPDATA: "C:\\Users\\test\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
      ProgramFiles: "C:\\Program Files",
      OPENAI_API_KEY: "sk-secret",
      NGROK_AUTHTOKEN: "ng-secret",
      GITHUB_TOKEN: "ghp-secret",
      MY_PASSWORD: "pw",
    });

    assert.equal(env.PATH, "C:\\Windows\\System32");
    assert.equal(env.APPDATA, "C:\\Users\\test\\AppData\\Roaming");
    assert.equal(env.LOCALAPPDATA, "C:\\Users\\test\\AppData\\Local");
    assert.equal(env.ProgramFiles, "C:\\Program Files");
    assert.equal(env.CI, "true");
    assert.equal(env.FORCE_COLOR, "0");
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.NGROK_AUTHTOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.MY_PASSWORD, undefined);
  });
});

describe("resolveShellInvocation", () => {
  it("resolves powershell, cmd, and auto (Git Bash vs PowerShell fallback)", () => {
    const ps = resolveShellInvocation("Get-Location", "powershell", "win32");
    assert.equal(ps.executable, "powershell.exe");
    assert.deepEqual(ps.args, ["-NoProfile", "-NonInteractive", "-Command", "Get-Location"]);

    const cmd = resolveShellInvocation("dir", "cmd", "win32", "C:\\Windows\\System32\\cmd.exe");
    assert.equal(cmd.executable, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(cmd.args, ["/d", "/s", "/c", "dir"]);

    const autoBash = resolveShellInvocation(
      "ls",
      "auto",
      "win32",
      undefined,
      (p) => p.includes("Git\\bin\\bash.exe") || p.includes("Git/bin/bash.exe"),
      { ProgramFiles: "C:\\Program Files" },
    );
    assert.equal(autoBash.kind, "bash");

    const autoPs = resolveShellInvocation("ls", "auto", "win32", undefined, () => false, {});
    assert.equal(autoPs.kind, "powershell");
  });
});
