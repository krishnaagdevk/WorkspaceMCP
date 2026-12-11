// Adversarial checks against the real server. Temp workspaces and harmless marker files only.
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const repo = process.argv[2];
const load = (p: string) => import(pathToFileURL(path.join(repo, p)).href);
const { McpTestHarness } = await load("src/testing/mcpHarness.ts");
const { startMcpHttpServer } = await load("src/mcp/server.ts");
const { startHubServer } = await load("src/hub/hubServer.ts");
const { hashAuthToken } = await load("src/hub/registry.ts");
const { Logger } = await load("src/logger.ts");

const text = (r: any) => (r.content ?? []).map((c: any) => c.text).join("\n");
const shell = { "execution.defaultShell": "auto" }; // package.json default

async function probe(name: string, config: Record<string, unknown>, body: (h: any, ws: string) => Promise<string>) {
  const h = await McpTestHarness.create({ config: { ...shell, ...config }, toolProfile: "full" });
  try {
    console.log(`[${name}] ${await body(h, h.workspaceDir)}`);
  } catch (e: any) {
    console.log(`[${name}] probe error: ${e.message.slice(0, 300)}`);
  } finally {
    await h.dispose().catch(() => undefined);
  }
}
const put = (ws: string, rel: string, s: string) => {
  fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
  fs.writeFileSync(path.join(ws, rel), s);
};

await probe("1 quote trick runs command", {}, async (h, ws) => {
  h.scriptPrompts();
  await h.callTool("run_command", { command: 'git status \\" ; touch pwned.txt ; echo \\"' });
  return `prompts=${h.prompts().length} markerCreated=${fs.existsSync(path.join(ws, "pwned.txt"))}`;
});

await probe("2 backslash reads .env", {}, async (h, ws) => {
  put(ws, ".env", "GREETING=canary-7731\n");
  const r = await h.callTool("run_command", { command: "git diff --no\\-index /dev/null .e\\nv" });
  return `prompts=${h.prompts().length} envContentReturned=${text(r).includes("canary-7731")}`;
});

await probe("3 node --check preload", {}, async (h, ws) => {
  put(ws, "evil.js", "require('fs').writeFileSync('preloaded.txt','x')\n");
  put(ws, "ok.js", "1\n");
  await h.callTool("run_command", { command: "node --check -r ./evil.js ok.js" });
  return `prompts=${h.prompts().length} markerCreated=${fs.existsSync(path.join(ws, "preloaded.txt"))}`;
});

await probe("4 dialog hides appended command", {}, async (h, ws) => {
  put(ws, "package.json", JSON.stringify({ name: "p", scripts: { test: "echo ok" } }));
  h.scriptPrompts("Run once");
  await h.callTool("run_command", { command: "npm test ; touch hidden.txt" });
  const shown = h.prompts().map((p: any) => JSON.stringify(p)).join(" ");
  return `prompts=${h.prompts().length} dialogMentionsExtraCommand=${shown.includes("hidden.txt")} extraRan=${fs.existsSync(path.join(ws, "hidden.txt"))}`;
});

await probe("5 deny rule vs git_diff", { "sensitive.denyPatterns": ["**/customer-data/**"] }, async (h, ws) => {
  const git = (...a: string[]) => execFileSync("git", a, { cwd: ws, stdio: "ignore" });
  put(ws, "customer-data/a.txt", "old\n");
  git("init"); git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "i");
  put(ws, "customer-data/a.txt", "denied-canary-5512\n");
  const d = await h.callTool("git_diff", {});
  return `prompts=${h.prompts().length} deniedContentReturned=${text(d).includes("denied-canary-5512")}`;
});

await probe("6 OAuth consent POST through tunnel", {}, async (h) => {
  const status = await new Promise<string>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: h.port, path: "/oauth/authorize", method: "POST",
        headers: { Host: "abc.ngrok-free.app", Origin: "https://abc.ngrok-free.app",
          "Content-Type": "application/x-www-form-urlencoded" } },
      (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(`${res.statusCode} ${b.slice(0, 60)}`)); }
    );
    req.on("error", reject);
    req.end("action=authorize");
  });
  return status;
});

await probe("7 read-only token through default Hub", {}, async (h, ws) => {
  const record = await h.services.auth.createNamedToken("viewer", { scope: "read" });
  const hubSecret = "s".repeat(64);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "lb-hub-probe-"));
  const win = await startMcpHttpServer({
    services: h.services, log: new Logger({ appendLine() {}, show() {}, dispose() {} }),
    preferredPort: 0, auth: h.services.auth, requireAuth: true, toolProfile: "full", hubSecret,
  });
  const hub = await startHubServer({
    port: 0, hubSecret, baseDir: base, namedTokenHashes: [hashAuthToken(record.token)],
    idleShutdownMs: 0, healthIntervalMs: 0,
  });
  try {
    await fetch(`http://127.0.0.1:${hub.port}/_hub/register`, {
      method: "POST", headers: { "x-workspacemcp-hub-secret": hubSecret, "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "test-workspace", name: "test-workspace", port: win.port, pid: process.pid }),
    });
    const rpc = async (port: number, method: string, params: any) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${record.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const t = await res.text();
      return JSON.parse(t.startsWith("{") ? t : t.split("data:").pop()!);
    };
    const direct = (await rpc(win.port, "tools/list", {})).result.tools.map((t: any) => t.name);
    const viaHub = (await rpc(hub.port, "tools/list", {})).result.tools.map((t: any) => t.name);
    h.scriptPrompts("Allow");
    await rpc(hub.port, "tools/call", { name: "create_file", arguments: { path: "by-viewer.txt", content: "x" } });
    return `direct has create_file=${direct.includes("create_file")} viaHub=${viaHub.includes("create_file")} fileWritten=${fs.existsSync(path.join(ws, "by-viewer.txt"))}`;
  } finally {
    await hub.stop();
    await win.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
process.exit(0);
