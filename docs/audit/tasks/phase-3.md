# Phase 3: UI and UX

**Goal:** A non-expert can connect a client, understand each request and recover from a mistake without reading docs.

**Exit criteria:**

- [ ] First connection takes one wizard run
- [ ] The sidebar shows server, tunnel, tool count and last error at a glance
- [ ] Every approval states what, where and risk
- [ ] Every feature is usable by keyboard

---

## TASK LB-P3-T01: First-run setup wizard

**Why:** Setup is a long row of copy buttons with no path per client. (Resolves LB-A-56)

**Scope:** `src/ui/connectorPanel.ts` (move new screens into `src/ui/wizard/`), `src/connectionService.ts`

**Implementer steps:**

1. Steps: pick client; reachability (public or local, preselected by client); sign-in method (OAuth first, else personal URL); exact numbered instructions with copy buttons; verify.
2. Verify waits for the first authenticated `initialize` or `tools/list` from the new token, up to 3 minutes, and shows it live.
3. Finish by offering "Copy instructions for {client}".
4. Warn before showing a URL that contains a token.

**UI copy:**

- "Which AI chat are you connecting?"
- "This address works like a password. Do not share it or show it on screen."
- Waiting: "Waiting for {client} to connect…" Success: "Connected. {client} can see {n} tools."
- Timeout: "Nothing has connected yet. Check the address was pasted completely." Buttons: "Try again" · "Troubleshooting"

**Acceptance criteria:**

- Each of Claude.ai, Gemini Web, Gemini CLI, ChatGPT, Grok, Kimi and Other has a path
- The success state appears only after a real request arrives

**Verification:**

- Manual run per client; state-machine unit tests

**On free chat tiers:** Preselects the smallest profile that fits.

**Dependencies:** LB-P1-T01, LB-P2-T07

**Effort:** L · **Risk:** Client menus change. Keep step text in one data file.

**GEMINI WORK ORDER** (copy the whole block):

~~~~text
ROLE
You are a senior TypeScript engineer working on WorkspaceMCP. Implement exactly one task, described below.

PRODUCT
WorkspaceMCP is a VS Code extension (engine ^1.85) that turns the open folder into an MCP server on 127.0.0.1 that remote AI chats (Claude.ai, Gemini Web, ChatGPT, Grok, Kimi) call to read and edit files, run commands and use git. It can be exposed publicly through ngrok or a Cloudflare quick tunnel. Treat every MCP request as coming from an untrusted model.

REPOSITORY MAP
- src/extension.ts: activation and VS Code commands
- src/connectionService.ts: start/stop, tunnels, copy-config actions
- src/mcp/server.ts: HTTP server, auth check, per-request McpServer (stateless by default)
- src/mcp/tools.ts, executionTools.ts, lspTools.ts: tool handlers; runTool() wraps each call
- src/mcp/toolDefinitions.ts: tool list, annotations, profiles lite/core/full
- src/hub/: a detached "Hub" process (on by default) that owns the tunnel and forwards to each VS Code window
- src/auth/: tokens (VS Code SecretStorage) and OAuth endpoints
- src/security/: PermissionManager, ApprovalQueue, autonomy policy, sensitive path rules
- src/execution/: command policy, command runner, process manager, checks, redaction
- src/context/: shared project memory; src/audit/: audit log; src/ui/: sidebar webview and status bar
- src/core/errors.ts: WorkspaceMCPError codes

COMMANDS
- npm run typecheck
- npm test   (node:test through tsx; test files sit beside sources as *.test.ts)
- npm run compile
The developer machine is Windows. Code must also work on macOS and Linux.

CONSTRAINTS
- TypeScript, VS Code Extension API, ESM-style imports with a .js suffix, zod for schemas. No new runtime dependency unless the task says so.
- Keep MCP backward compatible: never remove or rename a tool or an existing argument; new arguments are optional.
- Never bypass or weaken an approval gate. Destructive operations always require approval.
- New settings are named workspacemcp.*, default to the safe value, are declared in package.json, and security-related ones use "scope": "machine".
- Never log, print or return a token or file content that the task does not require.
- Follow the existing code style. Keep logic that needs testing in modules that do not import vscode, or test it through the project's vscode test stub if one exists in src/testing/.
- Read each file before editing it. Line numbers and names in this task describe version 1.1.0 and may have moved. If the code differs from the description, say so before changing anything.
- Change only what this task needs. If a dependency listed below has not been implemented, stop and say which one is missing.

TASK LB-P3-T01: First-run setup wizard

PROBLEM
Setup is a long row of copy buttons with no path per client.

