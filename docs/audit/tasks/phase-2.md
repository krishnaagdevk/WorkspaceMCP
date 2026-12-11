# Phase 2: Agent-grade workflows

**Goal:** A fresh free-tier chat can pick up a project in one call and run checkpoint, small edit, check, fix, report without getting stuck.

**Exit criteria:**

- [ ] A new chat is oriented with one tool call
- [ ] Every error names a code and a next step
- [ ] A checkpoint restores the exact tree, including new files
- [ ] The five client prompt templates have each completed one real fix

---

## TASK LB-P2-T01: Structured errors with next-step hints

**Why:** Errors are free text, many have no hint, and the permission-denied hint tells the model to suggest Turbo Mode. (Resolves LB-A-3, LB-A-51)

**Scope:** `src/core/errors.ts`, `src/mcp/tools.ts`, `src/mcp/executionTools.ts`, `src/execution/httpClient.ts`, `src/workspace/search.ts`

**Implementer steps:**

1. Every failure returns the existing text line plus a second text block of JSON: `{error:{code, message, next_step, retryable}}`. Also set `structuredContent` to the same object.
2. Give every `WorkspaceMCPErrorCode` a `next_step`. Make the switch exhaustive so TypeScript fails when a code is added without one.
3. Convert plain `Error`s thrown by tools into coded errors.
4. Return blocked-tool errors through the same envelope and audit them.
5. Permission denied: "The user declined. Do not retry or work around it. Explain what you wanted to change and ask how to proceed." Remove every mention of Turbo Mode from model-facing text.
6. Edit mismatch errors give the closest matching line numbers, never for sensitive files without read approval.

**Acceptance criteria:**

- A test iterates all codes and finds a non-empty `next_step`
- No response contains "Turbo"

**Verification:**

- Unit and harness tests

**On free chat tiers:** Fewer blind retries.

**Dependencies:** LB-P0-T09

**Effort:** M · **Risk:** A client shows the JSON to the user. It is short and readable.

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

TASK LB-P2-T01: Structured errors with next-step hints

PROBLEM
Errors are free text, many have no hint, and the permission-denied hint tells the model to suggest Turbo Mode.

DEPENDS ON (must already be merged)
LB-P0-T09

LIKELY FILES
`src/core/errors.ts`, `src/mcp/tools.ts`, `src/mcp/executionTools.ts`, `src/execution/httpClient.ts`, `src/workspace/search.ts`

STEPS
1. Every failure returns the existing text line plus a second text block of JSON: `{error:{code, message, next_step, retryable}}`. Also set `structuredContent` to the same object.
2. Give every `WorkspaceMCPErrorCode` a `next_step`. Make the switch exhaustive so TypeScript fails when a code is added without one.
3. Convert plain `Error`s thrown by tools into coded errors.
4. Return blocked-tool errors through the same envelope and audit them.
5. Permission denied: "The user declined. Do not retry or work around it. Explain what you wanted to change and ask how to proceed." Remove every mention of Turbo Mode from model-facing text.
6. Edit mismatch errors give the closest matching line numbers, never for sensitive files without read approval.

ACCEPTANCE CRITERIA
- A test iterates all codes and finds a non-empty `next_step`
- No response contains "Turbo"

VERIFICATION
- Unit and harness tests

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Fewer blind retries.

MAIN RISK
A client shows the JSON to the user. It is short and readable.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P2-T02: Make run_checks the loop's verification primitive

**Why:** The agent loop needs one budgeted call that says what failed and where. (Resolves LB-A-52)

**Scope:** `src/execution/checksRunner.ts`, `src/execution/testParsers.ts`, `src/execution/checkDetector.ts`, `src/mcp/executionTools.ts`

**Implementer steps:**

1. Result: `{status, allPassed, summary, stages[], failures_total, next_step, budget}`. `summary` is one line such as "typecheck passed, test failed (2 of 189)".
2. Return at most 10 failures, deduplicated by file and message, each with file, line and a message under 300 characters.
3. Add `only: "failed"` to rerun stages that failed last time.
4. Detect extra scripts `type-check`, `tsc`, `test:unit`. Allow an override file `.workspacemcp/checks.json` (`{"typecheck":"…","test":"…"}`) whose commands go through the same approval fingerprint.
5. Include in the result whether files changed since the previous run.

