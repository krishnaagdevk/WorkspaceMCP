# WorkspaceMCP — Audit Report

Date: 2026-12-10. Version audited: 1.1.0, branch `chore/baseline-snapshot`, commit `d847fbe`.

> **Do not run this build with a public tunnel on a project that matters until Phase 0 is done.**
> A connected model (or anyone holding a token) can currently run code and read files outside the
> workspace without any approval prompt. See LB-A-15, 16, 17 and 29.
>
> **Do not push this folder (`docs/audit/`) to a public repository before Phase 0 ships.**
> It describes how to exploit the current build.

## How to read this

Your brief assumed only the README was available. The source was available, so findings are
graded against the code:

| Tag | Meaning |
|-----|---------|
| `CONFIRMED-RUN` | Reproduced by calling the real function from the repo |
| `CONFIRMED` | Read directly in the source (file and line given) |
| `SUSPECTED` | Depends on runtime or third-party client behaviour that was not exercised |

Severity: **P0** = security hole or silent wrong result, fix before further use. **P1** = breaks
real work or weakens safety. **P2** = friction or correctness edge. **P3** = polish.

Baseline at audit time: `npm run typecheck` passes; `npm test` passes 189/189. The P0s below are
not covered by any test. Nothing was run against a live server, a tunnel or a real chat client.

## Corrections to the product description

- `apply_patch` **does** validate every target before writing and rolls back on failure. What is
  missing is a single summary approval (LB-A-21).
- The default tool surface is **40 tools** (`workspacemcp.toolProfile = "core"`), not 60.
- WorkspaceMCP runs a **Hub** daemon by default (`workspacemcp.hub.enabled = true`) that owns the
  tunnel and forwards to each window. Several findings are Hub-specific.
- WorkspaceMCP **does** auto-start after first setup, although the README says it does not.
- There is also a built-in agent view (`src/agent/`). It was not audited; it is outside your goal.

## Summary

| Severity | Count | Headline |
|----------|-------|----------|
| P0 | 14 | No-approval code execution and file reads, secret leaks, token escalation, approval bypasses, false "all checks passed" |
| P1 | 28 | Free-tier fitness, Hub staleness, process leaks, audit gaps, onboarding |
| P2 | 23 | Ergonomics, UX, docs |
| P3 | 4 | Polish |

---

## A. MCP protocol compliance

**LB-A-1 | A | P1 | CONFIRMED** — Per-client tool profiles never take effect
- Evidence: `src/mcp/server.ts:170` filters tools with the global `toolProfile`; `server.ts:424` computes a per-client `effectiveProfile` and only logs it.
- Impact: Gemini and Kimi get 40 tools, not the 14-tool lite set the code intends.
- Fix: Resolve the profile before registering tools; add path variants (LB-P1-T01).

**LB-A-2 | A | P2 | CONFIRMED** (client effect SUSPECTED) — Model guidance is in the wrong field
- Evidence: `server.ts:107-117` puts usage rules in `description`; MCP's field for model guidance is `instructions`.
- Impact: Clients are unlikely to show the model the project and batching rules.
- Fix: Pass `{ instructions }` as the second `McpServer` argument.

**LB-A-3 | A | P2 | CONFIRMED** — Inconsistent error shape
- Evidence: `src/core/errors.ts:53` returns text only; `src/mcp/tools.ts:1997` throws for blocked tools before the `try`, so no structured result and no audit entry; plain `Error`s (localhost URL, regex) carry no code.
- Impact: Models cannot branch reliably on failures.
- Fix: One error envelope with `code`, `message`, `next_step`, `retryable`.

**LB-A-4 | A | P3 | CONFIRMED** — Only one MCP path per project
- Evidence: `server.ts:455` serves `/mcp` only (Hub adds `/p/<slug>/mcp`).
- Impact: No way for a user to pick a smaller tool set for one client.
- Fix: `/mcp/lite`, `/mcp/core`, `/mcp/full` (LB-P1-T01).