DEPENDS ON (must already be merged)
LB-P1-T01, LB-P2-T07

LIKELY FILES
`src/ui/connectorPanel.ts` (move new screens into `src/ui/wizard/`), `src/connectionService.ts`

STEPS
1. Steps: pick client; reachability (public or local, preselected by client); sign-in method (OAuth first, else personal URL); exact numbered instructions with copy buttons; verify.
2. Verify waits for the first authenticated `initialize` or `tools/list` from the new token, up to 3 minutes, and shows it live.
3. Finish by offering "Copy instructions for {client}".
4. Warn before showing a URL that contains a token.

UI COPY (use these words)
- "Which AI chat are you connecting?"
- "This address works like a password. Do not share it or show it on screen."
- Waiting: "Waiting for {client} to connect…" Success: "Connected. {client} can see {n} tools."
- Timeout: "Nothing has connected yet. Check the address was pasted completely." Buttons: "Try again" · "Troubleshooting"

ACCEPTANCE CRITERIA
- Each of Claude.ai, Gemini Web, Gemini CLI, ChatGPT, Grok, Kimi and Other has a path
- The success state appears only after a real request arrives

VERIFICATION
- Manual run per client; state-machine unit tests

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Preselects the smallest profile that fits.

MAIN RISK
Client menus change. Keep step text in one data file.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P3-T02: Connection health panel and address changes

**Why:** There is no health view, and the self-test passes even when the tool call fails. (Resolves LB-A-57)

**Scope:** `src/ui/connectorPanel.ts`, `src/connectionService.ts`, `src/ui/statusBar.ts`, `src/ui/statusMenu.ts`

**Implementer steps:**

1. Panel rows: server, tunnel, public address (with copy), tools offered per profile, connected clients with last seen, pending approvals, last error with time and fix.
2. Self-test: check the JSON-RPC body, `isError` and a non-zero tool count; call a read-only tool that `tools/list` actually returned.
3. Status bar: "WorkspaceMCP: Local", "WorkspaceMCP: Public", "Reconnecting", "Error", with tool count in the tooltip.
4. If the address is temporary, show static-domain guidance. When the address changes, mark each URL-based client "needs the new address".

**UI copy:**

- "This address changes every restart. Reserve a free ngrok domain so your chat connectors keep working." Button: "Set up a fixed address"
- "Address changed. Update these connectors: {list}." Button: "Copy new address"

**Acceptance criteria:**

- A tool that returns `isError` fails the self-test
- Stopping the tunnel changes the panel within 60 s

**Verification:**

- Test with a fake server; manual tunnel kill

**On free chat tiers:** Avoids burning quota against a dead connection.

**Dependencies:** LB-P0-T18, LB-P1-T01

**Effort:** M · **Risk:** Panel flicker. Update only on state change.

**GEMINI WORK ORDER** (copy the whole block):

~~~~text
ROLE
You are a senior TypeScript engineer working on WorkspaceMCP. Implement exactly one task, described below.

PRODUCT
WorkspaceMCP is a VS Code extension (engine ^1.85) that turns the open folder into an MCP server on 127.0.0.1 that remote AI chats (Claude.ai, Gemini Web, ChatGPT, Grok, Kimi) call to read and edit files, run commands and use git. It can be exposed publicly through ngrok or a Cloudflare quick tunnel. Treat every MCP request as coming from an untrusted model.

REPOSITORY MAP
- src/extension.ts: activation and VS Code commands
- src/connectionService.ts: start/stop, tunnels, copy-config actions
- src/mcp/server.ts: HTTP server, auth check, per-request McpServer (stateless by default)
- src/mcp/tools.ts, executionTools.ts, lspTools.ts: tool handlers; runTool() wraps each call
- src/mcp/toolDefinitions.ts: tool list, annotations, profiles lite/core/full
- src/hub/: a detached "Hub" process (on by default) that owns the tunnel and forwards to each VS Code window
- src/auth/: tokens (VS Code SecretStorage) and OAuth endpoints
- src/security/: PermissionManager, ApprovalQueue, autonomy policy, sensitive path rules
- src/execution/: command policy, command runner, process manager, checks, redaction
- src/context/: shared project memory; src/audit/: audit log; src/ui/: sidebar webview and status bar
- src/core/errors.ts: WorkspaceMCPError codes

COMMANDS
- npm run typecheck
- npm test   (node:test through tsx; test files sit beside sources as *.test.ts)
- npm run compile
The developer machine is Windows. Code must also work on macOS and Linux.