**Acceptance criteria:**

- A failing project returns file and line within 4,000 characters
- Passing output is under 600 characters

**Verification:**

- Fixtures for tsc, eslint, node:test, jest and pytest output

**On free chat tiers:** One call replaces typecheck, test and log reading.

**Dependencies:** LB-P0-T10, LB-P1-T03, LB-P1-T05

**Effort:** M · **Risk:** Parser gaps. The output tail from P0-T10 remains as fallback.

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

TASK LB-P2-T02: Make run_checks the loop's verification primitive

PROBLEM
The agent loop needs one budgeted call that says what failed and where.

DEPENDS ON (must already be merged)
LB-P0-T10, LB-P1-T03, LB-P1-T05

LIKELY FILES
`src/execution/checksRunner.ts`, `src/execution/testParsers.ts`, `src/execution/checkDetector.ts`, `src/mcp/executionTools.ts`

STEPS
1. Result: `{status, allPassed, summary, stages[], failures_total, next_step, budget}`. `summary` is one line such as "typecheck passed, test failed (2 of 189)".
2. Return at most 10 failures, deduplicated by file and message, each with file, line and a message under 300 characters.
3. Add `only: "failed"` to rerun stages that failed last time.
4. Detect extra scripts `type-check`, `tsc`, `test:unit`. Allow an override file `.workspacemcp/checks.json` (`{"typecheck":"…","test":"…"}`) whose commands go through the same approval fingerprint.
5. Include in the result whether files changed since the previous run.

ACCEPTANCE CRITERIA
- A failing project returns file and line within 4,000 characters
- Passing output is under 600 characters

VERIFICATION
- Fixtures for tsc, eslint, node:test, jest and pytest output

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
One call replaces typecheck, test and log reading.

MAIN RISK
Parser gaps. The output tail from P0-T10 remains as fallback.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P2-T03: Patch dry run and one-glance approval

**Why:** A multi-file patch raises one dialog per file with no overview, duplicate targets are not rejected and rollback failures are hidden. (Resolves LB-A-21)

**Scope:** `src/mcp/tools.ts` (apply_patch), `src/workspace/editing.ts`, `src/security/permissionManager.ts`

**Implementer steps:**

1. Add `dry_run: boolean`. It validates everything and returns `{operations:[{path, action, added, removed}], warnings}` without prompting or writing.
2. Reject patches with two operations on one path, or a move target equal to another operation's path.
3. Ask once for the whole patch, listing every operation and opening diffs on request. Deletes and sensitive files are listed first and marked, and the dialog is high-risk if any exist.
4. Verify all hashes immediately before the first write. If rollback fails, say which files are left changed with code `PARTIAL_APPLY`.
5. Record one undo batch and file history for every file.

**UI copy:**

- "{client} wants to change {n} files: {a} edited, {c} created, {d} DELETED."
- Buttons: "Apply all" · "Show diffs" · "Deny"

**Acceptance criteria:**

- A five-file patch shows one dialog
- A dry run changes nothing and prompts nothing
- An injected failure on file 3 restores files 1 and 2

**Verification:**

- Harness tests including injected failure

**On free chat tiers:** One approval instead of many avoids mid-patch time-outs.

**Dependencies:** LB-P0-T07, LB-P0-T09

**Effort:** M · **Risk:** A single click covers more. Deletes are called out in capitals and keep high-risk status.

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

TASK LB-P2-T03: Patch dry run and one-glance approval

PROBLEM
A multi-file patch raises one dialog per file with no overview, duplicate targets are not rejected and rollback failures are hidden.

DEPENDS ON (must already be merged)
LB-P0-T07, LB-P0-T09

LIKELY FILES
`src/mcp/tools.ts` (apply_patch), `src/workspace/editing.ts`, `src/security/permissionManager.ts`

