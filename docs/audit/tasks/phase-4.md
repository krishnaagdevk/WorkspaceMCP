# Phase 4: Advanced and polish

**Goal:** Switching between free chats and projects is routine, and the docs match the product.

**Exit criteria:**

- [ ] Work started in one client finishes in another without retyping context
- [ ] Two open projects are never confused
- [ ] README claims are covered by tests or removed

---

## TASK LB-P4-T01: Hand work from one chat to another

**Why:** Free quotas end mid-task, and the next chat must continue from a known point. (Resolves LB-A-49)

**Scope:** `src/context/contextEngine.ts`, `src/context/handoffPrompt.ts`, `src/mcp/tools.ts`, `src/ui/connectorPanel.ts`

**Implementer steps:**

1. Add optional `handoff` object to `update_project_context`: `{done[], next_step, open_questions[], checkpoint_id?, verified: boolean}`.
2. `start_session` shows the latest handoff first.
3. Sidebar button "Continue in another chat" copies a short prompt built from it and suggests a client you have connected that has been idle longest. WorkspaceMCP cannot know a chat's quota, so never claim to.
4. If no handoff was written, build one from git status, recent files and last check, and label it automatic.

**UI copy:**

- Button: "Continue in another chat"
- Toast: "Handoff copied. Open {client} and paste it."

**Acceptance criteria:**

- After a handoff, a different client's `start_session` returns the same next step

**Verification:**

- Harness test with two tokens

**On free chat tiers:** This is the fallback chain for rate limits.

**Dependencies:** LB-P2-T05, LB-P2-T06

**Effort:** M · **Risk:** Stale handoff. Show its age.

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

TASK LB-P4-T01: Hand work from one chat to another

PROBLEM
Free quotas end mid-task, and the next chat must continue from a known point.

DEPENDS ON (must already be merged)
LB-P2-T05, LB-P2-T06

LIKELY FILES
`src/context/contextEngine.ts`, `src/context/handoffPrompt.ts`, `src/mcp/tools.ts`, `src/ui/connectorPanel.ts`

STEPS
1. Add optional `handoff` object to `update_project_context`: `{done[], next_step, open_questions[], checkpoint_id?, verified: boolean}`.
2. `start_session` shows the latest handoff first.
3. Sidebar button "Continue in another chat" copies a short prompt built from it and suggests a client you have connected that has been idle longest. WorkspaceMCP cannot know a chat's quota, so never claim to.
4. If no handoff was written, build one from git status, recent files and last check, and label it automatic.

UI COPY (use these words)
- Button: "Continue in another chat"
- Toast: "Handoff copied. Open {client} and paste it."

ACCEPTANCE CRITERIA
- After a handoff, a different client's `start_session` returns the same next step

VERIFICATION
- Harness test with two tokens

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
This is the fallback chain for rate limits.

MAIN RISK
Stale handoff. Show its age.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P4-T02: Multi-project Hub consistency

**Why:** In Hub mode, `tools/list` goes to whichever window sent the latest heartbeat, so the list can change between calls, and each window runs git every 5 seconds. (Resolves LB-A-1)

**Scope:** `src/hub/hubServer.ts`, `src/hub/resolveRoute.ts`, `src/connectionService.ts`

**Implementer steps:**

1. Route `initialize` and `tools/list` to a stable window (earliest registered) and fail over only when it closes. Warn if windows run different extension versions or profiles.
2. Return the project choice list in `PROJECT_REQUIRED` errors in the shared error envelope.
3. Heartbeat stays 5 s; refresh git branch and dirty state only every 60 s or on window focus.

**Acceptance criteria:**

- Ten `tools/list` calls with two windows return identical results

**Verification:**

- Extend `resolveRoute.test.ts` and `hubServer.test.ts`

**On free chat tiers:** A stable tool list avoids connector re-approval.

**Dependencies:** LB-P1-T01, LB-P0-T13

**Effort:** M · **Risk:** The stable window is hidden. Choose only exposed windows.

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

TASK LB-P4-T02: Multi-project Hub consistency

PROBLEM
In Hub mode, `tools/list` goes to whichever window sent the latest heartbeat, so the list can change between calls, and each window runs git every 5 seconds.

DEPENDS ON (must already be merged)
LB-P1-T01, LB-P0-T13

LIKELY FILES
`src/hub/hubServer.ts`, `src/hub/resolveRoute.ts`, `src/connectionService.ts`

STEPS
1. Route `initialize` and `tools/list` to a stable window (earliest registered) and fail over only when it closes. Warn if windows run different extension versions or profiles.
2. Return the project choice list in `PROJECT_REQUIRED` errors in the shared error envelope.
3. Heartbeat stays 5 s; refresh git branch and dirty state only every 60 s or on window focus.

ACCEPTANCE CRITERIA
- Ten `tools/list` calls with two windows return identical results

VERIFICATION
- Extend `resolveRoute.test.ts` and `hubServer.test.ts`

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
A stable tool list avoids connector re-approval.

MAIN RISK
The stable window is hidden. Choose only exposed windows.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P4-T03: Make the docs match the product

**Why:** The README promises behaviour the code does not have, and troubleshooting and plain security docs are missing. (Resolves LB-A-65, LB-A-66)

**Scope:** `README.md`, `docs/clients/`, new `docs/TROUBLESHOOTING.md`, new `docs/SECURITY.md`, `scripts/sync-readme-tools.mjs`

**Implementer steps:**

1. Correct auto-start, static-domain fallback, status bar labels, default tool set and approval rules. Check every sentence against the code.
2. One page per client: Claude.ai, Gemini Web, Gemini CLI, ChatGPT, Grok, Kimi, generic. State the date each was last verified; mark unverified steps as unverified.
3. Troubleshooting table: symptom, cause, fix, covering 401, address changed, no tools shown, approval timed out, port busy, tunnel failure, project mismatch.
4. Security page in plain language, including that an approved command is not sandboxed.
5. Generate the tool table per profile.

**Acceptance criteria:**

- No README claim contradicts behaviour
- `npm run docs:tools` produces no diff after running

**Verification:**

- Follow each guide on a clean machine or profile

**On free chat tiers:** Guides state each client's observed limits.

**Dependencies:** LB-P0-T18, LB-P1-T01, LB-P2-T07

**Effort:** M · **Risk:** Docs rot. The generated table and dated pages limit it.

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

TASK LB-P4-T03: Make the docs match the product

PROBLEM
The README promises behaviour the code does not have, and troubleshooting and plain security docs are missing.

DEPENDS ON (must already be merged)
LB-P0-T18, LB-P1-T01, LB-P2-T07

LIKELY FILES
`README.md`, `docs/clients/`, new `docs/TROUBLESHOOTING.md`, new `docs/SECURITY.md`, `scripts/sync-readme-tools.mjs`

STEPS
1. Correct auto-start, static-domain fallback, status bar labels, default tool set and approval rules. Check every sentence against the code.
2. One page per client: Claude.ai, Gemini Web, Gemini CLI, ChatGPT, Grok, Kimi, generic. State the date each was last verified; mark unverified steps as unverified.
3. Troubleshooting table: symptom, cause, fix, covering 401, address changed, no tools shown, approval timed out, port busy, tunnel failure, project mismatch.
4. Security page in plain language, including that an approved command is not sandboxed.
5. Generate the tool table per profile.

ACCEPTANCE CRITERIA
- No README claim contradicts behaviour
- `npm run docs:tools` produces no diff after running

VERIFICATION
- Follow each guide on a clean machine or profile

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Guides state each client's observed limits.

MAIN RISK
Docs rot. The generated table and dated pages limit it.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~
