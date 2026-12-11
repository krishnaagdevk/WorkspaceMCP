# Phase 0: Stabilise and secure the foundation

**Goal:** No tool call can run code, read secrets, gain access or report success without that being true and, where risky, approved by you.

**Exit criteria:**

- [ ] Every P0 finding has a failing-before, passing-after automated test
- [ ] `npm run typecheck` and `npm test` pass on Windows
- [ ] A manual run in `ask` mode shows a prompt for every script execution, redirect and sensitive read
- [ ] Turning the public tunnel off really closes the public URL

---

## TASK LB-P0-T01: Safety regression test harness and CI gates

**Why:** The riskiest code (MCP server, tool handlers, PermissionManager) cannot be imported in unit tests because it imports `vscode`, so security regressions ship green. (Resolves LB-A-67, LB-A-68)

**Scope:** new `src/testing/vscodeStub.ts`; new `src/testing/mcpHarness.ts`; new `src/mcp/server.safety.test.ts`; `package.json` scripts; `scripts/ci/run-all.mjs`; `.github/workflows/ci-cross-platform.yml`

**Implementer steps:**

1. Write a minimal in-memory `vscode` stub covering what `src/mcp` and `src/security` use: `workspace.getConfiguration` (values settable by a test), `window.showWarningMessage` (answers scripted by a test, calls recorded), `languages.getDiagnostics`, `languages.onDidChangeDiagnostics`, `Uri`, `EventEmitter`, `workspace.textDocuments`, `workspace.openTextDocument`.
2. Make `tsx --test` resolve the `vscode` import to the stub through a small Node loader registered by the test script. Do not change how esbuild builds the extension.
3. Write a harness that starts `startMcpHttpServer` on port 0 against a temporary workspace folder and offers `callTool(name, args)` over real HTTP with a token, plus `prompts()` returning the recorded approval dialogs.
4. Add smoke tests: `tools/list` returns tools; `read_file` on a normal file succeeds with no prompt; `read_file` on `.env` prompts; a denied prompt returns an error and no content.
5. Add `npm run typecheck` as the first step of `scripts/ci/run-all.mjs`, and run the workflow on pull requests to any branch.

**Acceptance criteria:**

- Given the harness, when a test scripts "Deny", then the file on disk is unchanged
- `npm test` runs the new tests on Windows, macOS and Linux with no VS Code installed
- No test writes outside its temporary directory

**Verification:**

- `npm test` and `npm run typecheck`
- Temporarily make `read_file` skip its prompt and confirm a test fails, then revert

**On free chat tiers:** No behaviour change. It protects every later task that changes what chat clients can do.

**Dependencies:** none

**Effort:** M · **Risk:** The stub drifts from the real API. Keep it tiny and typed against `@types/vscode`.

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

TASK LB-P0-T01: Safety regression test harness and CI gates

PROBLEM
The riskiest code (MCP server, tool handlers, PermissionManager) cannot be imported in unit tests because it imports `vscode`, so security regressions ship green.

DEPENDS ON (must already be merged)
none

LIKELY FILES
new `src/testing/vscodeStub.ts`; new `src/testing/mcpHarness.ts`; new `src/mcp/server.safety.test.ts`; `package.json` scripts; `scripts/ci/run-all.mjs`; `.github/workflows/ci-cross-platform.yml`

STEPS
1. Write a minimal in-memory `vscode` stub covering what `src/mcp` and `src/security` use: `workspace.getConfiguration` (values settable by a test), `window.showWarningMessage` (answers scripted by a test, calls recorded), `languages.getDiagnostics`, `languages.onDidChangeDiagnostics`, `Uri`, `EventEmitter`, `workspace.textDocuments`, `workspace.openTextDocument`.
2. Make `tsx --test` resolve the `vscode` import to the stub through a small Node loader registered by the test script. Do not change how esbuild builds the extension.
3. Write a harness that starts `startMcpHttpServer` on port 0 against a temporary workspace folder and offers `callTool(name, args)` over real HTTP with a token, plus `prompts()` returning the recorded approval dialogs.
4. Add smoke tests: `tools/list` returns tools; `read_file` on a normal file succeeds with no prompt; `read_file` on `.env` prompts; a denied prompt returns an error and no content.
5. Add `npm run typecheck` as the first step of `scripts/ci/run-all.mjs`, and run the workflow on pull requests to any branch.

ACCEPTANCE CRITERIA
- Given the harness, when a test scripts "Deny", then the file on disk is unchanged
- `npm test` runs the new tests on Windows, macOS and Linux with no VS Code installed
- No test writes outside its temporary directory

VERIFICATION
- `npm test` and `npm run typecheck`
- Temporarily make `read_file` skip its prompt and confirm a test fails, then revert

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
No behaviour change. It protects every later task that changes what chat clients can do.

MAIN RISK
The stub drifts from the real API. Keep it tiny and typed against `@types/vscode`.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T02: Close approval-free execution and file reads in command policy

**Why:** `classifyCommand` marks `echo x > src/a.js`, `node src/a.js`, `head .env`, `grep -r KEY .env`, `tail C:/Users/x/.ssh/id_rsa`, `head ../outside.txt` and `git log -p` as safe, so a connected model can run code and read any file with no approval. (Resolves LB-A-15, LB-A-16)

**Scope:** `src/execution/commandPolicy.ts`, `src/execution/commandPolicy.test.ts`, `src/execution/executionSecurity.ts`

**Implementer steps:**

1. Any output or input redirection (`>`, `>>`, `<`, `2>`) requires approval. Only the exact suffix `2>&1` stays allowed. Delete `stripSafeOutputRedirection`'s file-target allowance.
2. Delete `isSafeWorkspaceScriptCommand`: running `node`, `python`, `python3` or `tsx` with a script file requires approval.
3. Remove `echo`, `head`, `tail`, `wc`, `findstr`, `rg`, `grep`, `dir`, `ls` from unconditional safe patterns. `pwd`, `ls` and `dir` stay safe only when every argument is a flag or a workspace-relative path with no `..`, no drive letter, no leading `/` or `\`, no `~`, no `%VAR%` or `$VAR`.
4. `git log`, `git show` and `git diff` are safe only without `-p`, `--patch`, `--output`, `--no-index`, `--ext-diff` and without any argument naming a sensitive path (use `isSensitivePath`). `git show <rev>` prints a patch by default, so it requires approval unless `--stat` or `--name-only` is present.
5. Keep `npm test`, `npm run <lint|typecheck|build|test|check|compile>` and the pnpm, yarn, bun, pytest, go and cargo equivalents safe only after P0-T03 adds script-hash approval; until then classify them as `approval`.
6. Keep the existing block list. Extend the `.env` read block to any program whose argument matches a sensitive path.
7. Return a plain-language `reason` for every `approval` result.

**Acceptance criteria:**

- Each of the commands listed in WHY returns `approval` or `block`
- `git status`, `git diff --stat` and `pwd` return `safe`
- Given `ask` mode, when `run_command` receives `echo x > a.js`, then a VS Code prompt appears and nothing is written if denied

**Verification:**

- Table-driven tests for every example above, in bash, cmd and PowerShell spellings, including quoted operators such as `echo "a > b"`
- Manual: run each from a connected client

**On free chat tiers:** Each prompt costs no chat quota, but an unanswered one auto-denies after 45 s, so keep VS Code visible while a chat works.

**Dependencies:** LB-P0-T01

**Effort:** M · **Risk:** More prompts. Session grants already exist ("Allow npm test (Session)"), which keeps the loop fast.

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

TASK LB-P0-T02: Close approval-free execution and file reads in command policy

PROBLEM
`classifyCommand` marks `echo x > src/a.js`, `node src/a.js`, `head .env`, `grep -r KEY .env`, `tail C:/Users/x/.ssh/id_rsa`, `head ../outside.txt` and `git log -p` as safe, so a connected model can run code and read any file with no approval.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/execution/commandPolicy.ts`, `src/execution/commandPolicy.test.ts`, `src/execution/executionSecurity.ts`