STEPS
1. Add `dry_run: boolean`. It validates everything and returns `{operations:[{path, action, added, removed}], warnings}` without prompting or writing.
2. Reject patches with two operations on one path, or a move target equal to another operation's path.
3. Ask once for the whole patch, listing every operation and opening diffs on request. Deletes and sensitive files are listed first and marked, and the dialog is high-risk if any exist.
4. Verify all hashes immediately before the first write. If rollback fails, say which files are left changed with code `PARTIAL_APPLY`.
5. Record one undo batch and file history for every file.

UI COPY (use these words)
- "{client} wants to change {n} files: {a} edited, {c} created, {d} DELETED."
- Buttons: "Apply all" · "Show diffs" · "Deny"

ACCEPTANCE CRITERIA
- A five-file patch shows one dialog
- A dry run changes nothing and prompts nothing
- An injected failure on file 3 restores files 1 and 2

VERIFICATION
- Harness tests including injected failure

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
One approval instead of many avoids mid-patch time-outs.

MAIN RISK
A single click covers more. Deletes are called out in capitals and keep high-risk status.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P2-T04: Checkpoints and undo that restore what they claim

**Why:** Checkpoints skip untracked files, restore leaves new files behind, a new chat cannot list them, and undo can half-apply. (Resolves LB-A-42, LB-A-43)

**Scope:** `src/git/checkpoint.ts`, `src/mcp/executionTools.ts`, `src/mcp/toolDefinitions.ts`, `src/workspace/undoExecutor.ts`, `src/mcp/lspTools.ts`

**Implementer steps:**

1. Create checkpoints with a temporary index (`GIT_INDEX_FILE`): `git add -A`, `git write-tree`, `git commit-tree`, store under `refs/workspacemcp/checkpoints/`. Never touch the user's index or stash.
2. Exclude ignored files and sensitive paths, and say which were excluded.
3. Restore: first create an automatic "before-restore" checkpoint, then make the working tree match, removing files created since, but never ignored or excluded files. Require approval listing modified, restored and removed files.
4. Add read-only tool `list_checkpoints` (newest 20). Keep the last 30 refs.
5. Non-git folders return `NOT_A_GIT_REPO` with a hint to use `undo_edit`.
6. Undo: validate every snapshot before changing anything. Warn when a directory delete is too large to snapshot, in the approval dialog itself. Add `format_file` and `lsp_rename` to file history.

**Acceptance criteria:**

- Create, add a new file, edit another, restore: the tree equals the checkpoint
- The user's staged changes are unchanged by creating a checkpoint
- A conflicted multi-file undo changes nothing

**Verification:**

- Tests on temporary git repos, including on Windows

**On free chat tiers:** A new chat can list and restore without remembering ids.

**Dependencies:** LB-P0-T07

**Effort:** L · **Risk:** Restore removes files. The preview, approval and automatic prior checkpoint protect them.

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

TASK LB-P2-T04: Checkpoints and undo that restore what they claim

PROBLEM
Checkpoints skip untracked files, restore leaves new files behind, a new chat cannot list them, and undo can half-apply.

DEPENDS ON (must already be merged)
LB-P0-T07

LIKELY FILES
`src/git/checkpoint.ts`, `src/mcp/executionTools.ts`, `src/mcp/toolDefinitions.ts`, `src/workspace/undoExecutor.ts`, `src/mcp/lspTools.ts`

STEPS
1. Create checkpoints with a temporary index (`GIT_INDEX_FILE`): `git add -A`, `git write-tree`, `git commit-tree`, store under `refs/workspacemcp/checkpoints/`. Never touch the user's index or stash.
2. Exclude ignored files and sensitive paths, and say which were excluded.
3. Restore: first create an automatic "before-restore" checkpoint, then make the working tree match, removing files created since, but never ignored or excluded files. Require approval listing modified, restored and removed files.
4. Add read-only tool `list_checkpoints` (newest 20). Keep the last 30 refs.
5. Non-git folders return `NOT_A_GIT_REPO` with a hint to use `undo_edit`.
6. Undo: validate every snapshot before changing anything. Warn when a directory delete is too large to snapshot, in the approval dialog itself. Add `format_file` and `lsp_rename` to file history.

