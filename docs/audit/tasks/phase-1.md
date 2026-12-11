# Phase 1: Free-tier client fitness

**Goal:** Each chat client gets a small tool set, fast bounded responses and no lost work to timeouts.

**Exit criteria:**

- [ ] `tools/list` for the default profile is under 24,000 bytes
- [ ] No tool call runs longer than 30 s by default
- [ ] No default response exceeds 12,000 characters
- [ ] Claude.ai, Gemini Web, ChatGPT, Grok and Kimi each connected and recorded in `docs/clients/compat.md`

---

## TASK LB-P1-T01: Tool profiles that work, with endpoint variants per client

**Why:** Per-client profile selection is dead code, every client gets 40 tools (35 KB), and the default set cannot create checkpoints. (Resolves LB-A-1, LB-A-4, LB-A-45, LB-A-48)

**Scope:** `src/mcp/toolDefinitions.ts`, `src/mcp/server.ts`, `src/hub/hubServer.ts`, `src/connectionService.ts`, `docs/clients/compat.md`

**Implementer steps:**

1. Define `lite` (exactly 15): start_session (added in P2-T06; until then get_project_context), read_files, search_file, glob_files, edit_file, apply_patch, create_file, run_command, run_checks, git_status, git_diff, create_checkpoint, restore_checkpoint, wait_for_process_output (needed to poll long jobs), update_project_context.
2. Define `core`: lite plus list_projects, get_project_context, read_file, list_directory, write_file, delete_file, move_file, undo_edit, run_tests, start_process, stop_process, get_diagnostics, get_repo_map, add_project_decision, get_workspace_info.
3. `full`: all tools. Never rename or remove a tool.
4. Serve `/mcp/lite`, `/mcp/core`, `/mcp/full` in the window server and the Hub (also under `/p/<slug>/mcp/<profile>`). `/mcp` keeps using the `workspacemcp.toolProfile` setting.
5. Profile precedence: path, then token's saved profile, then setting. Resolve before registering tools. Token scope (P0-T15) further filters.
6. Starting defaults per client: Claude.ai core, ChatGPT core, Gemini Web lite, Grok lite, Kimi lite. "Copy URL for {client}" uses the matching path.
7. Record in `docs/clients/compat.md`, per client: date, profile tried, tools shown, call time-out observed, approval behaviour, notes. Leave a field blank rather than guessing.

**UI copy:**

- Health line: "{n} tools offered to {client} ({profile} set)"

**Acceptance criteria:**

- `/mcp/lite` lists exactly the 15 names; `/mcp` behaves as before for the same setting
- Every profile that can edit can also create and restore checkpoints
- A unit test fails if `lite` exceeds 15,000 bytes of `tools/list`

**Verification:**

- Harness tests per path; manual connect per client

**On free chat tiers:** Cuts fixed context cost from about 8,900 tokens to about 3,500 on lite.

**Dependencies:** LB-P0-T15

**Effort:** M · **Risk:** Existing core users lose some LSP tools. `/mcp/full` remains; announce in the changelog.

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

TASK LB-P1-T01: Tool profiles that work, with endpoint variants per client

PROBLEM
Per-client profile selection is dead code, every client gets 40 tools (35 KB), and the default set cannot create checkpoints.

DEPENDS ON (must already be merged)
LB-P0-T15

LIKELY FILES
`src/mcp/toolDefinitions.ts`, `src/mcp/server.ts`, `src/hub/hubServer.ts`, `src/connectionService.ts`, `docs/clients/compat.md`

STEPS
1. Define `lite` (exactly 15): start_session (added in P2-T06; until then get_project_context), read_files, search_file, glob_files, edit_file, apply_patch, create_file, run_command, run_checks, git_status, git_diff, create_checkpoint, restore_checkpoint, wait_for_process_output (needed to poll long jobs), update_project_context.
2. Define `core`: lite plus list_projects, get_project_context, read_file, list_directory, write_file, delete_file, move_file, undo_edit, run_tests, start_process, stop_process, get_diagnostics, get_repo_map, add_project_decision, get_workspace_info.
3. `full`: all tools. Never rename or remove a tool.
4. Serve `/mcp/lite`, `/mcp/core`, `/mcp/full` in the window server and the Hub (also under `/p/<slug>/mcp/<profile>`). `/mcp` keeps using the `workspacemcp.toolProfile` setting.
5. Profile precedence: path, then token's saved profile, then setting. Resolve before registering tools. Token scope (P0-T15) further filters.
6. Starting defaults per client: Claude.ai core, ChatGPT core, Gemini Web lite, Grok lite, Kimi lite. "Copy URL for {client}" uses the matching path.
7. Record in `docs/clients/compat.md`, per client: date, profile tried, tools shown, call time-out observed, approval behaviour, notes. Leave a field blank rather than guessing.