**LB-A-5 | A | P2 | CONFIRMED** — Origin check does not stop DNS rebinding
- Evidence: `src/mcp/transport.ts:39-61` accepts any `Origin` equal to the `Host` header. The Hub does no origin check.
- Impact: With `mcp.requireAuth=false`, a web page on a rebound domain can call tools.
- Fix: Allow only loopback origins, the active tunnel host and a configured allowlist.

## B. Authentication and authorisation

**LB-A-6 | B | P0 | CONFIRMED** — OAuth upgrades any token to the master token
- Evidence: `src/auth/oauthServer.ts:262` accepts any valid token (named ones included); `:358` and `:388` always return the primary token.
- Impact: A revocable per-client token becomes permanent full access. Revoking it does nothing; a refresh token keeps fetching the newest primary token after rotation.
- Fix: Issue a separate per-grant token bound to the consenting identity; revoke with it.

**LB-A-7 | B | P0 | CONFIRMED** — OAuth consent can be phished
- Evidence: `oauthServer.ts:200-225` never checks `redirect_uri` against the registered client; `:290` makes PKCE optional; the consent page shows only the caller-supplied client name.
- Impact: A link to your own tunnel with an attacker redirect, plus one pasted token, hands over the workspace.
- Fix: Require registered redirect URIs and S256 PKCE; show the redirect host; require a confirmation in VS Code.

**LB-A-8 | B | P0 | CONFIRMED** — Revoked tokens keep working through the Hub
- Evidence: `src/extension.ts:228` revokes without telling the Hub; hashes are only sent on window registration (`src/hub/hubServer.ts:582-598`); the window then trusts the Hub secret (`server.ts:470`). New named tokens are rejected by the Hub for the same reason.
- Impact: "Revoke Client Token" does not revoke until a restart.
- Fix: Push auth hashes to the Hub on every create, revoke and rotate.

**LB-A-9 | B | P0 | CONFIRMED** — "Copy AI Setup Prompt" pastes the master token into a chat
- Evidence: `src/mcp/clientConfigs.ts:239-246` writes the token into the prompt three ways; the success message says to paste it into ChatGPT, Claude, Gemini or Kimi.
- Impact: The credential lands in third-party chat history.
- Fix: Never put a token in a prompt.

**LB-A-10 | B | P0 | CONFIRMED** — A repository can reconfigure your security
- Evidence: no `"scope"` on any setting in `package.json`, so a workspace `.vscode/settings.json` can set `autonomy`, `turboMode`, `mcp.requireAuth`, `ngrok.enabled`, `cloudflared.path` (an executable that gets launched) and `clients.geminiTrust`.
- Impact: Opening and trusting a cloned repo can disable approvals or run a binary, helped by auto-start (LB-A-39).
- Fix: Mark these settings `"scope": "machine"`.

**LB-A-11 | B | P1 | CONFIRMED** (client logging SUSPECTED) — Token in URL
- Evidence: `src/auth/authenticationManager.ts:195` accepts `access_token`, `token` and `api_key`; this is the shipped Claude/ChatGPT flow; the Kimi plugin export can embed it in a file in Downloads.
- Impact: Leaks through connector settings screens, screenshots, clipboard history and tunnel request inspectors. The copied URL carries the **primary** token.
- Fix: Per-connector, separately revocable URL tokens that are never the primary token; prefer OAuth; deprecation warning for the primary token in a URL.

**LB-A-12 | B | P1 | CONFIRMED** — No per-client permissions
- Evidence: every token gets the full tool list. In stateless mode (default) a tool call carries no client name (`server.ts:417-423`), so shared-token clients all appear as "MCP client" and share session approvals (`src/security/sessionApprovals.ts`).
- Impact: "Allow src/ (Session)" granted to Claude also covers ChatGPT and Grok.
- Fix: Per-token identity and scope (read-only / edit / execute); key grants on token id plus session.

**LB-A-13 | B | P1 | CONFIRMED** — Hub health endpoint is public
- Evidence: `src/hub/hubServer.ts:538-554` returns project names, folders, ports, process id and public URL without auth, and the tunnel points at the Hub.
- Impact: Anyone who finds the URL learns what you are working on.
- Fix: Public requests get `{ok:true}` only.