ACCEPTANCE CRITERIA
- Create, add a new file, edit another, restore: the tree equals the checkpoint
- The user's staged changes are unchanged by creating a checkpoint
- A conflicted multi-file undo changes nothing

VERIFICATION
- Tests on temporary git repos, including on Windows

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
A new chat can list and restore without remembering ids.

MAIN RISK
Restore removes files. The preview, approval and automatic prior checkpoint protect them.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P2-T05: Project context version 2

**Why:** Context has no version control, search or decision status, grows without limit and can be silently wiped by a corrupt file. (Resolves LB-A-44, LB-A-55)

**Scope:** `src/context/projectContext.ts`, `src/context/contextEngine.ts`, `src/context/handoffPrompt.ts`, `src/mcp/tools.ts`

**Implementer steps:**

1. Add `revision` (integer). `update_project_context` accepts `expected_revision`; on mismatch return `CONTEXT_CONFLICT` with the current revision and changed fields. Omitting it keeps today's behaviour.
2. Decisions gain `tags: string[]`, `status: "proposed"|"accepted"|"superseded"`, `supersedes?`. Existing entries load as accepted.
3. `get_project_context` gains optional `query`, `tags`, `section`, `limit`; default response under 4,000 characters with counts of what was left out.
4. On unreadable JSON, copy the file to `.corrupt-<time>`, notify the user, then start fresh.
5. Add command "WorkspaceMCP: Export project memory to repo" writing `.workspacemcp/context.md`.

**Acceptance criteria:**

- Two updates with the same expected revision: the second gets `CONTEXT_CONFLICT`
- A version 1 file loads with nothing lost

**Verification:**

- Extend `contextEngine.test.ts` with migration and conflict cases

**On free chat tiers:** Smaller reads, and several chats can share one memory safely.

**Dependencies:** LB-P0-T01

**Effort:** L · **Risk:** Migration bugs. Back up the v1 file once before first write.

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

TASK LB-P2-T05: Project context version 2

