import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

describe("package.json security settings scope", () => {
  it("marks all security-sensitive settings as machine-scoped and disables untrustedWorkspaces", () => {
    const pkgPath = path.resolve(process.cwd(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      capabilities?: { untrustedWorkspaces?: { supported?: boolean } };
      contributes?: { configuration?: { properties?: Record<string, { scope?: string }> } };
    };

    assert.equal(pkg.capabilities?.untrustedWorkspaces?.supported, false);

    const props = pkg.contributes?.configuration?.properties ?? {};
    const requiredMachineKeys = [
      "workspacemcp.autonomy",
      "workspacemcp.turboMode",
      "workspacemcp.mcp.requireAuth",
      "workspacemcp.mcp.port",
      "workspacemcp.ngrok.enabled",
      "workspacemcp.ngrok.authtoken",
      "workspacemcp.ngrok.domain",
      "workspacemcp.ngrok.allowEphemeralFallback",
      "workspacemcp.public.provider",
      "workspacemcp.cloudflared.path",
      "workspacemcp.hub.enabled",
      "workspacemcp.hub.port",
      "workspacemcp.hub.routeRootToFocusedWindow",
      "workspacemcp.clients.geminiTrust",
      "workspacemcp.auditLogEnabled",
      "workspacemcp.edit.requireRead",
      "workspacemcp.approvalTimeoutMs",
      "workspacemcp.sensitive.askPatterns",
      "workspacemcp.sensitive.denyPatterns",
      "workspacemcp.approvals.maxPending",
      "workspacemcp.approvals.denyCooldownMs",
      "workspacemcp.http.allowedPorts",
    ];

    for (const key of requiredMachineKeys) {
      assert.equal(props[key]?.scope, "machine", `Expected scope=machine for ${key}`);
    }
  });
});