**LB-A-14 | B | P2 | CONFIRMED** — Rate limiting locks out the wrong people
- Evidence: `hubServer.ts:169-186` keys on the socket address, which is `127.0.0.1` for all tunnel traffic. `/oauth/register` has no limit.
- Impact: 30 bad requests from anyone block you for a minute, repeatedly.
- Fix: Never block valid tokens; limit failures by forwarded address; cap registrations.

## C. Approval and execution safety

**LB-A-15 | C | P0 | CONFIRMED-RUN** — Write and execute code with no approval
- Evidence: `classifyCommand` returns `safe` for `echo process.exit(0) > src/x.js` and then for `node src/x.js` (`src/execution/commandPolicy.ts:33-51, 71-110`).
- Impact: Arbitrary code execution in the default `ask` mode with zero prompts.
- Fix: Any redirection needs approval; running a script file is never auto-safe.

**LB-A-16 | C | P0 | CONFIRMED-RUN** — Read any file with no approval
- Evidence: `head .env`, `grep -r KEY .env`, `rg . .env`, `findstr . .env`, `tail C:/Users/x/.ssh/id_rsa`, `head ../outside.txt` and `git log -p` all classify `safe`.
- Impact: Bypasses workspace boundaries and sensitive-file prompts. `~/.workspacemcp/hub-secret` is readable this way, and `http_request` lets the caller send it as a header, which skips token auth.
- Fix: Remove file-reading programs from the safe list; check every argument that looks like a path.

**LB-A-17 | C | P0 | CONFIRMED** — Checks run project scripts without command approval
- Evidence: `run_checks` (`src/mcp/executionTools.ts:490-526`) and `apply_and_verify` (`src/mcp/tools.ts:831-851`) never call `authorizeCommand`; `run_checks` is annotated read-only.
- Impact: Edit `package.json`, call `run_checks`, run anything.
- Fix: Authorise detected check commands; remember approval per script-content hash.

**LB-A-18 | C | P0 | CONFIRMED-RUN** — One approval is reused for different content
- Evidence: approval keys are `tool:path:client` (`permissionManager.ts:653-659`); a second queued call with the same key returns the first call's decision and shows no prompt (`approvalQueue.ts:120-123`). Commands are keyed on their first 120 characters (`permissionManager.ts:390`).
- Impact: Content you never saw is applied or executed.
- Fix: Put a hash of the full operation in the key.

**LB-A-19 | C | P0 | CONFIRMED** — "Approve All" approves deletes and secrets unseen
- Evidence: `approvalQueue.resolveAllPending` resolves every queued item with its first button, which includes "DELETE FILE", "DELETE EVERYTHING" and sensitive "Allow Once".
- Impact: One click approves destructive work you never read.
- Fix: Bulk approval covers ordinary edits only.

**LB-A-20 | C | P0 | CONFIRMED** — Changes apply after the model was told they timed out
- Evidence: `defaultToolDeadlineMs` gives `lsp_*` and `format_file` 10 s while approval waits 45 s; `withDeadline` rejects but does not cancel (`src/core/deadline.ts`). `run_tests` allows 300 s inside a 180 s deadline; `run_checks` runs several stages inside 120 s.
- Impact: Ghost renames and edits; the model retries and doubles them.
- Fix: Pause the deadline during approval, abort on expiry, and refuse to apply after expiry.

**LB-A-21 | C | P2 | CONFIRMED** — No patch summary or dry run
- Evidence: `tools.ts:911-999` prompts once per file; two operations on one path are not rejected; rollback errors are swallowed (`:1100`).
- Impact: Large patches flood prompts; you cannot judge the change as a whole.
- Fix: `dry_run`, duplicate-target rejection, one summary approval, reported rollback failures.