PROBLEM
Context has no version control, search or decision status, grows without limit and can be silently wiped by a corrupt file.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/context/projectContext.ts`, `src/context/contextEngine.ts`, `src/context/handoffPrompt.ts`, `src/mcp/tools.ts`

STEPS
1. Add `revision` (integer). `update_project_context` accepts `expected_revision`; on mismatch return `CONTEXT_CONFLICT` with the current revision and changed fields. Omitting it keeps today's behaviour.
2. Decisions gain `tags: string[]`, `status: "proposed"|"accepted"|"superseded"`, `supersedes?`. Existing entries load as accepted.
3. `get_project_context` gains optional `query`, `tags`, `section`, `limit`; default response under 4,000 characters with counts of what was left out.
4. On unreadable JSON, copy the file to `.corrupt-<time>`, notify the user, then start fresh.
5. Add command "WorkspaceMCP: Export project memory to repo" writing `.workspacemcp/context.md`.

ACCEPTANCE CRITERIA
- Two updates with the same expected revision: the second gets `CONTEXT_CONFLICT`
- A version 1 file loads with nothing lost

VERIFICATION
- Extend `contextEngine.test.ts` with migration and conflict cases

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Smaller reads, and several chats can share one memory safely.

MAIN RISK
Migration bugs. Back up the v1 file once before first write.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P2-T06: One-call session bootstrap

**Why:** Free chats reset often and spend several calls reorienting. (Resolves LB-A-49)

**Scope:** `src/mcp/tools.ts`, `src/mcp/toolDefinitions.ts`, `src/mcp/server.ts`, `src/context/handoffPrompt.ts`

**Implementer steps:**

1. Add read-only tool `start_session` with optional `project`: returns project name and kind, branch, short git status, active objective and task, up to 5 todos, up to 5 accepted decisions, available checks, latest checkpoint, last check status, rules for this client, and `next_step`. Under 5,000 characters.
2. Put it first in `tools/list` and in every profile.
3. Register an MCP prompt of the same content for clients that support prompts.

**Acceptance criteria:**

- One call returns every listed field or an explicit empty value

**Verification:**

- Harness test with and without git

**On free chat tiers:** Saves three to five calls per new chat.

**Dependencies:** LB-P1-T05, LB-P2-T05

**Effort:** S · **Risk:** Stale memory misleads. Include `lastUpdated` and the instruction to verify with git.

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

TASK LB-P2-T06: One-call session bootstrap

PROBLEM
Free chats reset often and spend several calls reorienting.

DEPENDS ON (must already be merged)
LB-P1-T05, LB-P2-T05

LIKELY FILES
`src/mcp/tools.ts`, `src/mcp/toolDefinitions.ts`, `src/mcp/server.ts`, `src/context/handoffPrompt.ts`

STEPS
1. Add read-only tool `start_session` with optional `project`: returns project name and kind, branch, short git status, active objective and task, up to 5 todos, up to 5 accepted decisions, available checks, latest checkpoint, last check status, rules for this client, and `next_step`. Under 5,000 characters.
2. Put it first in `tools/list` and in every profile.
3. Register an MCP prompt of the same content for clients that support prompts.

ACCEPTANCE CRITERIA
- One call returns every listed field or an explicit empty value

VERIFICATION
- Harness test with and without git

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Saves three to five calls per new chat.

MAIN RISK
Stale memory misleads. Include `lastUpdated` and the instruction to verify with git.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P2-T07: Copy-paste agent prompt templates per client

**Why:** The plan-edit-test loop runs in the chat, so each client needs instructions that enforce the discipline. (Resolves LB-A-66)

**Scope:** new `src/context/agentTemplates.ts`, `src/ui/connectorPanel.ts`, `src/extension.ts`, `package.json` commands, new `docs/clients/*.md`

**Implementer steps:**

1. Templates for Claude Project instructions, Gemini Gem, ChatGPT custom instructions, Grok and Kimi. Each under 1,500 characters. No tokens or URLs.
2. Common loop: 1 call start_session. 2 state a short plan. 3 create_checkpoint. 4 read before editing; small diffs with edit_file or apply_patch. 5 run_checks. 6 fix, at most 3 attempts, then stop and ask. 7 update_project_context with what is done and what is next. 8 report what changed and what is unverified.
3. Free-tier rules: batch reads; poll jobs rather than rerunning; never retry a denied action; before the quota runs out, save next steps to project context.
4. Add guidance on splitting work: planning and review in one client, mechanical edits in another, always handing over through project context.
5. Command "WorkspaceMCP: Copy agent instructions" with a client picker.

**UI copy:**

- Button: "Copy instructions for…" then "Claude Project", "Gemini Gem", "ChatGPT", "Grok", "Kimi"
- Toast: "Copied. Paste into {where}." for example "your Claude Project's custom instructions"

**Acceptance criteria:**

- Each template names only tools present in that client's default profile (checked by a test)

**Verification:**

- Test for tool names and length; one real task per client

**On free chat tiers:** Written for strict quotas.

**Dependencies:** LB-P2-T06

**Effort:** M · **Risk:** Client menus change. Keep click paths in docs, not code.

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

TASK LB-P2-T07: Copy-paste agent prompt templates per client

PROBLEM
The plan-edit-test loop runs in the chat, so each client needs instructions that enforce the discipline.

DEPENDS ON (must already be merged)
LB-P2-T06

LIKELY FILES
new `src/context/agentTemplates.ts`, `src/ui/connectorPanel.ts`, `src/extension.ts`, `package.json` commands, new `docs/clients/*.md`

STEPS
1. Templates for Claude Project instructions, Gemini Gem, ChatGPT custom instructions, Grok and Kimi. Each under 1,500 characters. No tokens or URLs.
2. Common loop: 1 call start_session. 2 state a short plan. 3 create_checkpoint. 4 read before editing; small diffs with edit_file or apply_patch. 5 run_checks. 6 fix, at most 3 attempts, then stop and ask. 7 update_project_context with what is done and what is next. 8 report what changed and what is unverified.
3. Free-tier rules: batch reads; poll jobs rather than rerunning; never retry a denied action; before the quota runs out, save next steps to project context.
4. Add guidance on splitting work: planning and review in one client, mechanical edits in another, always handing over through project context.
5. Command "WorkspaceMCP: Copy agent instructions" with a client picker.

UI COPY (use these words)
- Button: "Copy instructions for…" then "Claude Project", "Gemini Gem", "ChatGPT", "Grok", "Kimi"
- Toast: "Copied. Paste into {where}." for example "your Claude Project's custom instructions"

ACCEPTANCE CRITERIA
- Each template names only tools present in that client's default profile (checked by a test)

VERIFICATION
- Test for tool names and length; one real task per client

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Written for strict quotas.

MAIN RISK
Client menus change. Keep click paths in docs, not code.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P2-T08: Session attribution and a useful audit record

**Why:** The audit log omits the command that ran, who approved it and which chat sent it. (Resolves LB-A-33)

**Scope:** `src/mcp/server.ts`, `src/hub/hubServer.ts`, `src/mcp/tools.ts`, `src/audit/auditEngine.ts`, `src/audit/activityBus.ts`, `src/security/permissionManager.ts`, `src/mcp/transport.ts`

**Implementer steps:**

1. Read optional header `X-WorkspaceMCP-Session` (max 64 chars, `[A-Za-z0-9_-]`); add it to CORS allowed headers. Also accept an optional `session` argument returned by `start_session`, since chat UIs cannot set headers. Without either, group by token id and 30-minute idle gaps.
2. Add to each record: `sessionId`, `tokenId`, `tokenName`, `risk`, `decision: "auto"|"session-grant"|"user-allow"|"user-deny"|"timeout"|"policy"`, `command` (redacted, 500 chars), `files[]`, `exitCode`.
3. Audit blocked calls, approvals, token changes, setting changes to autonomy, and log clearing.
4. Never record file contents or tokens. Rotate to keep at most 5 MB across two files.

**Acceptance criteria:**

- A `run_command` record contains the command and the decision source
- No record contains a registered literal secret

**Verification:**

- Harness tests reading the log

**On free chat tiers:** No extra calls.

**Dependencies:** LB-P0-T15

**Effort:** M · **Risk:** Commands may embed secrets. Redaction from P0-T06 runs first.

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

TASK LB-P2-T08: Session attribution and a useful audit record

PROBLEM
The audit log omits the command that ran, who approved it and which chat sent it.

DEPENDS ON (must already be merged)
LB-P0-T15

LIKELY FILES
`src/mcp/server.ts`, `src/hub/hubServer.ts`, `src/mcp/tools.ts`, `src/audit/auditEngine.ts`, `src/audit/activityBus.ts`, `src/security/permissionManager.ts`, `src/mcp/transport.ts`

STEPS
1. Read optional header `X-WorkspaceMCP-Session` (max 64 chars, `[A-Za-z0-9_-]`); add it to CORS allowed headers. Also accept an optional `session` argument returned by `start_session`, since chat UIs cannot set headers. Without either, group by token id and 30-minute idle gaps.
2. Add to each record: `sessionId`, `tokenId`, `tokenName`, `risk`, `decision: "auto"|"session-grant"|"user-allow"|"user-deny"|"timeout"|"policy"`, `command` (redacted, 500 chars), `files[]`, `exitCode`.
3. Audit blocked calls, approvals, token changes, setting changes to autonomy, and log clearing.
4. Never record file contents or tokens. Rotate to keep at most 5 MB across two files.

ACCEPTANCE CRITERIA
- A `run_command` record contains the command and the decision source
- No record contains a registered literal secret

VERIFICATION
- Harness tests reading the log

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
No extra calls.

MAIN RISK
Commands may embed secrets. Redaction from P0-T06 runs first.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~
