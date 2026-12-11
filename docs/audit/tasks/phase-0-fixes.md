# Phase 0 verification: FAILED. Fix work order

Verified 2026-12-10 on the uncommitted tree over `d847fbe`. `npm run typecheck`, `npm test` (206/206) and `npm run compile` pass, as Gemini reported. The failures below are not covered by those tests.

Reproduce (temporary workspaces, harmless marker files):

```powershell
npx tsx --import ./src/testing/registerVscodeStub.mjs docs/audit/verify-phase0.mts "$PWD"
```

| # | Probe result today | Required result |
|---|---|---|
| 1 | prompts=0 markerCreated=true | prompts>=1, markerCreated=false |
| 2 | prompts=0 envContentReturned=true | envContentReturned=false |
| 3 | prompts=0 markerCreated=true | prompts>=1, markerCreated=false |
| 4 | dialogMentionsExtraCommand=false extraRan=true | dialogMentionsExtraCommand=true |
| 5 | deniedContentReturned=true | false |
| 6 | 403 FORBIDDEN_ORIGIN | not 403 (a 400 page for the empty form is correct) |
| 7 | viaHub=true fileWritten=true | viaHub=false fileWritten=false |

Probe 6 sends a tunnel `Origin` to a server that was not told the tunnel host. After fix F4, update that probe to supply the tunnel host the same way production does.

Copy the whole block to Gemini:

~~~~text
ROLE
You are a senior TypeScript engineer on WorkspaceMCP, a VS Code extension that exposes the open folder as an MCP server to remote AI chats. Treat every MCP request as coming from an untrusted model. A review found your Phase 0 changes can still be bypassed. Fix the items below at their root. Do not weaken any approval. No new dependencies. Keep tool names and arguments unchanged.

F1. Command policy: stop trying to understand shell syntax. (src/execution/commandPolicy.ts)
Today `git status \" ; touch x ; echo \"` is classed safe and runs touch with no prompt, because the splitter treats an escaped quote as opening a string. `git diff --no\-index /dev/null .e\nv` reads .env. `node --check -r ./evil.js ok.js` executes evil.js. `git log -u` and `git branch -D name` are also "safe".
Rule: a command may be "safe" only if the ENTIRE raw string matches /^[A-Za-z0-9 _.\/:=,@-]+$/ AND matches an exact allowed form with anchored start and end:
  git status [--short|-s|-sb]
  git branch [-a|-v|-vv|--show-current]
  git diff (--stat|--name-only|--name-status)
  git log --oneline [-n <number>]
  git remote -v
  git rev-parse --abbrev-ref HEAD
  pwd
  ls|dir [flags and workspace-relative paths without ".."]
  node --version | npm --version
  node --check <one workspace-relative .js/.mjs file>
Everything else is "approval" (existing "block" rules still run first). Remove npx and tsc from the safe list.

F2. Script trust must cover the whole command. (src/security/scriptApprovals.ts, src/execution/executionSecurity.ts, permissionManager.authorizeCheckScripts)
Today `npm test ; touch x` is treated as a project check: the dialog shows only the package.json script, then the whole string runs.
isProjectCheckCommand must accept only a complete, anchored command with the same safe character set (for example ^(npm|pnpm|yarn|bun) (test|run [A-Za-z0-9:_-]+)$, and the pytest, go test, cargo test equivalents with no shell characters). Anything else goes to requestCommandPermission. The script dialog must always show the exact command string as well as the script text.

F3. Deny and sensitive rules at one chokepoint. (src/security/securityEngine.ts, src/git/gitContextProvider.ts)
Today a file matching workspacemcp.sensitive.denyPatterns appears in git_diff.
- Call the hard-deny check inside SecurityEngine.resolvePath, on both the requested path and the resolved real path, so every tool that resolves a path is covered (LSP tools, move, copy, delete, history, undo, read_files).
- redactSensitiveDiffSections must use evaluateSensitivePath with the configured ask and deny patterns, for diff, staged diff and show.
- get_repo_map, lsp_workspace_symbols, lsp_find_references and git_blame must omit denied files.
- Replace the "id_*" rule with the real key names (id_rsa, id_dsa, id_ecdsa, id_ed25519 and their non-.pub variants); it currently blocks files like id_generator.ts.

F4. Origin check breaks OAuth sign-in over the tunnel. (src/mcp/server.ts, src/hub/hubServer.ts, src/connectionService.ts)
options.tunnelHost is never passed, so the consent form POST from https://<tunnel> gets 403 and Gemini Web cannot connect.
- Hub mode: the Hub checks Origin (it knows publicUrl) on ALL forwarded routes including /oauth/*, then removes the Origin header before forwarding.
- Non-hub mode: replace the tunnelHost option with a getTunnelHost() callback, because the tunnel starts after the server.
Add a test that POSTs /oauth/authorize with a tunnel Origin and gets past the origin check, and one that a foreign Origin is still rejected.

F5. Token scope is ignored in the default Hub setup. (src/mcp/server.ts)
Hub-forwarded requests get scope "full" and no token id, so a read-only token can write files, expiry and allowPrimaryTokenInUrl are not applied, and all clients share session approvals.
The Hub already forwards the Authorization header and query string. In the window server, for a Hub-authenticated request with requireAuth true, still extract the token and call auth.resolveTokenIdentity; apply its scope, tokenId, profile, expiry and the primary-in-URL rule. If it is this project's project token, treat it as full with its own id. Otherwise return 401. Apply the same scope/id arguments in stateful startSession.

F6. Smaller gaps
- http_request and local_port approvals must be risk "high" so "Approve all safe edits" cannot approve them.
- The http_request dedupe payload must include method, headers and body.
- Command, script and process-input prompts are high risk: show them as modal dialogs. Non-modal notifications drop line breaks and hide the command.
- workspacemcp.autoStartThisWorkspace is read but never written. After a successful manual start ask once: "Start WorkspaceMCP automatically whenever you open this folder?" buttons "Yes, for this folder" / "No".
- copyClientConfig, the low-token Gemini config and the Kimi plugin export still embed the primary token. Use a named token per client (names "Gemini CLI", "Kimi", "Claude", "ChatGPT" and so on). "Copy URL" must ask which client instead of sharing one "URL Connector" token.
- Always block the window server's real port and the Hub's real port for http_request and wait_for_local_server (today the configured values are used and mcp.port is usually 0).
- When ensureHubRunning shuts down an old Hub, wait for that process to exit (up to 10 s) before starting the new one; a fixed 400 ms can race the lock file.
- The window must read the Hub's tunnelState and publicUrl: update the status bar and notify "Your public address changed. Update it in your chat connectors." with "Copy new address".

TESTS
Add one test per failing case above to src/mcp/server.safety.test.ts or the matching unit test, written so it fails on the current code. Include: the escaped-quote command, the backslash .env command, node --check -r, `npm test ; x`, deny rule against git_diff, tunnel-Origin OAuth POST, and a read-scope token through a real startHubServer.

DONE WHEN
npm run typecheck, npm test and npm run compile pass, and you paste the real output plus the output of:
npx tsx --import ./src/testing/registerVscodeStub.mjs docs/audit/verify-phase0.mts "$PWD"
Say plainly what you could not verify.
~~~~