CONSTRAINTS
- TypeScript, VS Code Extension API, ESM-style imports with a .js suffix, zod for schemas. No new runtime dependency unless the task says so.
- Keep MCP backward compatible: never remove or rename a tool or an existing argument; new arguments are optional.
- Never bypass or weaken an approval gate. Destructive operations always require approval.
- New settings are named workspacemcp.*, default to the safe value, are declared in package.json, and security-related ones use "scope": "machine".
- Never log, print or return a token or file content that the task does not require.
- Follow the existing code style. Keep logic that needs testing in modules that do not import vscode, or test it through the project's vscode test stub if one exists in src/testing/.
- Read each file before editing it. Line numbers and names in this task describe version 1.1.0 and may have moved. If the code differs from the description, say so before changing anything.
- Change only what this task needs. If a dependency listed below has not been implemented, stop and say which one is missing.

TASK LB-P3-T02: Connection health panel and address changes

PROBLEM
There is no health view, and the self-test passes even when the tool call fails.

DEPENDS ON (must already be merged)
LB-P0-T18, LB-P1-T01

LIKELY FILES
`src/ui/connectorPanel.ts`, `src/connectionService.ts`, `src/ui/statusBar.ts`, `src/ui/statusMenu.ts`

STEPS
1. Panel rows: server, tunnel, public address (with copy), tools offered per profile, connected clients with last seen, pending approvals, last error with time and fix.
2. Self-test: check the JSON-RPC body, `isError` and a non-zero tool count; call a read-only tool that `tools/list` actually returned.
3. Status bar: "WorkspaceMCP: Local", "WorkspaceMCP: Public", "Reconnecting", "Error", with tool count in the tooltip.
4. If the address is temporary, show static-domain guidance. When the address changes, mark each URL-based client "needs the new address".

UI COPY (use these words)
- "This address changes every restart. Reserve a free ngrok domain so your chat connectors keep working." Button: "Set up a fixed address"
- "Address changed. Update these connectors: {list}." Button: "Copy new address"

ACCEPTANCE CRITERIA
- A tool that returns `isError` fails the self-test
- Stopping the tunnel changes the panel within 60 s

VERIFICATION
- Test with a fake server; manual tunnel kill

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Avoids burning quota against a dead connection.

MAIN RISK
Panel flicker. Update only on state change.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P3-T03: Clear approval requests

**Why:** Dialogs are long text with varying button names and no risk level. (Resolves LB-A-58)

**Scope:** `src/security/permissionManager.ts`, `src/ui/connectorPanel.ts`, `src/ui/statusBar.ts`

**Implementer steps:**

1. Every request has: who, what (verb), where (path or command), risk (Low, Medium, High) with one sentence, and what happens if denied.
2. Choices everywhere: "Allow once", "Allow for this session" (never for High), "Deny".
3. Sidebar card shows a countdown, "View diff", and a collapsed full command.
4. Default focus is Deny for High.

**UI copy:**

- "Claude wants to edit src/app.ts (+4, −2). Risk: Low. You can undo this."
- "ChatGPT wants to run: npm install left-pad. Risk: High. This downloads and runs code on your computer."
- "Grok wants to delete src/old/ (12 files). Risk: High. WorkspaceMCP keeps a copy you can restore."  Show the last sentence only when a snapshot exists.

**Acceptance criteria:**

- A table test renders every operation type with all five parts
- No High request offers a session choice

**Verification:**

- Manual walk through each operation

**On free chat tiers:** Faster decisions keep calls inside time limits.

**Dependencies:** LB-P0-T07, LB-P0-T08, LB-P0-T16

**Effort:** M · **Risk:** Long commands truncate. Always provide the full text on expand.

**GEMINI WORK ORDER** (copy the whole block):

~~~~text
ROLE
You are a senior TypeScript engineer working on WorkspaceMCP. Implement exactly one task, described below.

PRODUCT
WorkspaceMCP is a VS Code extension (engine ^1.85) that turns the open folder into an MCP server on 127.0.0.1 that remote AI chats (Claude.ai, Gemini Web, ChatGPT, Grok, Kimi) call to read and edit files, run commands and use git. It can be exposed publicly through ngrok or a Cloudflare quick tunnel. Treat every MCP request as coming from an untrusted model.

REPOSITORY MAP
- src/extension.ts: activation and VS Code commands
- src/connectionService.ts: start/stop, tunnels, copy-config actions
- src/mcp/server.ts: HTTP server, auth check, per-request McpServer (stateless by default)
- src/mcp/tools.ts, executionTools.ts, lspTools.ts: tool handlers; runTool() wraps each call
- src/mcp/toolDefinitions.ts: tool list, annotations, profiles lite/core/full
- src/hub/: a detached "Hub" process (on by default) that owns the tunnel and forwards to each VS Code window
- src/auth/: tokens (VS Code SecretStorage) and OAuth endpoints
- src/security/: PermissionManager, ApprovalQueue, autonomy policy, sensitive path rules
- src/execution/: command policy, command runner, process manager, checks, redaction
- src/context/: shared project memory; src/audit/: audit log; src/ui/: sidebar webview and status bar
- src/core/errors.ts: WorkspaceMCPError codes