UI COPY (use these words)
- Health line: "{n} tools offered to {client} ({profile} set)"

ACCEPTANCE CRITERIA
- `/mcp/lite` lists exactly the 15 names; `/mcp` behaves as before for the same setting
- Every profile that can edit can also create and restore checkpoints
- A unit test fails if `lite` exceeds 15,000 bytes of `tools/list`

VERIFICATION
- Harness tests per path; manual connect per client

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Cuts fixed context cost from about 8,900 tokens to about 3,500 on lite.

MAIN RISK
Existing core users lose some LSP tools. `/mcp/full` remains; announce in the changelog.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P1-T02: Compact tool schemas and send real instructions

**Why:** Guidance for the model sits in a field clients ignore, descriptions are verbose, and parameter names are inconsistent. (Resolves LB-A-2, LB-A-53)

**Scope:** `src/mcp/server.ts`, `src/mcp/tools.ts`, `src/mcp/executionTools.ts`, `src/mcp/lspTools.ts`

**Implementer steps:**

1. Pass `instructions` (under 800 characters) as the second argument of `new McpServer`: project selection, read before edit, checkpoint before multi-file work, `run_checks` after edits, report failures honestly.
2. Add the `project` parameter only when the Hub has two or more exposed projects.
3. Shorten each tool description to one sentence under 160 characters that says when to use it and, for edit tools, which to prefer: `edit_file` for one file, `apply_patch` for several.
4. Accept both spellings for existing parameters (`process_id` and `processId`, `max_results` and `maxResults`) while documenting one.

**Acceptance criteria:**

- Core `tools/list` is under 24,000 bytes
- Old argument names still work

**Verification:**

- Size test; harness calls with both spellings

**On free chat tiers:** Less context used on every turn.

**Dependencies:** LB-P1-T01

**Effort:** M · **Risk:** Shorter text hurts tool choice. Run the same short edit-and-check task in two chat clients before and after.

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

TASK LB-P1-T02: Compact tool schemas and send real instructions

PROBLEM
Guidance for the model sits in a field clients ignore, descriptions are verbose, and parameter names are inconsistent.

DEPENDS ON (must already be merged)
LB-P1-T01

LIKELY FILES
`src/mcp/server.ts`, `src/mcp/tools.ts`, `src/mcp/executionTools.ts`, `src/mcp/lspTools.ts`

STEPS
1. Pass `instructions` (under 800 characters) as the second argument of `new McpServer`: project selection, read before edit, checkpoint before multi-file work, `run_checks` after edits, report failures honestly.
2. Add the `project` parameter only when the Hub has two or more exposed projects.
3. Shorten each tool description to one sentence under 160 characters that says when to use it and, for edit tools, which to prefer: `edit_file` for one file, `apply_patch` for several.
4. Accept both spellings for existing parameters (`process_id` and `processId`, `max_results` and `maxResults`) while documenting one.

ACCEPTANCE CRITERIA
- Core `tools/list` is under 24,000 bytes
- Old argument names still work

VERIFICATION
- Size test; harness calls with both spellings

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Less context used on every turn.

MAIN RISK
Shorter text hurts tool choice. Run the same short edit-and-check task in two chat clients before and after.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P1-T03: Job pattern for commands, tests and checks

**Why:** Commands may run 120 to 300 s while chats stop waiting far sooner, and the model then retries work that is still running. (Resolves LB-A-46)

**Scope:** new `src/execution/jobManager.ts`, `src/mcp/executionTools.ts`, `src/mcp/tools.ts`, `src/execution/checksRunner.ts`, `src/mcp/toolDefinitions.ts`, `package.json` settings

**Implementer steps:**

1. Add machine setting `workspacemcp.execution.syncBudgetMs`, default 25000, range 5000 to 90000.
2. `run_command`, `run_tests`, `run_checks`: start the work, wait up to the budget. If finished, return today's result shape plus `status: "done"`. Otherwise return `{status:"running", job_id, elapsed_ms, output_tail, next_step:"Call wait_for_process_output with this job_id."}`.
3. Let `wait_for_process_output` accept `job_id` (alias of processId) with `pattern` optional, waiting up to 25 s and returning only output produced since the previous poll, then the final structured result.
4. `stop_process` cancels a job. `timeout_ms` becomes the job's maximum lifetime, not the request's.
5. A client disconnect must not kill a job.
6. Remove the Cloudflare-only clamping, which this replaces.