STEPS
1. Any output or input redirection (`>`, `>>`, `<`, `2>`) requires approval. Only the exact suffix `2>&1` stays allowed. Delete `stripSafeOutputRedirection`'s file-target allowance.
2. Delete `isSafeWorkspaceScriptCommand`: running `node`, `python`, `python3` or `tsx` with a script file requires approval.
3. Remove `echo`, `head`, `tail`, `wc`, `findstr`, `rg`, `grep`, `dir`, `ls` from unconditional safe patterns. `pwd`, `ls` and `dir` stay safe only when every argument is a flag or a workspace-relative path with no `..`, no drive letter, no leading `/` or `\`, no `~`, no `%VAR%` or `$VAR`.
4. `git log`, `git show` and `git diff` are safe only without `-p`, `--patch`, `--output`, `--no-index`, `--ext-diff` and without any argument naming a sensitive path (use `isSensitivePath`). `git show <rev>` prints a patch by default, so it requires approval unless `--stat` or `--name-only` is present.
5. Keep `npm test`, `npm run <lint|typecheck|build|test|check|compile>` and the pnpm, yarn, bun, pytest, go and cargo equivalents safe only after P0-T03 adds script-hash approval; until then classify them as `approval`.
6. Keep the existing block list. Extend the `.env` read block to any program whose argument matches a sensitive path.
7. Return a plain-language `reason` for every `approval` result.

ACCEPTANCE CRITERIA
- Each of the commands listed in WHY returns `approval` or `block`
- `git status`, `git diff --stat` and `pwd` return `safe`
- Given `ask` mode, when `run_command` receives `echo x > a.js`, then a VS Code prompt appears and nothing is written if denied

VERIFICATION
- Table-driven tests for every example above, in bash, cmd and PowerShell spellings, including quoted operators such as `echo "a > b"`
- Manual: run each from a connected client

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Each prompt costs no chat quota, but an unanswered one auto-denies after 45 s, so keep VS Code visible while a chat works.

MAIN RISK
More prompts. Session grants already exist ("Allow npm test (Session)"), which keeps the loop fast.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T03: Require approval for check scripts and process input

**Why:** `run_checks` and `apply_and_verify` execute `package.json` scripts with no approval (and `run_checks` claims to be read-only). `send_process_input` writes to a running shell with no approval. (Resolves LB-A-17, LB-A-23)

**Scope:** `src/mcp/executionTools.ts`, `src/mcp/tools.ts` (apply_and_verify), `src/execution/checksRunner.ts`, `src/mcp/toolDefinitions.ts`, `src/security/permissionManager.ts`, new `src/security/scriptApprovals.ts`

**Implementer steps:**

1. Before running any detected check, build a fingerprint: SHA-256 of workspace root, command, and the script text it resolves to (for npm-style, the `scripts.<name>` value plus its `pre`/`post` hooks; for others, the config file contents).
2. If that fingerprint was not approved, ask once with all pending commands and script texts in one dialog. Choices: "Run once", "Trust these scripts until they change", "Deny". Store trusted fingerprints in `workspaceState`.
3. Once a script fingerprint is trusted, `classifyCommand`'s caller treats the matching npm, pnpm, yarn, bun, pytest, go or cargo check command as safe, so a trusted test run does not prompt.
4. Apply the same function in `run_checks`, `apply_and_verify`, `run_tests`, and in `run_command`/`start_process` when the command is an npm-style script.
5. Gate `send_process_input` with a dialog showing the process command and the exact input, with choices "Send", "Allow input to this process (Session)", "Deny".
6. Set `readOnlyHint: false` and `destructiveHint: true` for `run_checks`.

**UI copy:**

- Title: "WorkspaceMCP — Run project scripts?"
- Body: "{client} wants to run these scripts from {file}:" then each `name: script text`
- Buttons: "Run once" · "Trust until changed" · "Deny"

**Acceptance criteria:**

- Given a trusted `test` script, when its text in `package.json` changes, then the next run prompts again
- Given a denied prompt, then no child process starts
- `send_process_input` never writes without a grant

**Verification:**

- Unit tests for fingerprint changes; harness tests for the three tools

**On free chat tiers:** One approval covers the whole edit-check-fix loop until a script changes.

**Dependencies:** LB-P0-T02

**Effort:** M · **Risk:** First run adds one prompt per project. That is the intent.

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

TASK LB-P0-T03: Require approval for check scripts and process input

PROBLEM
`run_checks` and `apply_and_verify` execute `package.json` scripts with no approval (and `run_checks` claims to be read-only). `send_process_input` writes to a running shell with no approval.

DEPENDS ON (must already be merged)
LB-P0-T02

LIKELY FILES
`src/mcp/executionTools.ts`, `src/mcp/tools.ts` (apply_and_verify), `src/execution/checksRunner.ts`, `src/mcp/toolDefinitions.ts`, `src/security/permissionManager.ts`, new `src/security/scriptApprovals.ts`

STEPS
1. Before running any detected check, build a fingerprint: SHA-256 of workspace root, command, and the script text it resolves to (for npm-style, the `scripts.<name>` value plus its `pre`/`post` hooks; for others, the config file contents).
2. If that fingerprint was not approved, ask once with all pending commands and script texts in one dialog. Choices: "Run once", "Trust these scripts until they change", "Deny". Store trusted fingerprints in `workspaceState`.
3. Once a script fingerprint is trusted, `classifyCommand`'s caller treats the matching npm, pnpm, yarn, bun, pytest, go or cargo check command as safe, so a trusted test run does not prompt.
4. Apply the same function in `run_checks`, `apply_and_verify`, `run_tests`, and in `run_command`/`start_process` when the command is an npm-style script.
5. Gate `send_process_input` with a dialog showing the process command and the exact input, with choices "Send", "Allow input to this process (Session)", "Deny".
6. Set `readOnlyHint: false` and `destructiveHint: true` for `run_checks`.

UI COPY (use these words)
- Title: "WorkspaceMCP — Run project scripts?"
- Body: "{client} wants to run these scripts from {file}:" then each `name: script text`
- Buttons: "Run once" · "Trust until changed" · "Deny"

ACCEPTANCE CRITERIA
- Given a trusted `test` script, when its text in `package.json` changes, then the next run prompts again
- Given a denied prompt, then no child process starts
- `send_process_input` never writes without a grant

VERIFICATION
- Unit tests for fingerprint changes; harness tests for the three tools

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
One approval covers the whole edit-check-fix loop until a script changes.

MAIN RISK
First run adds one prompt per project. That is the intent.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T04: Stop sensitive content leaking through edit errors and filename case

**Why:** The "read this file first" error includes the first 40 lines of the target, even for a never-read `.env`. `isSensitivePath` is case-sensitive, so `.ENV` reads `.env` on Windows and macOS with no prompt. (Resolves LB-A-29, LB-A-30)

**Scope:** `src/workspace/readTracker.ts`, `src/security/sensitivePathDetector.ts`, `src/security/securityEngine.ts`, `src/mcp/tools.ts`

**Implementer steps:**

1. Remove file content from `buildReadRequiredError`. Return only path, reason, current SHA-256 and "call read_file first". Change the code to a new `READ_REQUIRED`. Update the existing test that asserts the preview.
2. Normalise before matching: lower-case; strip trailing dots and spaces from every segment; strip a Windows `::$DATA` stream suffix.
3. Classify both the requested path and the resolved real path (symlinks, 8.3 names). Sensitive if either matches.
4. In every edit tool (`write_file`, `edit_file`, `insert_lines`, `replace_range`, `apply_patch`, `apply_and_verify`, `replace_symbol`), do not return any error text derived from a sensitive file's content unless the user has approved reading it in this call.

**Acceptance criteria:**

- `edit_file` on a never-read `.env` containing `CANARY` returns an error without `CANARY`
- `.ENV`, `.Env.local`, `ID_RSA`, `".env "` classify as sensitive
- A symlink `notes.txt` pointing to `.env` prompts like `.env`

**Verification:**

- Unit tests plus harness test asserting the canary never appears in any response

**On free chat tiers:** Costs one extra call only when the model skipped reading.

**Dependencies:** LB-P0-T01

**Effort:** S · **Risk:** Models lose the inline preview and make one extra `read_file` call. Acceptable.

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

TASK LB-P0-T04: Stop sensitive content leaking through edit errors and filename case

PROBLEM
The "read this file first" error includes the first 40 lines of the target, even for a never-read `.env`. `isSensitivePath` is case-sensitive, so `.ENV` reads `.env` on Windows and macOS with no prompt.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/workspace/readTracker.ts`, `src/security/sensitivePathDetector.ts`, `src/security/securityEngine.ts`, `src/mcp/tools.ts`