COMMANDS
- npm run typecheck
- npm test   (node:test through tsx; test files sit beside sources as *.test.ts)
- npm run compile
The developer machine is Windows. Code must also work on macOS and Linux.

CONSTRAINTS
- TypeScript, VS Code Extension API, ESM-style imports with a .js suffix, zod for schemas. No new runtime dependency unless the task says so.
- Keep MCP backward compatible: never remove or rename a tool or an existing argument; new arguments are optional.
- Never bypass or weaken an approval gate. Destructive operations always require approval.
- New settings are named workspacemcp.*, default to the safe value, are declared in package.json, and security-related ones use "scope": "machine".
- Never log, print or return a token or file content that the task does not require.
- Follow the existing code style. Keep logic that needs testing in modules that do not import vscode, or test it through the project's vscode test stub if one exists in src/testing/.
- Read each file before editing it. Line numbers and names in this task describe version 1.1.0 and may have moved. If the code differs from the description, say so before changing anything.
- Change only what this task needs. If a dependency listed below has not been implemented, stop and say which one is missing.

TASK LB-P3-T03: Clear approval requests

PROBLEM
Dialogs are long text with varying button names and no risk level.

DEPENDS ON (must already be merged)
LB-P0-T07, LB-P0-T08, LB-P0-T16

LIKELY FILES
`src/security/permissionManager.ts`, `src/ui/connectorPanel.ts`, `src/ui/statusBar.ts`

STEPS
1. Every request has: who, what (verb), where (path or command), risk (Low, Medium, High) with one sentence, and what happens if denied.
2. Choices everywhere: "Allow once", "Allow for this session" (never for High), "Deny".
3. Sidebar card shows a countdown, "View diff", and a collapsed full command.
4. Default focus is Deny for High.

UI COPY (use these words)
- "Claude wants to edit src/app.ts (+4, −2). Risk: Low. You can undo this."
- "ChatGPT wants to run: npm install left-pad. Risk: High. This downloads and runs code on your computer."
- "Grok wants to delete src/old/ (12 files). Risk: High. WorkspaceMCP keeps a copy you can restore."  Show the last sentence only when a snapshot exists.

ACCEPTANCE CRITERIA
- A table test renders every operation type with all five parts
- No High request offers a session choice

VERIFICATION
- Manual walk through each operation

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Faster decisions keep calls inside time limits.

MAIN RISK
Long commands truncate. Always provide the full text on expand.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P3-T04: Connections list and token management

**Why:** Per-client tokens are hidden behind input boxes, so people share one. (Resolves LB-A-62)

**Scope:** `src/ui/connectorPanel.ts`, `src/auth/authenticationManager.ts`, `src/extension.ts`

**Implementer steps:**

1. List each connection: name, type, permission level, profile, created, last used.
2. Row actions: copy address again, change permission, revoke.
3. "Regenerate main password" states exactly which connections break (only those using it).

**UI copy:**

- Empty state: "No connections yet. Add your first AI chat." Button: "Add connection"
- Confirm: "Switch off {name}? That chat will lose access immediately." Buttons: "Switch off" · "Cancel"

**Acceptance criteria:**

- Revoking one row leaves the others connected
- No full token is ever rendered in the panel

**Verification:**

- Rendering test asserting no `local_` string longer than a preview

**On free chat tiers:** Makes using several free chats side by side manageable.

**Dependencies:** LB-P0-T15

**Effort:** M · **Risk:** Accidental revoke. Confirm first.

**GEMINI WORK ORDER** (copy the whole block):

~~~~text
ROLE
You are a senior TypeScript engineer working on WorkspaceMCP. Implement exactly one task, described below.

PRODUCT
WorkspaceMCP is a VS Code extension (engine ^1.85) that turns the open folder into an MCP server on 127.0.0.1 that remote AI chats (Claude.ai, Gemini Web, ChatGPT, Grok, Kimi) call to read and edit files, run commands and use git. It can be exposed publicly through ngrok or a Cloudflare quick tunnel. Treat every MCP request as coming from an untrusted model.