**LB-A-22 | C | P1 | CONFIRMED** — Script injection in the sidebar approval card
- Evidence: `src/ui/connectorPanel.ts:2075-2076` places the approval id (which contains model-chosen command or path text) in an inline `onclick` string and escapes `'` but not `\`. A newline also breaks the buttons.
- Impact: A crafted command can make clicking "Deny" send "approve all".
- Fix: Opaque ids in `data-*` attributes with one delegated listener; nonce CSP.

**LB-A-23 | C | P1 | CONFIRMED** — Process input is not gated
- Evidence: `executionTools.ts:234-257` calls no permission check.
- Impact: After approving one REPL or shell, unlimited commands follow unseen.
- Fix: Approve input, with an optional per-process session grant.

**LB-A-24 | C | P1 | CONFIRMED** — Approval flooding and stale dialogs
- Evidence: no queue limit or cooldown; each item's 45 s starts when queued, so later items expire unseen; VS Code dialogs stay open after timeout or sidebar decision; long-command ids differ between queue and dialog, so sidebar buttons do nothing.
- Impact: Missed prompts, false denials, clicks that do nothing.
- Fix: Cap and cooldown; start the timer when shown; sidebar-first approvals.

**LB-A-25 | C | P1 | CONFIRMED** — "Always Allow" and full autonomy remove gates
- Evidence: `src/security/autonomyPolicy.ts:35-37` returns allow before the never-auto list, so deletes and `.env` writes can be silent.
- Impact: Contradicts the rule that destructive operations keep a gate.
- Fix: Never-auto list wins over per-tool policy.

**LB-A-26 | C | P1 | CONFIRMED** — Localhost probing is open
- Evidence: `wait_for_local_server` needs no approval; neither it nor `http_request` limits ports; custom headers pass through, including `x-workspacemcp-hub-secret`.
- Impact: Port scanning and access to unrelated local services.
- Fix: Port allowlist setting; strip `x-workspacemcp-*` headers; block WorkspaceMCP's own ports.

**LB-A-27 | C | P2 | CONFIRMED** — Writes can differ from what was approved
- Evidence: `edit_file` re-applies to a changed file and writes without asking again (`tools.ts:581-609`); `restore_file_version` writes without an expected hash (`:1646`).
- Impact: Concurrent edits are silently merged or overwritten.
- Fix: Fail with `FILE_CHANGED_DURING_APPROVAL`.

**LB-A-28 | C | P2 | CONFIRMED** — Auto-approve can rewrite the approval rules
- Evidence: `workspace-auto` covers writes to `.vscode/`, `.github/`, `.husky/` and `package.json`.
- Impact: A model can raise its own autonomy or plant a hook.
- Fix: Treat these paths as always-prompt.

## D. Sensitive data

**LB-A-29 | D | P0 | CONFIRMED-RUN** — The "read the file first" error prints the file
- Evidence: `src/workspace/readTracker.ts:48-66` puts the first 40 lines in the error; `edit_file`, `write_file`, `insert_lines`, `replace_range` and `apply_patch` raise it before any sensitivity check.
- Impact: One failed edit on a never-read `.env` returns its secrets with no prompt.
- Fix: Never include content for sensitive paths; require read approval first.

**LB-A-30 | D | P0 | CONFIRMED-RUN** — Sensitive rules are case-sensitive
- Evidence: `isSensitivePath` returns false for `.ENV`, `.Env.local`, `ID_RSA` and `".env "`. Windows and macOS filesystems open the real file. Classification also uses the requested path, not the resolved symlink target.
- Impact: Silent reads of secrets on your machine (Windows).
- Fix: Normalise case and trailing dots/spaces; classify the real path.

**LB-A-31 | D | P1 | CONFIRMED-RUN** — Coverage gaps; rules not editable; no hard deny
- Evidence: false for `prod.env`, `.envrc`, `.mcp.json`; also missing `.cursor/mcp.json`, `.vscode/mcp.json` (WorkspaceMCP's own configs put its token there). The list is hard-coded.
- Impact: The model can read its own credential; you cannot protect project-specific files.
- Fix: Add patterns; user lists for "ask" and "never"; audit every hit.

**LB-A-32 | D | P1 | CONFIRMED-RUN** — Output redaction misses common secrets
- Evidence: `sk-ant-…`, `sk-proj-…`, `AIza…`, `github_pat_…`, `local_…`, `STRIPE_KEY=…` pass through unchanged.
- Impact: Secrets in logs reach the chat.
- Fix: More patterns, plus exact-match redaction of WorkspaceMCP's own tokens.

**LB-A-33 | D | P1 | CONFIRMED** — Audit log cannot answer "what did it do?"
- Evidence: `run_command` records the working directory, not the command (`executionTools.ts:89`); no approval source, no session; blocked calls unlogged; "View" dumps 50 raw JSON lines.
- Impact: No usable incident review.
- Fix: Record redacted command, decision source, session, token name.

**LB-A-34 | D | P1 | CONFIRMED** — Undo history stores secrets in plain text
- Evidence: `recordFileChange` saves previous content for every path into `edit-history-<id>.json` (`src/core/appServices.ts:68-72`). The newer file history already skips sensitive files.
- Impact: Copies of `.env` accumulate outside the project.
- Fix: Keep sensitive undo entries in memory only.

**LB-A-35 | D | P2 | SUSPECTED** — Diff redaction misses quoted paths
- Evidence: the regex in `src/git/gitContextProvider.ts:221` does not match git's quoted form used for unusual filenames.
- Impact: A sensitive diff with such a name is not redacted.
- Fix: Parse with `-z` name lists, or use pathspec excludes.

## E. Reliability and state

**LB-A-36 | E | P0 | CONFIRMED** — "All checks passed" when nothing ran
- Evidence: with Cloudflare and the default 120 s timeout, each stage is backgrounded and marked `success: true` (`src/execution/checksRunner.ts:48-60`); with no detected checks, `allPassed` is `true`. Both are saved as the last check result.
- Impact: The agent reports verified work that was never verified.
- Fix: Report `passed | failed | running | not_run`; `allPassed` only if something ran and passed.

**LB-A-37 | E | P1 | CONFIRMED** — Finished processes are never removed
- Evidence: `processManager.ts:109` counts all entries against the cap of 16; none are deleted until restart.
- Impact: After 16 starts, `start_process` fails for the rest of the session.
- Fix: Count running processes only; evict old finished ones.

**LB-A-38 | E | P1 | SUSPECTED** — Stop leaves child processes on Windows
- Evidence: `stopProcess` signals only the shell (`processManager.ts:388-404`); if it exits, the tree kill is skipped.
- Impact: Orphaned dev servers holding ports.
- Fix: Always kill the process tree.

**LB-A-39 | E | P2 | CONFIRMED** — Auto-start after first setup
- Evidence: `src/extension.ts:43` and `:457` start on `hasCompletedSetup`; README and the `autoStart` description say otherwise.
- Impact: Any folder you open can be exposed publicly without a click.
- Fix: Explicit opt-in per workspace.

**LB-A-40 | E | P1 | CONFIRMED** — The running Hub ignores new settings
- Evidence: `src/hub/hubClient.ts:89-98` reuses any healthy daemon. Public tunnel, auth requirement and domain are fixed at daemon start.
- Impact: Turning the public tunnel off can leave you public.
- Fix: Compare a config fingerprint; restart or reconfigure the Hub.

**LB-A-41 | E | P1 | CONFIRMED** — Tunnel recovery does nothing in Hub mode
- Evidence: `connectionService.ts:1115-1165` calls `ensureHubRunning`, which returns the same healthy Hub with its dead tunnel, then shows "connected". In non-Hub mode a new URL replaces the old one with no notice.
- Impact: Connectors fail while the UI says all is well.
- Fix: The Hub monitors and restarts its tunnel; notify on URL change.

**LB-A-42 | E | P1 | CONFIRMED** — Checkpoints are not a safety net
- Evidence: `git stash create` omits untracked files; restore does not remove files created later (`src/git/checkpoint.ts`); no `list_checkpoints`; neither checkpoint tool is in the default profile.
- Impact: "Restore" gives a mixed tree, and a new chat cannot find the id.
- Fix: Capture untracked files, list tool, pre-restore checkpoint.

**LB-A-43 | E | P2 | CONFIRMED** — Undo edge cases
- Evidence: one 30-entry stack shared by all clients; multi-file undo can half-apply (`undoExecutor.ts:82-237`); directories over 200 files or 5 MB are deleted with no snapshot; `format_file` and `lsp_rename` miss file history.
- Impact: Undo is less reliable than it looks.
- Fix: Pre-validate the batch; tell the user when no snapshot exists.

**LB-A-44 | E | P2 | CONFIRMED** — Project memory can vanish silently
- Evidence: invalid JSON is replaced by an empty context on the next write (`contextEngine.ts:93-97`); the store is keyed on absolute paths.
- Impact: Lost decisions after a crash or folder move.
- Fix: Back up and report; allow export into the repo.

## F. Free-tier and multi-model fitness

**LB-A-45 | F | P1 | CONFIRMED-RUN** — Tool list is large
- Evidence (measured `tools/list`):

  | Profile | Tools | Bytes | Approx. tokens |
  |---------|-------|-------|----------------|
  | lite | 14 | 12,941 | 3,200 |
  | core (default) | 40 | 35,478 | 8,900 |
  | full | 60 | 49,576 | 12,400 |

- Impact: Context spent before the first message; weaker tool choice. Per-client limits are SUSPECTED and change often: measure each client (LB-P1-T01).
- Fix: Smaller profiles, shorter schemas, path variants.

**LB-A-46 | F | P1 | CONFIRMED** (client cut-offs SUSPECTED) — Calls outlive chat timeouts
- Evidence: `run_command` 120 s, tests 300 s, Hub upstream 210 s; only `run_command` is clamped, only for Cloudflare.
- Impact: The chat gives up while work continues; the model retries.
- Fix: Return a `job_id` after a short budget (default 25 s).

**LB-A-47 | F | P1 | CONFIRMED** — Outputs can flood a free context window
- Evidence: stdout 512 KB (about 130k tokens), stderr 256 KB, git diff 256 KB, HTTP 512 KB.
- Impact: One call can end a session or trigger a 429.
- Fix: Small defaults with paging.

**LB-A-48 | F | P1 | CONFIRMED** — Default profile cannot run the intended loop
- Evidence: core lacks `create_checkpoint`, `restore_checkpoint`, `get_workspace_info`.
- Impact: "Checkpoint first" is impossible.
- Fix: Redefine profiles around the loop.

**LB-A-49 | F | P2 | CONFIRMED** (client support SUSPECTED) — Re-arming a new chat takes several steps
- Evidence: bootstrap needs several calls; prompts and resources may not be exposed by chat UIs.
- Impact: Quota burned on orientation after each reset.
- Fix: One `start_session` tool; one-click starter prompt.

**LB-A-50 | F | P2 | CONFIRMED** — Retries repeat side effects
- Evidence: no idempotency key; a retried `run_command` or `insert_lines` runs again.
- Impact: Double installs and double inserts after 429s or timeouts.
- Fix: Recognise identical recent calls.

## G. Tool ergonomics

**LB-A-51 | G | P1 | CONFIRMED** — Weak and sometimes harmful next-step hints
- Evidence: hints exist for 6 codes; the permission-denied hint tells the model to suggest Turbo Mode (`errors.ts:39`).
- Impact: Loops stall, or the model coaches you to disable safety.
- Fix: A hint for every code; never suggest weakening approvals.

**LB-A-52 | G | P1 | CONFIRMED** — Failed checks can return no information
- Evidence: `checksRunner.ts:63` returns only parsed failures; unrecognised output yields `[]`.
- Impact: The model sees "failed" with nothing to fix.
- Fix: Always include a bounded output tail.

**LB-A-53 | G | P2 | CONFIRMED** — Overlapping tools, inconsistent names
- Evidence: seven edit tools; `processId` against `max_results`; read-required uses `OPERATION_NOT_SUPPORTED`.
- Impact: Wrong tool picks and retries.
- Fix: Small profiles, accept both spellings, specific codes.

**LB-A-54 | G | P2 | CONFIRMED** — No budget reporting
- Evidence: `read_files` says "budget exceeded" but not what remains or where to resume.
- Impact: Guesswork and extra calls.
- Fix: Return `used`, `remaining`, `next`.

**LB-A-55 | G | P2 | CONFIRMED** — Project context is a flat blob
- Evidence: no version, search, decision tags or status; all decisions are returned every time.
- Impact: Two chats overwrite each other; cost grows without limit.
- Fix: Context v2.

## H. UI and UX

**LB-A-56 | H | P1 | CONFIRMED** — No per-client setup path
- Evidence: the running screen shows a long row of copy buttons for every client.
- Impact: New users cannot tell which applies.
- Fix: Wizard: pick client, exact steps, verify.

**LB-A-57 | H | P1 | CONFIRMED** — No health view; self-test can pass wrongly
- Evidence: no tool count, tunnel state or last error; "Test Connection" checks HTTP status only, and calls `get_workspace_info`, which core does not expose (`connectionService.ts:990-1008`).
- Impact: Green result on a broken setup.
- Fix: Health panel; self-test that checks the result body.

**LB-A-58 | H | P2 | CONFIRMED** — Approval dialogs are walls of text
- Evidence: buttons vary ("Allow", "Allow Once", "DELETE FILE", "Cancel"); no risk level.
- Impact: Click-through approval.
- Fix: What, where, risk, then three consistent choices.

**LB-A-59 | H | P2 | CONFIRMED** — Audit log has no viewer
- Evidence: `extension.ts:285-296`.
- Impact: Unreadable for most people.
- Fix: Filterable view.

**LB-A-60 | H | P2 | CONFIRMED** — Permissions screen hides tools
- Evidence: `permissionsViewHtml.ts` renders only Workspace, Git, Execution and Context, omitting History, Files and LSP (6 tools).
- Impact: You cannot block `apply_and_verify` or `restore_file_version` there.
- Fix: Render every category.

**LB-A-61 | H | P2 | CONFIRMED** — Safety net is scattered
- Evidence: undo buttons, a history tree and invisible checkpoints.
- Impact: Users do not know how to recover.
- Fix: One "Safety net" section.

**LB-A-62 | H | P2 | CONFIRMED** — Token management is thin
- Evidence: named tokens are created through an input box, with no list in the panel; rotating the primary breaks every client.
- Impact: People share one token everywhere.
- Fix: Connections list with per-client revoke and "last used".

**LB-A-63 | H | P3 | SUSPECTED** — Accessibility gaps
- Evidence: custom `role="radio"` cards; inline handlers; no live region for new approvals. Keyboard behaviour was not tested.
- Impact: Harder keyboard and screen-reader use.
- Fix: Native radios, `aria-live="polite"`.

**LB-A-64 | H | P3 | CONFIRMED** — No in-product security explanation
- Evidence: the welcome step has no "can / cannot" summary.
- Impact: Users misjudge the risk of a public tunnel and Turbo Mode.
- Fix: Short explainer before first start.

## I. Docs and onboarding

**LB-A-65 | I | P1 | CONFIRMED** — README promises differ from behaviour
- Evidence: no auto-start (it does); static-domain fallback (off by default); approvals and redaction (see C and D); status "Connected" (shows "Public"); 60 tools (40 by default).
- Impact: False sense of safety.
- Fix: Correct the README after Phase 0.

**LB-A-66 | I | P2 | CONFIRMED** — Missing guides
- Evidence: no Grok or Kimi web steps, troubleshooting table or plain-language security page in the repo.
- Impact: Dependence on an external site.
- Fix: `docs/clients/`, `docs/TROUBLESHOOTING.md`, `docs/SECURITY.md`.

## J. Testability and maintainability

**LB-A-67 | J | P1 | CONFIRMED** — The risky code is untested
- Evidence: no unit test imports the MCP server, tool handlers, PermissionManager or ConnectionService. One test asserts the content preview behind LB-A-29.
- Impact: Safety regressions ship green.
- Fix: A `vscode` stub and an end-to-end HTTP safety suite.

**LB-A-68 | J | P2 | CONFIRMED** — CI gaps
- Evidence: `scripts/ci/run-all.mjs` runs no typecheck or lint; workflow triggers only on `main` and `sandbox`.
- Impact: Type errors can merge.
- Fix: Add both steps.

**LB-A-69 | J | P3 | CONFIRMED** — Very large files
- Evidence: `connectorPanel.ts` 2,436 lines, `tools.ts` 2,287.
- Impact: Weaker models (and reviewers) lose context while editing.
- Fix: Split when a task already touches them.