STEPS
1. Remove file content from `buildReadRequiredError`. Return only path, reason, current SHA-256 and "call read_file first". Change the code to a new `READ_REQUIRED`. Update the existing test that asserts the preview.
2. Normalise before matching: lower-case; strip trailing dots and spaces from every segment; strip a Windows `::$DATA` stream suffix.
3. Classify both the requested path and the resolved real path (symlinks, 8.3 names). Sensitive if either matches.
4. In every edit tool (`write_file`, `edit_file`, `insert_lines`, `replace_range`, `apply_patch`, `apply_and_verify`, `replace_symbol`), do not return any error text derived from a sensitive file's content unless the user has approved reading it in this call.

ACCEPTANCE CRITERIA
- `edit_file` on a never-read `.env` containing `CANARY` returns an error without `CANARY`
- `.ENV`, `.Env.local`, `ID_RSA`, `".env "` classify as sensitive
- A symlink `notes.txt` pointing to `.env` prompts like `.env`

VERIFICATION
- Unit tests plus harness test asserting the canary never appears in any response

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Costs one extra call only when the model skipped reading.

MAIN RISK
Models lose the inline preview and make one extra `read_file` call. Acceptable.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T05: User-editable sensitive rules with hard deny and audit entries

**Why:** The sensitive list is hard-coded and misses `prod.env`, `.envrc`, `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json` (which hold WorkspaceMCP's own token). There is no "never" option, and undo history writes `.env` contents to disk. (Resolves LB-A-31, LB-A-34, LB-A-35)

**Scope:** `src/security/sensitivePathDetector.ts`, `package.json` settings, `src/mcp/tools.ts`, `src/workspace/search.ts`, `src/workspace/glob.ts`, `src/workspace/editing.ts` (EditHistoryStore), `src/git/gitContextProvider.ts`, `src/audit/auditEngine.ts`

**Implementer steps:**

1. Add built-in patterns: `*.env`, `.envrc`, `.pypirc`, `.yarnrc.yml`, `.mcp.json`, `**/mcp.json` under `.cursor`, `.vscode`, `.kimi`, `.gemini/settings.json`, `appsettings.*.json`, `serviceAccount*.json`, `local.settings.json`, `id_*` without `.pub`. Keep `.env.example`, `.env.sample`, `.env.template` non-sensitive.
2. Add settings `workspacemcp.sensitive.askPatterns` and `workspacemcp.sensitive.denyPatterns` (string arrays of globs, default empty, `"scope": "machine"`). User patterns add to built-ins; they never remove them.
3. Deny patterns: read, search, list, diff, blame, LSP, write and delete fail with `SENSITIVE_ACCESS_DENIED` without prompting, in every autonomy mode.
4. Write an audit record `{operation, path, result: "DENIED"|"APPROVED", detail: "sensitive:<rule>"}` for every sensitive hit.
5. Keep undo snapshots of sensitive paths in memory only; strip them when persisting and on load.
6. In git diff redaction, match git's quoted path form as well.

**UI copy:**

- Setting description (deny): "Files WorkspaceMCP will never show or change, for any AI client. Glob patterns, for example **/customer-data/**."
- Error to the model: "[SENSITIVE_ACCESS_DENIED] This file is blocked by your WorkspaceMCP deny rules. Do not try other tools to read it."

**Acceptance criteria:**

- A file matching a deny pattern never appears in `search_file`, `glob_files` content, `git_diff` or `read_file`
- The persisted `edit-history-*.json` contains no content of any sensitive path
- Each sensitive access produces one audit line naming the rule

**Verification:**

- Unit tests per pattern; harness test for deny mode with `autonomy = "full"`

**On free chat tiers:** Blocked files cost one short error instead of file content.

**Dependencies:** LB-P0-T04

**Effort:** M · **Risk:** Over-matching blocks real work. `ask` is the default behaviour; only the user adds `deny`.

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

TASK LB-P0-T05: User-editable sensitive rules with hard deny and audit entries

PROBLEM
The sensitive list is hard-coded and misses `prod.env`, `.envrc`, `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json` (which hold WorkspaceMCP's own token). There is no "never" option, and undo history writes `.env` contents to disk.

DEPENDS ON (must already be merged)
LB-P0-T04

LIKELY FILES
`src/security/sensitivePathDetector.ts`, `package.json` settings, `src/mcp/tools.ts`, `src/workspace/search.ts`, `src/workspace/glob.ts`, `src/workspace/editing.ts` (EditHistoryStore), `src/git/gitContextProvider.ts`, `src/audit/auditEngine.ts`

STEPS
1. Add built-in patterns: `*.env`, `.envrc`, `.pypirc`, `.yarnrc.yml`, `.mcp.json`, `**/mcp.json` under `.cursor`, `.vscode`, `.kimi`, `.gemini/settings.json`, `appsettings.*.json`, `serviceAccount*.json`, `local.settings.json`, `id_*` without `.pub`. Keep `.env.example`, `.env.sample`, `.env.template` non-sensitive.
2. Add settings `workspacemcp.sensitive.askPatterns` and `workspacemcp.sensitive.denyPatterns` (string arrays of globs, default empty, `"scope": "machine"`). User patterns add to built-ins; they never remove them.
3. Deny patterns: read, search, list, diff, blame, LSP, write and delete fail with `SENSITIVE_ACCESS_DENIED` without prompting, in every autonomy mode.
4. Write an audit record `{operation, path, result: "DENIED"|"APPROVED", detail: "sensitive:<rule>"}` for every sensitive hit.
5. Keep undo snapshots of sensitive paths in memory only; strip them when persisting and on load.
6. In git diff redaction, match git's quoted path form as well.

UI COPY (use these words)
- Setting description (deny): "Files WorkspaceMCP will never show or change, for any AI client. Glob patterns, for example **/customer-data/**."
- Error to the model: "[SENSITIVE_ACCESS_DENIED] This file is blocked by your WorkspaceMCP deny rules. Do not try other tools to read it."

ACCEPTANCE CRITERIA
- A file matching a deny pattern never appears in `search_file`, `glob_files` content, `git_diff` or `read_file`
- The persisted `edit-history-*.json` contains no content of any sensitive path
- Each sensitive access produces one audit line naming the rule

VERIFICATION
- Unit tests per pattern; harness test for deny mode with `autonomy = "full"`

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Blocked files cost one short error instead of file content.

MAIN RISK
Over-matching blocks real work. `ask` is the default behaviour; only the user adds `deny`.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T06: Redact modern secret formats and WorkspaceMCP's own tokens

**Why:** `redactSecrets` misses `sk-ant-…`, `sk-proj-…`, `AIza…`, `github_pat_…`, `local_…` and `NAME_KEY=value` assignments. (Resolves LB-A-32)

**Scope:** `src/execution/outputRedaction.ts` and its callers, `src/execution/env.ts`

**Implementer steps:**

1. Add patterns for Anthropic, OpenAI project, Google API, GitHub fine-grained, Stripe live and test, Slack, npm (`npm_`), JWT (existing), WorkspaceMCP `local_[A-Za-z0-9_-]{20,}`, ngrok tokens, and connection strings with passwords (`scheme://user:pass@host`).
2. Redact `NAME=value` where NAME contains KEY, TOKEN, SECRET, PASSWORD, PASSWD or CREDENTIAL, but not when the value is a type annotation or a code reference such as `process.env.X`.
3. Add `registerLiteralSecret(value)` so the live WorkspaceMCP tokens and ngrok authtoken are always replaced exactly.
4. Extend the child-environment block list with `_KEY$`, `PASSWD`, `DATABASE_URL`, `CONNECTION_STRING`; keep `PATH`, `SSH_AUTH_SOCK` and similar working through an explicit allowlist.

**Acceptance criteria:**

- Every format above is replaced; ordinary code such as `const apiKey: string` is unchanged

**Verification:**

- Table-driven tests with fake values, both positive and negative

**On free chat tiers:** No extra calls.

**Dependencies:** LB-P0-T01

**Effort:** S · **Risk:** Over-redaction confuses debugging. Negative tests guard it.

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

TASK LB-P0-T06: Redact modern secret formats and WorkspaceMCP's own tokens

PROBLEM
`redactSecrets` misses `sk-ant-…`, `sk-proj-…`, `AIza…`, `github_pat_…`, `local_…` and `NAME_KEY=value` assignments.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/execution/outputRedaction.ts` and its callers, `src/execution/env.ts`

STEPS
1. Add patterns for Anthropic, OpenAI project, Google API, GitHub fine-grained, Stripe live and test, Slack, npm (`npm_`), JWT (existing), WorkspaceMCP `local_[A-Za-z0-9_-]{20,}`, ngrok tokens, and connection strings with passwords (`scheme://user:pass@host`).
2. Redact `NAME=value` where NAME contains KEY, TOKEN, SECRET, PASSWORD, PASSWD or CREDENTIAL, but not when the value is a type annotation or a code reference such as `process.env.X`.
3. Add `registerLiteralSecret(value)` so the live WorkspaceMCP tokens and ngrok authtoken are always replaced exactly.
4. Extend the child-environment block list with `_KEY$`, `PASSWD`, `DATABASE_URL`, `CONNECTION_STRING`; keep `PATH`, `SSH_AUTH_SOCK` and similar working through an explicit allowlist.

ACCEPTANCE CRITERIA
- Every format above is replaced; ordinary code such as `const apiKey: string` is unchanged

VERIFICATION
- Table-driven tests with fake values, both positive and negative

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
No extra calls.

MAIN RISK
Over-redaction confuses debugging. Negative tests guard it.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T07: Make each approval apply to exactly one operation

**Why:** Two calls with the same tool and path share one decision, so unseen content gets applied. "Approve All" approves deletes and secret reads. "Always Allow" overrides the delete and sensitive-file gates. Auto-approve covers files that change WorkspaceMCP's own rules. (Resolves LB-A-18, LB-A-19, LB-A-25, LB-A-28)

**Scope:** `src/security/approvalQueue.ts`, `src/security/permissionManager.ts`, `src/security/autonomyPolicy.ts`, `src/ui/connectorPanel.ts`, `src/extension.ts`

**Implementer steps:**

1. Give every pending approval an opaque id (`randomUUID`). Deduplicate only when a SHA-256 of tool, full target, full new content or full command, request body and client identity is identical.
2. Replace string splitting of the key with explicit metadata fields `{operation, target, client, risk}`.
3. Mark each request `risk: "normal" | "high"`. High: delete file or folder, checkpoint or version restore, any sensitive path, shell commands, process input, and writes to `.vscode/**`, `.github/**`, `.husky/**`, `.git*`, `package.json` scripts, `*mcp.json`.
4. "Approve all" resolves only `normal` items and reports how many high-risk items remain.
5. In `evaluateAutonomyPolicy`, check the never-auto list (all high-risk delete, restore and sensitive cases, plus the protected config paths) before `always_allow` and before autonomy. `blocked` still wins over everything.

**UI copy:**

- Button: "Approve all safe edits"
- Message: "Approved {n} edits. {m} high-risk requests still need your decision."

**Acceptance criteria:**

- Two concurrent `edit_file` calls with different content produce two prompts
- With a queued delete, "Approve all" leaves it pending
- `delete_file` set to "Always Allow" still prompts
- In `workspace-auto`, writing `.vscode/settings.json` prompts

**Verification:**

- Unit tests for the queue and policy; harness tests for the four cases

**On free chat tiers:** Approvals are local and cost no quota.

**Dependencies:** LB-P0-T01

**Effort:** M · **Risk:** Users relying on silent deletes will see prompts again. Note it in the changelog.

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

TASK LB-P0-T07: Make each approval apply to exactly one operation

PROBLEM
Two calls with the same tool and path share one decision, so unseen content gets applied. "Approve All" approves deletes and secret reads. "Always Allow" overrides the delete and sensitive-file gates. Auto-approve covers files that change WorkspaceMCP's own rules.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/security/approvalQueue.ts`, `src/security/permissionManager.ts`, `src/security/autonomyPolicy.ts`, `src/ui/connectorPanel.ts`, `src/extension.ts`

STEPS
1. Give every pending approval an opaque id (`randomUUID`). Deduplicate only when a SHA-256 of tool, full target, full new content or full command, request body and client identity is identical.
2. Replace string splitting of the key with explicit metadata fields `{operation, target, client, risk}`.
3. Mark each request `risk: "normal" | "high"`. High: delete file or folder, checkpoint or version restore, any sensitive path, shell commands, process input, and writes to `.vscode/**`, `.github/**`, `.husky/**`, `.git*`, `package.json` scripts, `*mcp.json`.
4. "Approve all" resolves only `normal` items and reports how many high-risk items remain.
5. In `evaluateAutonomyPolicy`, check the never-auto list (all high-risk delete, restore and sensitive cases, plus the protected config paths) before `always_allow` and before autonomy. `blocked` still wins over everything.

UI COPY (use these words)
- Button: "Approve all safe edits"
- Message: "Approved {n} edits. {m} high-risk requests still need your decision."

ACCEPTANCE CRITERIA
- Two concurrent `edit_file` calls with different content produce two prompts
- With a queued delete, "Approve all" leaves it pending
- `delete_file` set to "Always Allow" still prompts
- In `workspace-auto`, writing `.vscode/settings.json` prompts

VERIFICATION
- Unit tests for the queue and policy; harness tests for the four cases

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Approvals are local and cost no quota.

MAIN RISK
Users relying on silent deletes will see prompts again. Note it in the changelog.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T08: Approval flood resistance and cooldown

**Why:** There is no queue limit or cooldown, timers start while items are still waiting in line, and stale dialogs remain after a timeout. (Resolves LB-A-24)

**Scope:** `src/security/approvalQueue.ts`, `src/security/permissionManager.ts`, `src/core/errors.ts`, `package.json` settings

**Implementer steps:**

1. Settings (`"scope": "machine"`): `workspacemcp.approvals.maxPending` default 10; `workspacemcp.approvals.denyCooldownMs` default 30000.
2. When the queue is full, fail immediately with `APPROVAL_QUEUE_FULL` and `next_step`: "Wait for the user to answer pending approvals before sending more changes."
3. After a user denies an operation, reject an identical request from the same client during the cooldown without prompting, with `RECENTLY_DENIED`.
4. After 3 denials from one client within 2 minutes, pause that client's mutating calls for 2 minutes and notify the user once.
5. Start each item's timeout when its prompt is shown, with a hard cap of 2 minutes from enqueue.
6. Show high-risk prompts as modal dialogs; show normal ones as non-modal notifications that are only a pointer to the sidebar card, so a decision made elsewhere leaves nothing stale and misleading. After a decision or timeout, ignore any late click and show "This request already expired."

**UI copy:**

- "WorkspaceMCP paused {client} for 2 minutes after repeated denials." Button: "Resume now"

**Acceptance criteria:**

- The 11th pending request fails at once and shows no dialog
- A repeated denied call within 30 s shows no dialog
- Five sequential queued items each get their full timeout up to the cap

**Verification:**

- Queue unit tests with fake timers

**On free chat tiers:** Fast rejections save quota compared with 45 s hanging calls.

**Dependencies:** LB-P0-T07

**Effort:** M · **Risk:** A legitimate burst hits the cap. The error tells the model to wait.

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

TASK LB-P0-T08: Approval flood resistance and cooldown

PROBLEM
There is no queue limit or cooldown, timers start while items are still waiting in line, and stale dialogs remain after a timeout.

DEPENDS ON (must already be merged)
LB-P0-T07

LIKELY FILES
`src/security/approvalQueue.ts`, `src/security/permissionManager.ts`, `src/core/errors.ts`, `package.json` settings

STEPS
1. Settings (`"scope": "machine"`): `workspacemcp.approvals.maxPending` default 10; `workspacemcp.approvals.denyCooldownMs` default 30000.
2. When the queue is full, fail immediately with `APPROVAL_QUEUE_FULL` and `next_step`: "Wait for the user to answer pending approvals before sending more changes."
3. After a user denies an operation, reject an identical request from the same client during the cooldown without prompting, with `RECENTLY_DENIED`.
4. After 3 denials from one client within 2 minutes, pause that client's mutating calls for 2 minutes and notify the user once.
5. Start each item's timeout when its prompt is shown, with a hard cap of 2 minutes from enqueue.
6. Show high-risk prompts as modal dialogs; show normal ones as non-modal notifications that are only a pointer to the sidebar card, so a decision made elsewhere leaves nothing stale and misleading. After a decision or timeout, ignore any late click and show "This request already expired."

UI COPY (use these words)
- "WorkspaceMCP paused {client} for 2 minutes after repeated denials." Button: "Resume now"

ACCEPTANCE CRITERIA
- The 11th pending request fails at once and shows no dialog
- A repeated denied call within 30 s shows no dialog
- Five sequential queued items each get their full timeout up to the cap

VERIFICATION
- Queue unit tests with fake timers

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Fast rejections save quota compared with 45 s hanging calls.

MAIN RISK
A legitimate burst hits the cap. The error tells the model to wait.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T09: Never apply a change after the call timed out

**Why:** Tool deadlines are shorter than the approval wait (10 s against 45 s for LSP tools) and do not cancel, so changes land after the model was told they failed. `edit_file` also writes a rebased result you never approved. (Resolves LB-A-20, LB-A-27)

**Scope:** `src/core/deadline.ts`, `src/mcp/tools.ts` (`runTool`, `defaultToolDeadlineMs`, `edit_file`, `restore_file_version`), `src/mcp/lspTools.ts`

**Implementer steps:**

1. Give `withDeadline` an `AbortSignal` passed into the operation, and a way to pause the clock while an approval is pending.
2. Immediately before every write, delete, move, `applyEdit` or process spawn, call `signal.throwIfAborted()`.
3. When the client disconnects, abort the same signal.
4. If an approval would push the call past 50 s total, return `APPROVAL_PENDING` and cancel the prompt rather than holding the request open.
5. Remove the automatic re-apply in `edit_file`; return `FILE_CHANGED_DURING_APPROVAL`. Pass `expectedContentHash` in `restore_file_version`.

**Acceptance criteria:**

- Given an approval answered after the deadline, then the file is unchanged
- Given a file edited by the user during approval, then `edit_file` returns the error and does not write

**Verification:**

- Harness tests with scripted delayed answers and fake timers

**On free chat tiers:** Keeps every approval-bound call under typical chat cut-offs.

**Dependencies:** LB-P0-T07

**Effort:** M · **Risk:** Slow approvers see more retries. P0-T08 and P3-T03 make approving faster.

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

TASK LB-P0-T09: Never apply a change after the call timed out

PROBLEM
Tool deadlines are shorter than the approval wait (10 s against 45 s for LSP tools) and do not cancel, so changes land after the model was told they failed. `edit_file` also writes a rebased result you never approved.

DEPENDS ON (must already be merged)
LB-P0-T07

LIKELY FILES
`src/core/deadline.ts`, `src/mcp/tools.ts` (`runTool`, `defaultToolDeadlineMs`, `edit_file`, `restore_file_version`), `src/mcp/lspTools.ts`

STEPS
1. Give `withDeadline` an `AbortSignal` passed into the operation, and a way to pause the clock while an approval is pending.
2. Immediately before every write, delete, move, `applyEdit` or process spawn, call `signal.throwIfAborted()`.
3. When the client disconnects, abort the same signal.
4. If an approval would push the call past 50 s total, return `APPROVAL_PENDING` and cancel the prompt rather than holding the request open.
5. Remove the automatic re-apply in `edit_file`; return `FILE_CHANGED_DURING_APPROVAL`. Pass `expectedContentHash` in `restore_file_version`.

ACCEPTANCE CRITERIA
- Given an approval answered after the deadline, then the file is unchanged
- Given a file edited by the user during approval, then `edit_file` returns the error and does not write

VERIFICATION
- Harness tests with scripted delayed answers and fake timers

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Keeps every approval-bound call under typical chat cut-offs.

MAIN RISK
Slow approvers see more retries. P0-T08 and P3-T03 make approving faster.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T10: Report check results truthfully

**Why:** `run_checks` returns `allPassed: true` when stages were only started in the background (Cloudflare) or when no check exists. Failures the parser does not recognise return no output at all. (Resolves LB-A-36, LB-A-52)

**Scope:** `src/execution/checksRunner.ts`, `src/mcp/executionTools.ts`, `src/mcp/tools.ts` (apply_and_verify, update_project_context warning), `src/context/contextEngine.ts`

**Implementer steps:**

1. Give each stage `status: "passed" | "failed" | "running" | "timed_out"` and the result an overall `status` that also allows `not_run`.
2. Keep the `allPassed` field; set it true only when at least one stage ran and every selected stage has status `passed`.
3. Requested but undetected checks are listed in `missing` and prevent `allPassed`.
4. Every non-passed stage includes `output_tail`: the last 40 lines, at most 4,000 characters, redacted.
5. Call `recordCheckResult` only for `passed` or `failed`.

**Acceptance criteria:**

- A project with no scripts returns `status: "not_run"`, `allPassed: false`
- A backgrounded stage returns `status: "running"` with its process id
- An unrecognised failure includes `output_tail`

**Verification:**

- Unit tests with a fake runner for each case

**On free chat tiers:** The bounded tail saves a follow-up call.

**Dependencies:** LB-P0-T01

**Effort:** S · **Risk:** Clients that treated `allPassed` as "no failure" now see false for empty projects. That is correct.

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

TASK LB-P0-T10: Report check results truthfully

PROBLEM
`run_checks` returns `allPassed: true` when stages were only started in the background (Cloudflare) or when no check exists. Failures the parser does not recognise return no output at all.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/execution/checksRunner.ts`, `src/mcp/executionTools.ts`, `src/mcp/tools.ts` (apply_and_verify, update_project_context warning), `src/context/contextEngine.ts`

STEPS
1. Give each stage `status: "passed" | "failed" | "running" | "timed_out"` and the result an overall `status` that also allows `not_run`.
2. Keep the `allPassed` field; set it true only when at least one stage ran and every selected stage has status `passed`.
3. Requested but undetected checks are listed in `missing` and prevent `allPassed`.
4. Every non-passed stage includes `output_tail`: the last 40 lines, at most 4,000 characters, redacted.
5. Call `recordCheckResult` only for `passed` or `failed`.

ACCEPTANCE CRITERIA
- A project with no scripts returns `status: "not_run"`, `allPassed: false`
- A backgrounded stage returns `status: "running"` with its process id
- An unrecognised failure includes `output_tail`

VERIFICATION
- Unit tests with a fake runner for each case

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
The bounded tail saves a follow-up call.

MAIN RISK
Clients that treated `allPassed` as "no failure" now see false for empty projects. That is correct.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T11: Protect security settings from workspaces and make auto-start opt-in

**Why:** A repository's `.vscode/settings.json` can turn off approvals and auth, open a public tunnel or choose the `cloudflared` binary to launch. After first setup the extension also auto-starts in any folder. (Resolves LB-A-10, LB-A-39)

**Scope:** `package.json` contributes.configuration, `src/extension.ts`, `src/ui/connectorPanel.ts`

**Implementer steps:**

1. Add `"scope": "machine"` to `autonomy`, `turboMode`, `mcp.requireAuth`, `mcp.port`, `ngrok.enabled`, `ngrok.authtoken`, `ngrok.domain`, `ngrok.allowEphemeralFallback`, `public.provider`, `cloudflared.path`, `hub.enabled`, `hub.port`, `hub.routeRootToFocusedWindow`, `clients.geminiTrust`, `auditLogEnabled`, `edit.requireRead`, `approvalTimeoutMs`.
2. Add `capabilities.untrustedWorkspaces: { "supported": false }`.
3. Replace the `hasCompletedSetup` auto-start with a per-workspace opt-in stored in `workspaceState` (`workspacemcp.autoStartThisWorkspace`, default false). Offer it once after a successful manual start.
4. If auto-start is on and the tunnel is public, still show a notification with a "Stop" button.

**UI copy:**

- "Start WorkspaceMCP automatically whenever you open this folder?" Buttons: "Yes, for this folder" · "No"

**Acceptance criteria:**

- A workspace setting `workspacemcp.autonomy: "full"` is ignored
- Opening a new folder after setup does not start the server

**Verification:**

- A test that reads `package.json` and asserts the scope of each listed key
- Manual: open a second folder

**On free chat tiers:** One click to start in a new folder.

**Dependencies:** none

**Effort:** S · **Risk:** Users who set these per workspace lose that. State it in the changelog.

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

TASK LB-P0-T11: Protect security settings from workspaces and make auto-start opt-in

PROBLEM
A repository's `.vscode/settings.json` can turn off approvals and auth, open a public tunnel or choose the `cloudflared` binary to launch. After first setup the extension also auto-starts in any folder.

DEPENDS ON (must already be merged)
none

LIKELY FILES
`package.json` contributes.configuration, `src/extension.ts`, `src/ui/connectorPanel.ts`

STEPS
1. Add `"scope": "machine"` to `autonomy`, `turboMode`, `mcp.requireAuth`, `mcp.port`, `ngrok.enabled`, `ngrok.authtoken`, `ngrok.domain`, `ngrok.allowEphemeralFallback`, `public.provider`, `cloudflared.path`, `hub.enabled`, `hub.port`, `hub.routeRootToFocusedWindow`, `clients.geminiTrust`, `auditLogEnabled`, `edit.requireRead`, `approvalTimeoutMs`.
2. Add `capabilities.untrustedWorkspaces: { "supported": false }`.
3. Replace the `hasCompletedSetup` auto-start with a per-workspace opt-in stored in `workspaceState` (`workspacemcp.autoStartThisWorkspace`, default false). Offer it once after a successful manual start.
4. If auto-start is on and the tunnel is public, still show a notification with a "Stop" button.

UI COPY (use these words)
- "Start WorkspaceMCP automatically whenever you open this folder?" Buttons: "Yes, for this folder" · "No"

ACCEPTANCE CRITERIA
- A workspace setting `workspacemcp.autonomy: "full"` is ignored
- Opening a new folder after setup does not start the server

VERIFICATION
- A test that reads `package.json` and asserts the scope of each listed key
- Manual: open a second folder

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
One click to start in a new folder.

MAIN RISK
Users who set these per workspace lose that. State it in the changelog.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T12: Harden the OAuth flow used by Gemini Web and others

**Why:** OAuth returns the primary token to anyone who consents with any valid token, does not check redirect URIs against the registered client, and allows missing PKCE. (Resolves LB-A-6, LB-A-7)

**Scope:** `src/auth/oauthServer.ts`, `src/auth/authenticationManager.ts`, `src/auth/oauthServer.test.ts`, `src/hub/hubServer.ts` (accepting issued tokens), `src/mcp/server.ts`

**Implementer steps:**

1. Persist registered clients and grants in SecretStorage so a restart does not break connectors.
2. On token exchange, issue a new random access token (`local_oauth_…`) tied to a grant record `{clientName, redirectHost, createdAt, lastUsedAt, issuedFromTokenId}`. Never return the primary or a named token.
3. Make refresh rotate both tokens. Revoking the grant, or the token that authorised it, kills both.
4. Require the `redirect_uri` to equal one registered for that `client_id`. Allow `https:`, and `http:` only for loopback.
5. Require `code_challenge` with method S256. Limit `/oauth/register` to 20 stored clients per hour, evicting unused ones.
6. On the consent page show the redirect host in large type. After form submit, ask for confirmation in VS Code before issuing the code.
7. Send issued-token hashes to the Hub (see P0-T13 for the update route).
8. Keep static-token auth (header and query) working exactly as today.

**UI copy:**

- VS Code dialog: "Connect {clientName}? It will send the sign-in code to {redirectHost}. Only continue if you just started this connection." Buttons: "Connect" · "Deny"
- Consent page line: "You will be sent back to {redirectHost}."

**Acceptance criteria:**

- The access token from OAuth differs from the primary token
- Revoking the grant makes the next `/mcp` call return 401, directly and through the Hub
- An unregistered redirect URI or missing PKCE returns 400

**Verification:**

- Extend `oauthServer.test.ts`; manual connect from Gemini Web and Kimi

**On free chat tiers:** Gemini Web keeps working with one extra confirmation per connection.

**Dependencies:** LB-P0-T01, LB-P0-T13

**Effort:** L · **Risk:** A client that relies on loose redirect matching breaks. Log the rejected URI so it can be diagnosed.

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

TASK LB-P0-T12: Harden the OAuth flow used by Gemini Web and others

PROBLEM
OAuth returns the primary token to anyone who consents with any valid token, does not check redirect URIs against the registered client, and allows missing PKCE.

DEPENDS ON (must already be merged)
LB-P0-T01, LB-P0-T13

LIKELY FILES
`src/auth/oauthServer.ts`, `src/auth/authenticationManager.ts`, `src/auth/oauthServer.test.ts`, `src/hub/hubServer.ts` (accepting issued tokens), `src/mcp/server.ts`

STEPS
1. Persist registered clients and grants in SecretStorage so a restart does not break connectors.
2. On token exchange, issue a new random access token (`local_oauth_…`) tied to a grant record `{clientName, redirectHost, createdAt, lastUsedAt, issuedFromTokenId}`. Never return the primary or a named token.
3. Make refresh rotate both tokens. Revoking the grant, or the token that authorised it, kills both.
4. Require the `redirect_uri` to equal one registered for that `client_id`. Allow `https:`, and `http:` only for loopback.
5. Require `code_challenge` with method S256. Limit `/oauth/register` to 20 stored clients per hour, evicting unused ones.
6. On the consent page show the redirect host in large type. After form submit, ask for confirmation in VS Code before issuing the code.
7. Send issued-token hashes to the Hub (see P0-T13 for the update route).
8. Keep static-token auth (header and query) working exactly as today.

UI COPY (use these words)
- VS Code dialog: "Connect {clientName}? It will send the sign-in code to {redirectHost}. Only continue if you just started this connection." Buttons: "Connect" · "Deny"
- Consent page line: "You will be sent back to {redirectHost}."

ACCEPTANCE CRITERIA
- The access token from OAuth differs from the primary token
- Revoking the grant makes the next `/mcp` call return 401, directly and through the Hub
- An unregistered redirect URI or missing PKCE returns 400

VERIFICATION
- Extend `oauthServer.test.ts`; manual connect from Gemini Web and Kimi

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Gemini Web keeps working with one extra confirmation per connection.

MAIN RISK
A client that relies on loose redirect matching breaks. Log the rejected URI so it can be diagnosed.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T13: Keep Hub authentication in step and reduce what it exposes

**Why:** Revoked tokens keep working through the Hub, its health endpoint publishes your project list, its rate limit can lock you out, and the origin check allows DNS rebinding. (Resolves LB-A-5, LB-A-8, LB-A-13, LB-A-14)

**Scope:** `src/hub/hubServer.ts`, `src/hub/hubClient.ts`, `src/connectionService.ts`, `src/extension.ts`, `src/mcp/transport.ts`

**Implementer steps:**

1. Add a secret-protected `POST /_hub/auth` that replaces shared, named, project and OAuth hashes. Call it after every create, revoke and rotate.
2. Public `/healthz` returns only `{ok:true, role:"hub"}`. Return details only when the request carries the hub secret. Update `probeHubHealth` and callers.
3. Check the token before applying any rate limit, so a valid token is never blocked. Count failures per `x-forwarded-for` first hop when the socket is loopback.
4. Origin check: allow no Origin, loopback origins, the current tunnel host, and entries in a new machine-scoped setting `workspacemcp.mcp.allowedOrigins`. Apply it in both the Hub and the window server. Include known chat web origins only if testing shows a client sends them.

**Acceptance criteria:**

- After "Revoke Client Token", that token gets 401 at the Hub within 2 s
- A newly created token works at the Hub without restart
- Unauthenticated `/healthz` contains no project names
- A request with `Host` and `Origin` both `evil.example` is rejected

**Verification:**

- Extend `hubServer.test.ts`

**On free chat tiers:** No change in normal use.

**Dependencies:** LB-P0-T01

**Effort:** M · **Risk:** A web client sends an unexpected Origin and is refused. The log must print the refused origin.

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

TASK LB-P0-T13: Keep Hub authentication in step and reduce what it exposes

PROBLEM
Revoked tokens keep working through the Hub, its health endpoint publishes your project list, its rate limit can lock you out, and the origin check allows DNS rebinding.

DEPENDS ON (must already be merged)
LB-P0-T01

LIKELY FILES
`src/hub/hubServer.ts`, `src/hub/hubClient.ts`, `src/connectionService.ts`, `src/extension.ts`, `src/mcp/transport.ts`

STEPS
1. Add a secret-protected `POST /_hub/auth` that replaces shared, named, project and OAuth hashes. Call it after every create, revoke and rotate.
2. Public `/healthz` returns only `{ok:true, role:"hub"}`. Return details only when the request carries the hub secret. Update `probeHubHealth` and callers.
3. Check the token before applying any rate limit, so a valid token is never blocked. Count failures per `x-forwarded-for` first hop when the socket is loopback.
4. Origin check: allow no Origin, loopback origins, the current tunnel host, and entries in a new machine-scoped setting `workspacemcp.mcp.allowedOrigins`. Apply it in both the Hub and the window server. Include known chat web origins only if testing shows a client sends them.

ACCEPTANCE CRITERIA
- After "Revoke Client Token", that token gets 401 at the Hub within 2 s
- A newly created token works at the Hub without restart
- Unauthenticated `/healthz` contains no project names
- A request with `Host` and `Origin` both `evil.example` is rejected

VERIFICATION
- Extend `hubServer.test.ts`

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
No change in normal use.

MAIN RISK
A web client sends an unexpected Origin and is refused. The log must print the refused origin.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T14: Remove the token from the AI setup prompt

**Why:** "Copy AI Setup Prompt" contains the primary token and tells the user to paste it into a chatbot. (Resolves LB-A-9)

**Scope:** `src/mcp/clientConfigs.ts`, `src/mcp/clientConfigs.test.ts`, `src/connectionService.ts`, `src/ui/connectorPanel.ts`

**Implementer steps:**

1. Delete `token` and `authenticatedUrl` from `AiSetupPromptOptions` and from the generated text, including the embedded JSON snippet.
2. Replace them with: "Authentication is already configured in the connector settings. Never ask me for the token."
3. Rename the button to "Copy starter prompt".

**UI copy:**

- Button: "Copy starter prompt"
- Toast: "Starter prompt copied. It contains no password. Add the connector first, then paste this into the chat."

**Acceptance criteria:**

- For any input, the prompt contains no `local_` string and no `access_token`

**Verification:**

- Unit test asserting the above

**On free chat tiers:** Shorter prompt, fewer tokens.

**Dependencies:** none

**Effort:** S · **Risk:** Someone used the prompt to transfer the token. The connector copy buttons remain.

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

TASK LB-P0-T14: Remove the token from the AI setup prompt

PROBLEM
"Copy AI Setup Prompt" contains the primary token and tells the user to paste it into a chatbot.

DEPENDS ON (must already be merged)
none

LIKELY FILES
`src/mcp/clientConfigs.ts`, `src/mcp/clientConfigs.test.ts`, `src/connectionService.ts`, `src/ui/connectorPanel.ts`

STEPS
1. Delete `token` and `authenticatedUrl` from `AiSetupPromptOptions` and from the generated text, including the embedded JSON snippet.
2. Replace them with: "Authentication is already configured in the connector settings. Never ask me for the token."
3. Rename the button to "Copy starter prompt".

UI COPY (use these words)
- Button: "Copy starter prompt"
- Toast: "Starter prompt copied. It contains no password. Add the connector first, then paste this into the chat."

ACCEPTANCE CRITERIA
- For any input, the prompt contains no `local_` string and no `access_token`

VERIFICATION
- Unit test asserting the above

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Shorter prompt, fewer tokens.

MAIN RISK
Someone used the prompt to transfer the token. The connector copy buttons remain.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T15: Replace the token-in-URL flow with per-connection tokens

**Why:** Claude.ai and ChatGPT are set up with the primary token in the URL, so one leak exposes everything and rotating it breaks every client. All clients have the same permissions and share session grants. (Resolves LB-A-11, LB-A-12)

**Scope:** `src/auth/authenticationManager.ts`, `src/connectionService.ts`, `src/mcp/server.ts`, `src/hub/hubServer.ts`, `src/security/sessionApprovals.ts`, `src/security/permissionManager.ts`, `src/ui/connectorPanel.ts`

**Implementer steps:**

1. Extend named tokens with `kind: "url" | "header"`, `scope: "read" | "edit" | "full"`, `expiresAt?`.
2. "Copy URL for {client}" creates or reuses a `url`-kind named token for that client and never uses the primary token. Default expiry: none, but show last use.
3. Enforce scope server-side: `read` lists and runs only read-only tools; `edit` adds file mutation tools; `full` is everything. Enforce at registration and again at call time.
4. Keep accepting `?access_token=` with the primary token for compatibility. Log one warning per day and show a sidebar banner. Add machine setting `workspacemcp.mcp.allowPrimaryTokenInUrl` (default true now; change in a later major version).
5. Stop accepting the `token` and `api_key` query names only behind that same setting.
6. Key session approvals on token id, and on the session id when present, never on the display label.
7. Offer OAuth (P0-T12) first in the UI for clients that support it.

**UI copy:**

- Banner: "A client is using your main password inside a web address. Create a separate address for it so you can switch it off on its own." Button: "Create address"
- Scope choices: "Look only" · "Look and edit" · "Edit and run commands"

**Acceptance criteria:**

- Revoking Claude's token leaves ChatGPT working
- A `read` token cannot call `edit_file` even by name
- Existing URLs with the primary token still work and raise the banner
- A grant made by one token does not apply to another

**Verification:**

- Harness tests per scope; manual connect from Claude.ai and ChatGPT with "No sign-in"

**On free chat tiers:** Free tiers that only accept a URL keep working.

**Dependencies:** LB-P0-T12, LB-P0-T13

**Effort:** L · **Risk:** Breaking shipped connectors. Compatibility stays on by default.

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

TASK LB-P0-T15: Replace the token-in-URL flow with per-connection tokens

PROBLEM
Claude.ai and ChatGPT are set up with the primary token in the URL, so one leak exposes everything and rotating it breaks every client. All clients have the same permissions and share session grants.

DEPENDS ON (must already be merged)
LB-P0-T12, LB-P0-T13

LIKELY FILES
`src/auth/authenticationManager.ts`, `src/connectionService.ts`, `src/mcp/server.ts`, `src/hub/hubServer.ts`, `src/security/sessionApprovals.ts`, `src/security/permissionManager.ts`, `src/ui/connectorPanel.ts`

STEPS
1. Extend named tokens with `kind: "url" | "header"`, `scope: "read" | "edit" | "full"`, `expiresAt?`.
2. "Copy URL for {client}" creates or reuses a `url`-kind named token for that client and never uses the primary token. Default expiry: none, but show last use.
3. Enforce scope server-side: `read` lists and runs only read-only tools; `edit` adds file mutation tools; `full` is everything. Enforce at registration and again at call time.
4. Keep accepting `?access_token=` with the primary token for compatibility. Log one warning per day and show a sidebar banner. Add machine setting `workspacemcp.mcp.allowPrimaryTokenInUrl` (default true now; change in a later major version).
5. Stop accepting the `token` and `api_key` query names only behind that same setting.
6. Key session approvals on token id, and on the session id when present, never on the display label.
7. Offer OAuth (P0-T12) first in the UI for clients that support it.

UI COPY (use these words)
- Banner: "A client is using your main password inside a web address. Create a separate address for it so you can switch it off on its own." Button: "Create address"
- Scope choices: "Look only" · "Look and edit" · "Edit and run commands"

ACCEPTANCE CRITERIA
- Revoking Claude's token leaves ChatGPT working
- A `read` token cannot call `edit_file` even by name
- Existing URLs with the primary token still work and raise the banner
- A grant made by one token does not apply to another

VERIFICATION
- Harness tests per scope; manual connect from Claude.ai and ChatGPT with "No sign-in"

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Free tiers that only accept a URL keep working.

MAIN RISK
Breaking shipped connectors. Compatibility stays on by default.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T16: Fix script injection in the sidebar approval card

**Why:** Approval ids containing model-controlled text are placed in inline `onclick` JavaScript without escaping backslashes, so a crafted command can turn a "Deny" click into another action. (Resolves LB-A-22)

**Scope:** `src/ui/connectorPanel.ts`, `src/ui/permissionsViewHtml.ts`

**Implementer steps:**

1. Replace every inline event handler with `data-action` and `data-id` attributes and one delegated `click` listener.
2. Escape `'` as `&#39;` in `escapeHtml`.
3. Use a per-render nonce: `script-src 'nonce-…'`; remove `'unsafe-inline'` for scripts.
4. On the extension side, accept `resolveApproval` only for ids currently pending.

**Acceptance criteria:**

- A command containing a backslash, quote and newline renders as text and both buttons work
- The rendered HTML contains no `onclick=`

**Verification:**

- Unit test rendering a hostile string; manual click-through of every sidebar button

**On free chat tiers:** No change in chat behaviour.

**Dependencies:** none

**Effort:** S · **Risk:** A missed button stops working. Test each action.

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

TASK LB-P0-T16: Fix script injection in the sidebar approval card

PROBLEM
Approval ids containing model-controlled text are placed in inline `onclick` JavaScript without escaping backslashes, so a crafted command can turn a "Deny" click into another action.

DEPENDS ON (must already be merged)
none

LIKELY FILES
`src/ui/connectorPanel.ts`, `src/ui/permissionsViewHtml.ts`

STEPS
1. Replace every inline event handler with `data-action` and `data-id` attributes and one delegated `click` listener.
2. Escape `'` as `&#39;` in `escapeHtml`.
3. Use a per-render nonce: `script-src 'nonce-…'`; remove `'unsafe-inline'` for scripts.
4. On the extension side, accept `resolveApproval` only for ids currently pending.

ACCEPTANCE CRITERIA
- A command containing a backslash, quote and newline renders as text and both buttons work
- The rendered HTML contains no `onclick=`

VERIFICATION
- Unit test rendering a hostile string; manual click-through of every sidebar button

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
No change in chat behaviour.

MAIN RISK
A missed button stops working. Test each action.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T17: Limit localhost requests to allowed ports

**Why:** `wait_for_local_server` probes any localhost port without approval, and `http_request` can reach WorkspaceMCP's own endpoints with custom internal headers. (Resolves LB-A-26)

**Scope:** `src/execution/httpClient.ts`, `src/mcp/executionTools.ts`, `package.json` settings

**Implementer steps:**

1. Add machine setting `workspacemcp.http.allowedPorts` (array of numbers or "start-end" strings, default `["3000-3999", "4000-4999", "5000-5999", "8000-8999"]`).
2. Ports detected from processes WorkspaceMCP started are allowed automatically.
3. Any other port asks the user once per session, for both tools.
4. Always refuse the window server port, the Hub port and ports 22, 2375, 2376.
5. Remove request headers starting `x-workspacemcp-` or `x-repobridge-`.

**UI copy:**

- "{client} wants to contact local port {port}, which is not on your allowed list." Buttons: "Allow this port (Session)" · "Deny"

**Acceptance criteria:**

- A request to the Hub port is refused in every mode
- Port 9229 prompts; port 3000 behaves as today

**Verification:**

- Unit tests for parsing and decisions

**On free chat tiers:** No extra calls.

**Dependencies:** LB-P0-T07

**Effort:** S · **Risk:** Unusual dev ports prompt once.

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

TASK LB-P0-T17: Limit localhost requests to allowed ports

PROBLEM
`wait_for_local_server` probes any localhost port without approval, and `http_request` can reach WorkspaceMCP's own endpoints with custom internal headers.

DEPENDS ON (must already be merged)
LB-P0-T07

LIKELY FILES
`src/execution/httpClient.ts`, `src/mcp/executionTools.ts`, `package.json` settings

STEPS
1. Add machine setting `workspacemcp.http.allowedPorts` (array of numbers or "start-end" strings, default `["3000-3999", "4000-4999", "5000-5999", "8000-8999"]`).
2. Ports detected from processes WorkspaceMCP started are allowed automatically.
3. Any other port asks the user once per session, for both tools.
4. Always refuse the window server port, the Hub port and ports 22, 2375, 2376.
5. Remove request headers starting `x-workspacemcp-` or `x-repobridge-`.

UI COPY (use these words)
- "{client} wants to contact local port {port}, which is not on your allowed list." Buttons: "Allow this port (Session)" · "Deny"

ACCEPTANCE CRITERIA
- A request to the Hub port is refused in every mode
- Port 9229 prompts; port 3000 behaves as today

VERIFICATION
- Unit tests for parsing and decisions

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
No extra calls.

MAIN RISK
Unusual dev ports prompt once.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~

---

## TASK LB-P0-T18: Make the Hub follow current settings and repair its tunnel

**Why:** A running Hub ignores new settings, so disabling the public tunnel can leave it open. Tunnel recovery does nothing in Hub mode while the UI shows "connected". (Resolves LB-A-40, LB-A-41)

**Scope:** `src/hub/hubClient.ts`, `src/hub/hubDaemon.ts`, `src/hub/hubServer.ts`, `src/connectionService.ts`, `src/ui/statusBar.ts`

**Implementer steps:**

1. Hash the daemon config (tunnel on/off, provider, domain, auth requirement). Store it in the registry. On mismatch, ask the running Hub to shut down through `POST /_hub/shutdown` and start a new one.
2. If another open window needs the public tunnel, tell the user and let them choose.
3. Move tunnel health monitoring into the daemon: probe every 30 s, restart after 2 failures with backoff, publish `tunnelState` and `publicUrl` in the secret-protected health response.
4. The window reads that state. Status bar shows `reconnecting` or `error` truthfully.
5. When the public URL changes, notify with a one-click copy.

**UI copy:**

- "Your public address changed. Update it in your chat connectors." Button: "Copy new address"
- "Other open projects use the public tunnel. Turn it off for all of them?" Buttons: "Turn off for all" · "Keep it on"

**Acceptance criteria:**

- Setting the tunnel off and restarting makes the public URL stop responding
- Killing the tunnel leads to a restart without user action
- A URL change always produces a notification

**Verification:**

- Hub tests with a fake tunnel; manual with ngrok

**On free chat tiers:** Prevents wasted chat turns against a dead URL.

**Dependencies:** LB-P0-T13

**Effort:** M · **Risk:** Restart loops. Cap at 5 attempts, then show the error.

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

TASK LB-P0-T18: Make the Hub follow current settings and repair its tunnel

PROBLEM
A running Hub ignores new settings, so disabling the public tunnel can leave it open. Tunnel recovery does nothing in Hub mode while the UI shows "connected".

DEPENDS ON (must already be merged)
LB-P0-T13

LIKELY FILES
`src/hub/hubClient.ts`, `src/hub/hubDaemon.ts`, `src/hub/hubServer.ts`, `src/connectionService.ts`, `src/ui/statusBar.ts`

STEPS
1. Hash the daemon config (tunnel on/off, provider, domain, auth requirement). Store it in the registry. On mismatch, ask the running Hub to shut down through `POST /_hub/shutdown` and start a new one.
2. If another open window needs the public tunnel, tell the user and let them choose.
3. Move tunnel health monitoring into the daemon: probe every 30 s, restart after 2 failures with backoff, publish `tunnelState` and `publicUrl` in the secret-protected health response.
4. The window reads that state. Status bar shows `reconnecting` or `error` truthfully.
5. When the public URL changes, notify with a one-click copy.

UI COPY (use these words)
- "Your public address changed. Update it in your chat connectors." Button: "Copy new address"
- "Other open projects use the public tunnel. Turn it off for all of them?" Buttons: "Turn off for all" · "Keep it on"

ACCEPTANCE CRITERIA
- Setting the tunnel off and restarting makes the public URL stop responding
- Killing the tunnel leads to a restart without user action
- A URL change always produces a notification

VERIFICATION
- Hub tests with a fake tunnel; manual with ngrok

HOW USERS ON FREE CHAT TIERS ARE AFFECTED (preserve this)
Prevents wasted chat turns against a dead URL.

MAIN RISK
Restart loops. Cap at 5 attempts, then show the error.

DEFINITION OF DONE
1. Every acceptance criterion is met and covered by an automated test, or listed as manual-only with the exact steps.
2. npm run typecheck and npm test pass. Paste the real output; do not claim a pass you did not run.
3. Reply with: files changed, a short explanation, test output, anything you could not verify, and any behaviour change to note in the changelog.
~~~~