REPOSITORY MAP
- src/extension.ts: activation and VS Code commands
- src/connectionService.ts: start/stop, tunnels, copy-config actions
- src/mcp/server.ts: HTTP server, auth check, per-request McpServer (stateless by default)
- src/mcp/tools.ts, executionTools.ts, lspTools.ts: tool handlers; runTool() wraps each call
- src/mcp/toolDefinitions.ts: tool list, annotations, profiles lite/core/full
- src/hub/: a detached "Hub" process (on by default) that owns the tunnel and forwards to each VS Code window
- src/auth/: tokens (VS Code SecretStorage) and OAuth endpoints
- src/security/: PermissionManager, ApprovalQueue, autonomy policy, sensitive path rules
- src/execution/: command policy, command runner, process manager, checks, redaction
- src/context/: shared project memory; src/audit/: audit log; src/ui/: sidebar webview and status bar
- src/core/errors.ts: WorkspaceMCPError codes

COMMANDS
- npm run typecheck
- npm test   (node:test through tsx; test files sit beside sources as *.test.ts)
- npm run compile
The developer machine is Windows. Code must also work on macOS and Linux.

CONSTRAINTS
- TypeScript, VS Code Extension API, ESM-style imports with a .js suffix, zod for schemas. No new runtime dependency unless the task says so.
- Keep MCP backward compatible: never remove or rename a tool or an existing argument; new arguments are optional.
- Never bypass or weaken an approval gate. Destructive operations always require approval.
- New settings are named workspacemcp.*, default to the safe value, are declared in package.json, and security-related ones use "scope": "machine".
- Never log, print or return a token or file content that the task does not require.
- Follow the existing code style. Keep logic that needs testing in modules that do not import vscode, or test it through the project's vscode test stub if one exists in src/testing/.
- Read each file before editing it. Line numbers and names in this task describe version 1.1.0 and may have moved. If the code differs from the description, say so before changing anything.
- Change only what this task needs. If a dependency listed below has not been implemented, stop and say which one is missing.

TASK LB-P3-T04: Connections list and token management

PROBLEM
Per-client tokens are hidden behind input boxes, so people share one.

DEPENDS ON (must already be merged)
LB-P0-T15

LIKELY FILES
`src/ui/connectorPanel.ts`, `src/auth/authenticationManager.ts`, `src/extension.ts`

STEPS
1. List each connection: name, type, permission level, profile, created, last used.
2. Row actions: copy address again, change permission, revoke.
3. "Regenerate main password" states exactly which connections break (only those using it).

UI COPY (use these words)
- Empty state: "No connections yet. Add your first AI chat." Button: "Add connection"
- Confirm: "Switch off {name}? That chat will lose access immediately." Buttons: "Switch off" · "Cancel"

ACCEPTANCE CRITERIA
- Revoking one row leaves the others connected
- No full token is ever rendered in the panel

VERIFICATION
- Rendering test asserting no `local_` string longer than a preview

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Makes using several free chats side by side manageable.

MAIN RISK
Accidental revoke. Confirm first.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P3-T05: Readable audit log viewer

**Why:** "View Audit Log" opens 50 lines of raw JSON. (Resolves LB-A-59)

**Scope:** new `src/ui/auditView.ts`, `src/extension.ts`, `src/audit/auditEngine.ts`

**Implementer steps:**

1. Webview table, newest first, 100 per page, with filters for session, client, tool, result and risk, plus text search.
2. Each row reads as a sentence; expand for details.
3. "Export" writes the filtered records to a JSON file chosen by the user.
4. Escape all values; nonce CSP; no inline handlers.

**UI copy:**

- Row: "14:32 · Claude ran npm test · you allowed it · passed in 12 s"
- Empty: "Nothing recorded yet. Activity appears here when an AI chat uses WorkspaceMCP."
- Filtered empty: "No activity matches these filters." Button: "Clear filters"

**Acceptance criteria:**

- 5,000 records filter without freezing
- Hostile path text renders as text

**Verification:**

- Unit test of the sentence formatter; manual

**On free chat tiers:** No effect on chats.

**Dependencies:** LB-P2-T08, LB-P0-T16

**Effort:** M · **Risk:** Large logs. Read and parse in pages.

**GEMINI WORK ORDER** (copy the whole block):

~~~~text
ROLE
You are a senior TypeScript engineer working on WorkspaceMCP. Implement exactly one task, described below.

PRODUCT
WorkspaceMCP is a VS Code extension (engine ^1.85) that turns the open folder into an MCP server on 127.0.0.1 that remote AI chats (Claude.ai, Gemini Web, ChatGPT, Grok, Kimi) call to read and edit files, run commands and use git. It can be exposed publicly through ngrok or a Cloudflare quick tunnel. Treat every MCP request as coming from an untrusted model.