**Acceptance criteria:**

- `run_command` of a 90 s sleep returns within 30 s with a `job_id`; polling returns its exit code
- A fast command returns the same fields as before plus `status`
- Repeating the identical command while it runs returns the same `job_id`

**Verification:**

- Unit tests with fake processes; manual long test suite from a chat

**On free chat tiers:** Each poll is one tool call; 25 s waits keep polls few.

**Dependencies:** LB-P0-T03, LB-P0-T10, LB-P1-T04

**Effort:** L · **Risk:** A model forgets to poll. `next_step` and the starter prompts say to.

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

TASK LB-P1-T03: Job pattern for commands, tests and checks

PROBLEM
Commands may run 120 to 300 s while chats stop waiting far sooner, and the model then retries work that is still running.

DEPENDS ON (must already be merged)
LB-P0-T03, LB-P0-T10, LB-P1-T04

LIKELY FILES
new `src/execution/jobManager.ts`, `src/mcp/executionTools.ts`, `src/mcp/tools.ts`, `src/execution/checksRunner.ts`, `src/mcp/toolDefinitions.ts`, `package.json` settings

STEPS
1. Add machine setting `workspacemcp.execution.syncBudgetMs`, default 25000, range 5000 to 90000.
2. `run_command`, `run_tests`, `run_checks`: start the work, wait up to the budget. If finished, return today's result shape plus `status: "done"`. Otherwise return `{status:"running", job_id, elapsed_ms, output_tail, next_step:"Call wait_for_process_output with this job_id."}`.
3. Let `wait_for_process_output` accept `job_id` (alias of processId) with `pattern` optional, waiting up to 25 s and returning only output produced since the previous poll, then the final structured result.
4. `stop_process` cancels a job. `timeout_ms` becomes the job's maximum lifetime, not the request's.
5. A client disconnect must not kill a job.
6. Remove the Cloudflare-only clamping, which this replaces.

ACCEPTANCE CRITERIA
- `run_command` of a 90 s sleep returns within 30 s with a `job_id`; polling returns its exit code
- A fast command returns the same fields as before plus `status`
- Repeating the identical command while it runs returns the same `job_id`

VERIFICATION
- Unit tests with fake processes; manual long test suite from a chat

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Each poll is one tool call; 25 s waits keep polls few.

MAIN RISK
A model forgets to poll. `next_step` and the starter prompts say to.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P1-T04: Fix process lifecycle leaks

**Why:** Finished processes count against the limit of 16 forever, and stopping on Windows can leave child processes running. (Resolves LB-A-37, LB-A-38)

**Scope:** `src/execution/processManager.ts`, `src/execution/processTree.ts`

**Implementer steps:**

1. Count only running processes against `maxManagedProcesses`.
2. Keep at most 20 finished entries, none older than 30 minutes.
3. `stopProcess` always kills the whole tree: on Windows `taskkill /PID <pid> /T /F` after the graceful attempt, and run it even if the parent has already exited. On POSIX signal the process group.

**Acceptance criteria:**

- 40 short processes can be started in sequence
- Stopping a shell that spawned a server frees its port

**Verification:**

- Test that spawns a Node parent with a listening child and asserts the port closes

**On free chat tiers:** Avoids a stuck session that needs a restart.

**Dependencies:** LB-P0-T01

**Effort:** S · **Risk:** Killing an unrelated reused pid. Kill only while the handle is tracked and within the stop call.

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

TASK LB-P1-T04: Fix process lifecycle leaks