REPOSITORY MAP
- src/extension.ts: activation and VS Code commands
- src/connectionService.ts: start/stop, tunnels, copy-config actions
- src/mcp/server.ts: HTTP server, auth check, per-request McpServer (stateless by default)
- src/mcp/tools.ts, executionTools.ts, lspTools.ts: tool handlers; runTool() wraps each call
- src/mcp/toolDefinitions.ts: tool list, annotations, profiles lite/core/full
- src/hub/: a detached "Hub" process (on by default) that owns the tunnel and forwards to each VS Code window
- src/auth/: tokens (VS Code SecretStorage) and OAuth endpoints
- src/security/: PermissionManager, ApprovalQueue, autonomy policy, sensitive path rules
- src/execution/: command policy, command runner, process manager, checks, redaction
- src/context/: shared project memory; src/audit/: audit log; src/ui/: sidebar webview and status bar
- src/core/errors.ts: WorkspaceMCPError codes

COMMANDS
- npm run typecheck
- npm test   (node:test through tsx; test files sit beside sources as *.test.ts)
- npm run compile
The developer machine is Windows. Code must also work on macOS and Linux.

CONSTRAINTS
- TypeScript, VS Code Extension API, ESM-style imports with a .js suffix, zod for schemas. No new runtime dependency unless the task says so.
- Keep MCP backward compatible: never remove or rename a tool or an existing argument; new arguments are optional.
- Never bypass or weaken an approval gate. Destructive operations always require approval.
- New settings are named workspacemcp.*, default to the safe value, are declared in package.json, and security-related ones use "scope": "machine".
- Never log, print or return a token or file content that the task does not require.
- Follow the existing code style. Keep logic that needs testing in modules that do not import vscode, or test it through the project's vscode test stub if one exists in src/testing/.
- Read each file before editing it. Line numbers and names in this task describe version 1.1.0 and may have moved. If the code differs from the description, say so before changing anything.
- Change only what this task needs. If a dependency listed below has not been implemented, stop and say which one is missing.

TASK LB-P3-T05: Readable audit log viewer

PROBLEM
"View Audit Log" opens 50 lines of raw JSON.

DEPENDS ON (must already be merged)
LB-P2-T08, LB-P0-T16

LIKELY FILES
new `src/ui/auditView.ts`, `src/extension.ts`, `src/audit/auditEngine.ts`

STEPS
1. Webview table, newest first, 100 per page, with filters for session, client, tool, result and risk, plus text search.
2. Each row reads as a sentence; expand for details.
3. "Export" writes the filtered records to a JSON file chosen by the user.
4. Escape all values; nonce CSP; no inline handlers.

UI COPY (use these words)
- Row: "14:32 · Claude ran npm test · you allowed it · passed in 12 s"
- Empty: "Nothing recorded yet. Activity appears here when an AI chat uses WorkspaceMCP."
- Filtered empty: "No activity matches these filters." Button: "Clear filters"

ACCEPTANCE CRITERIA
- 5,000 records filter without freezing
- Hostile path text renders as text

VERIFICATION
- Unit test of the sentence formatter; manual

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
No effect on chats.

MAIN RISK
Large logs. Read and parse in pages.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P3-T06: One "Safety net" section

**Why:** Undo, file history and checkpoints are scattered, so users do not know how to recover. (Resolves LB-A-61)

**Scope:** `src/ui/connectorPanel.ts`, `src/history/ui/fileHistoryController.ts`, `src/connectionService.ts`

**Implementer steps:**

1. Section with three tiers: last change (Undo, Redo), single file (open history), whole project (checkpoints: create, list, preview, restore).
2. Each shows time, client and files.
3. Restore from the UI uses the same preview and automatic prior checkpoint as the tool.

**UI copy:**

- Heading: "Safety net"
- "Undo last change" · "See this file's history" · "Go back to a checkpoint"
- Empty: "No checkpoints yet. Ask your AI to create one before big changes, or create one now."
- Confirm: "Go back to {label}? {m} files change and {d} newer files are removed. We save the current state first."

**Acceptance criteria:**

- A user can restore a checkpoint without any command palette entry

**Verification:**

- Manual: edit with a chat, then recover through each tier

**On free chat tiers:** Recovery needs no chat quota.

**Dependencies:** LB-P2-T04

**Effort:** M · **Risk:** Confusing tiers. Order from smallest to largest.

**GEMINI WORK ORDER** (copy the whole block):

~~~~text
ROLE
You are a senior TypeScript engineer working on WorkspaceMCP. Implement exactly one task, described below.

PRODUCT
WorkspaceMCP is a VS Code extension (engine ^1.85) that turns the open folder into an MCP server on 127.0.0.1 that remote AI chats (Claude.ai, Gemini Web, ChatGPT, Grok, Kimi) call to read and edit files, run commands and use git. It can be exposed publicly through ngrok or a Cloudflare quick tunnel. Treat every MCP request as coming from an untrusted model.

REPOSITORY MAP
- src/extension.ts: activation and VS Code commands
- src/connectionService.ts: start/stop, tunnels, copy-config actions
- src/mcp/server.ts: HTTP server, auth check, per-request McpServer (stateless by default)
- src/mcp/tools.ts, executionTools.ts, lspTools.ts: tool handlers; runTool() wraps each call
- src/mcp/toolDefinitions.ts: tool list, annotations, profiles lite/core/full
- src/hub/: a detached "Hub" process (on by default) that owns the tunnel and forwards to each VS Code window
- src/auth/: tokens (VS Code SecretStorage) and OAuth endpoints
- src/security/: PermissionManager, ApprovalQueue, autonomy policy, sensitive path rules
- src/execution/: command policy, command runner, process manager, checks, redaction
- src/context/: shared project memory; src/audit/: audit log; src/ui/: sidebar webview and status bar
- src/core/errors.ts: WorkspaceMCPError codes

COMMANDS
- npm run typecheck
- npm test   (node:test through tsx; test files sit beside sources as *.test.ts)
- npm run compile
The developer machine is Windows. Code must also work on macOS and Linux.

CONSTRAINTS
- TypeScript, VS Code Extension API, ESM-style imports with a .js suffix, zod for schemas. No new runtime dependency unless the task says so.
- Keep MCP backward compatible: never remove or rename a tool or an existing argument; new arguments are optional.
- Never bypass or weaken an approval gate. Destructive operations always require approval.
- New settings are named workspacemcp.*, default to the safe value, are declared in package.json, and security-related ones use "scope": "machine".
- Never log, print or return a token or file content that the task does not require.
- Follow the existing code style. Keep logic that needs testing in modules that do not import vscode, or test it through the project's vscode test stub if one exists in src/testing/.
- Read each file before editing it. Line numbers and names in this task describe version 1.1.0 and may have moved. If the code differs from the description, say so before changing anything.
- Change only what this task needs. If a dependency listed below has not been implemented, stop and say which one is missing.

TASK LB-P3-T06: One "Safety net" section

PROBLEM
Undo, file history and checkpoints are scattered, so users do not know how to recover.

DEPENDS ON (must already be merged)
LB-P2-T04

LIKELY FILES
`src/ui/connectorPanel.ts`, `src/history/ui/fileHistoryController.ts`, `src/connectionService.ts`

STEPS
1. Section with three tiers: last change (Undo, Redo), single file (open history), whole project (checkpoints: create, list, preview, restore).
2. Each shows time, client and files.
3. Restore from the UI uses the same preview and automatic prior checkpoint as the tool.

UI COPY (use these words)
- Heading: "Safety net"
- "Undo last change" · "See this file's history" · "Go back to a checkpoint"
- Empty: "No checkpoints yet. Ask your AI to create one before big changes, or create one now."
- Confirm: "Go back to {label}? {m} files change and {d} newer files are removed. We save the current state first."

ACCEPTANCE CRITERIA
- A user can restore a checkpoint without any command palette entry

VERIFICATION
- Manual: edit with a chat, then recover through each tier

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Recovery needs no chat quota.

MAIN RISK
Confusing tiers. Order from smallest to largest.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P3-T07: Security explainer, complete permissions screen, accessibility

**Why:** Users are not told what a model can do, six tools are missing from the permissions screen, and keyboard support is unverified. (Resolves LB-A-60, LB-A-63, LB-A-64)

**Scope:** `src/ui/permissionsViewHtml.ts`, `src/ui/connectorPanel.ts`

**Implementer steps:**

1. Show a one-screen explainer before the first start, reachable later from the panel.
2. Render every tool category, including History, Files and LSP; a test fails if a tool is missing.
3. For tools that can never be auto-approved, show "Always asks" instead of "Always Allow". For read-only tools label the middle level "Default".
4. Use native radio inputs in fieldsets; visible focus; `aria-live="polite"` for pending approvals and connection state; check contrast in light, dark and high-contrast themes.
5. Turning Turbo Mode on asks for confirmation.

**UI copy:**

- "What your AI chat can do: read and edit files in this folder, and run commands you approve."
- "What it cannot do without asking: delete, open secret files, run new commands."
- "Remember: a command you approve runs on your computer and can reach anything you can."
- Button: "I understand, start"
- Turbo: "Turbo Mode stops most questions for 30 minutes. Use only on projects you can afford to reset." Buttons: "Turn on" · "Cancel"