PROBLEM
Finished processes count against the limit of 16 forever, and stopping on Windows can leave child processes running.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/execution/processManager.ts`, `src/execution/processTree.ts`

STEPS
1. Count only running processes against `maxManagedProcesses`.
2. Keep at most 20 finished entries, none older than 30 minutes.
3. `stopProcess` always kills the whole tree: on Windows `taskkill /PID <pid> /T /F` after the graceful attempt, and run it even if the parent has already exited. On POSIX signal the process group.

ACCEPTANCE CRITERIA
- 40 short processes can be started in sequence
- Stopping a shell that spawned a server frees its port

VERIFICATION
- Test that spawns a Node parent with a listening child and asserts the port closes

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Avoids a stuck session that needs a restart.

MAIN RISK
Killing an unrelated reused pid. Kill only while the handle is tracked and within the stop call.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P1-T05: Small default outputs with paging and budget reporting

**Why:** One command or diff can return 130,000 tokens, and clients are never told how much budget remains. (Resolves LB-A-47, LB-A-54)

**Scope:** `src/mcp/tools.ts`, `src/mcp/executionTools.ts`, `src/git/gitContextProvider.ts`, new `src/core/budget.ts`

**Implementer steps:**

1. Defaults per response: command stdout plus stderr 8,000 characters (head and tail), git diff and show 12,000, search 8,000, HTTP body 8,000, read tools unchanged.
2. Add optional `max_chars` (cap 64,000) and `offset` where paging applies.
3. Append `budget: {used_chars, limit_chars, approx_tokens, truncated, next}` where `next` is the exact arguments to fetch more.
4. `git_diff` over the limit returns a per-file stat list plus the first files that fit.
5. `read_files` returns `remaining_paths` instead of per-file error strings.

**Acceptance criteria:**

- No default response exceeds 12,000 characters
- Following `next` reaches the end of a large diff with no gaps

**Verification:**

- Tests with generated large inputs

**On free chat tiers:** Directly lowers rate-limit hits.

**Dependencies:** LB-P0-T01

**Effort:** M · **Risk:** Existing users expect full output. `max_chars` restores it.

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

TASK LB-P1-T05: Small default outputs with paging and budget reporting

PROBLEM
One command or diff can return 130,000 tokens, and clients are never told how much budget remains.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/mcp/tools.ts`, `src/mcp/executionTools.ts`, `src/git/gitContextProvider.ts`, new `src/core/budget.ts`

STEPS
1. Defaults per response: command stdout plus stderr 8,000 characters (head and tail), git diff and show 12,000, search 8,000, HTTP body 8,000, read tools unchanged.
2. Add optional `max_chars` (cap 64,000) and `offset` where paging applies.
3. Append `budget: {used_chars, limit_chars, approx_tokens, truncated, next}` where `next` is the exact arguments to fetch more.
4. `git_diff` over the limit returns a per-file stat list plus the first files that fit.
5. `read_files` returns `remaining_paths` instead of per-file error strings.

ACCEPTANCE CRITERIA
- No default response exceeds 12,000 characters
- Following `next` reaches the end of a large diff with no gaps

VERIFICATION
- Tests with generated large inputs

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Directly lowers rate-limit hits.

MAIN RISK
Existing users expect full output. `max_chars` restores it.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P1-T06: Make retries safe

**Why:** After a 429 or a client timeout, the same call is resent and runs twice. (Resolves LB-A-50)

**Scope:** new `src/mcp/idempotency.ts`, `src/mcp/tools.ts` (`runTool`)

**Implementer steps:**

1. For mutating tools, key on token id, tool and a hash of arguments. Keep results 2 minutes, at most 100 entries.
2. An identical call while the first runs joins it. After success, return the stored result with `replayed: true`.
3. Replay only if affected files still have the hash the first call produced; never replay errors.
4. Accept an optional `request_id` argument that overrides the hash key.

**Acceptance criteria:**

- Two identical `insert_lines` calls insert once
- After the user undoes the change, the same call applies again

**Verification:**

- Harness tests

**On free chat tiers:** Prevents double work after throttling.

**Dependencies:** LB-P1-T03

**Effort:** S · **Risk:** A deliberate repeat is swallowed. The 2-minute window and `request_id` limit that.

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

TASK LB-P1-T06: Make retries safe

PROBLEM
After a 429 or a client timeout, the same call is resent and runs twice.

DEPENDS ON (must already be merged)
LB-P1-T03

LIKELY FILES
new `src/mcp/idempotency.ts`, `src/mcp/tools.ts` (`runTool`)

STEPS
1. For mutating tools, key on token id, tool and a hash of arguments. Keep results 2 minutes, at most 100 entries.
2. An identical call while the first runs joins it. After success, return the stored result with `replayed: true`.
3. Replay only if affected files still have the hash the first call produced; never replay errors.
4. Accept an optional `request_id` argument that overrides the hash key.

ACCEPTANCE CRITERIA
- Two identical `insert_lines` calls insert once
- After the user undoes the change, the same call applies again

VERIFICATION
- Harness tests

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Prevents double work after throttling.

MAIN RISK
A deliberate repeat is swallowed. The 2-minute window and `request_id` limit that.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~