**Acceptance criteria:**

- All tools appear
- Every control is reachable and operable by keyboard

**Verification:**

- Rendering test; manual keyboard and screen reader pass

**On free chat tiers:** No effect on chats.

**Dependencies:** LB-P0-T16

**Effort:** M · **Risk:** Overstating protection. Keep the third line.

**GEMINI WORK ORDER** (copy the whole block):

~~~~text
ROLE
You are a senior TypeScript engineer working on WorkspaceMCP. Implement exactly one task, described below.

PRODUCT
WorkspaceMCP is a VS Code extension (engine ^1.85) that turns the open folder into an MCP server on 127.0.0.1 that remote AI chats (Claude.ai, Gemini Web, ChatGPT, Grok, Kimi) call to read and edit files, run commands and use git. It can be exposed publicly through ngrok or a Cloudflare quick tunnel. Treat every MCP request as coming from an untrusted model.

REPOSITORY MAP
- src/extension.ts: activation and VS Code commands
- src/connectionService.ts: start/stop, tunnels, copy-config actions
- src/mcp/server.ts: HTTP server, auth check, per-request McpServer (stateless by default)
- src/mcp/tools.ts, executionTools.ts, lspTools.ts: tool handlers; runTool() wraps each call
- src/mcp/toolDefinitions.ts: tool list, annotations, profiles lite/core/full
- src/hub/: a detached "Hub" process (on by default) that owns the tunnel and forwards to each VS Code window
- src/auth/: tokens (VS Code SecretStorage) and OAuth endpoints
- src/security/: PermissionManager, ApprovalQueue, autonomy policy, sensitive path rules
- src/execution/: command policy, command runner, process manager, checks, redaction
- src/context/: shared project memory; src/audit/: audit log; src/ui/: sidebar webview and status bar
- src/core/errors.ts: WorkspaceMCPError codes

COMMANDS
- npm run typecheck
- npm test   (node:test through tsx; test files sit beside sources as *.test.ts)
- npm run compile
The developer machine is Windows. Code must also work on macOS and Linux.

CONSTRAINTS
- TypeScript, VS Code Extension API, ESM-style imports with a .js suffix, zod for schemas. No new runtime dependency unless the task says so.
- Keep MCP backward compatible: never remove or rename a tool or an existing argument; new arguments are optional.
- Never bypass or weaken an approval gate. Destructive operations always require approval.
- New settings are named workspacemcp.*, default to the safe value, are declared in package.json, and security-related ones use "scope": "machine".
- Never log, print or return a token or file content that the task does not require.
- Follow the existing code style. Keep logic that needs testing in modules that do not import vscode, or test it through the project's vscode test stub if one exists in src/testing/.
- Read each file before editing it. Line numbers and names in this task describe version 1.1.0 and may have moved. If the code differs from the description, say so before changing anything.
- Change only what this task needs. If a dependency listed below has not been implemented, stop and say which one is missing.

TASK LB-P3-T07: Security explainer, complete permissions screen, accessibility

PROBLEM
Users are not told what a model can do, six tools are missing from the permissions screen, and keyboard support is unverified.

DEPENDS ON (must already be merged)
LB-P0-T16

LIKELY FILES
`src/ui/permissionsViewHtml.ts`, `src/ui/connectorPanel.ts`

STEPS
1. Show a one-screen explainer before the first start, reachable later from the panel.
2. Render every tool category, including History, Files and LSP; a test fails if a tool is missing.
3. For tools that can never be auto-approved, show "Always asks" instead of "Always Allow". For read-only tools label the middle level "Default".
4. Use native radio inputs in fieldsets; visible focus; `aria-live="polite"` for pending approvals and connection state; check contrast in light, dark and high-contrast themes.
5. Turning Turbo Mode on asks for confirmation.

UI COPY (use these words)
- "What your AI chat can do: read and edit files in this folder, and run commands you approve."
- "What it cannot do without asking: delete, open secret files, run new commands."
- "Remember: a command you approve runs on your computer and can reach anything you can."
- Button: "I understand, start"
- Turbo: "Turbo Mode stops most questions for 30 minutes. Use only on projects you can afford to reset." Buttons: "Turn on" · "Cancel"

ACCEPTANCE CRITERIA
- All tools appear
- Every control is reachable and operable by keyboard

VERIFICATION
- Rendering test; manual keyboard and screen reader pass

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
No effect on chats.

MAIN RISK
Overstating protection. Keep the third line.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~
