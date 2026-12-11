# WorkspaceMCP — Action Plan

42 tasks in 5 phases. Findings are in [01-audit-report.md](01-audit-report.md). Each task file holds the full task and a self-contained Gemini work order.

## Run order

This order satisfies every dependency:

1. LB-P0-T01
2. LB-P0-T02
3. LB-P0-T03
4. LB-P0-T04
5. LB-P0-T05
6. LB-P0-T06
7. LB-P0-T07
8. LB-P0-T08
9. LB-P0-T09
10. LB-P0-T10
11. LB-P0-T11
12. LB-P0-T13
13. LB-P0-T12
14. LB-P0-T14
15. LB-P0-T15
16. LB-P0-T16
17. LB-P0-T17
18. LB-P0-T18
19. LB-P1-T01
20. LB-P1-T02
21. LB-P1-T04
22. LB-P1-T03
23. LB-P1-T05
24. LB-P1-T06
25. LB-P2-T01
26. LB-P2-T02
27. LB-P2-T03
28. LB-P2-T04
29. LB-P2-T05
30. LB-P2-T06
31. LB-P2-T07
32. LB-P2-T08
33. LB-P3-T01
34. LB-P3-T02
35. LB-P3-T03
36. LB-P3-T04
37. LB-P3-T05
38. LB-P3-T06
39. LB-P3-T07
40. LB-P4-T01
41. LB-P4-T02
42. LB-P4-T03

## Phases

### Phase 0: Stabilise and secure the foundation → [tasks/phase-0.md](tasks/phase-0.md)

**Goal:** No tool call can run code, read secrets, gain access or report success without that being true and, where risky, approved by you.

**Exit criteria:**

- [ ] Every P0 finding has a failing-before, passing-after automated test
- [ ] `npm run typecheck` and `npm test` pass on Windows
- [ ] A manual run in `ask` mode shows a prompt for every script execution, redirect and sensitive read
- [ ] Turning the public tunnel off really closes the public URL

| Task | Title | Effort | Needs | Findings |
|---|---|---|---|---|
| LB-P0-T01 | Safety regression test harness and CI gates | M | none | 67, 68 |
| LB-P0-T02 | Close approval-free execution and file reads in command policy | M | P0-T01 | 15, 16 |
| LB-P0-T03 | Require approval for check scripts and process input | M | P0-T02 | 17, 23 |
| LB-P0-T04 | Stop sensitive content leaking through edit errors and filename case | S | P0-T01 | 29, 30 |
| LB-P0-T05 | User-editable sensitive rules with hard deny and audit entries | M | P0-T04 | 31, 34, 35 |
| LB-P0-T06 | Redact modern secret formats and WorkspaceMCP's own tokens | S | P0-T01 | 32 |
| LB-P0-T07 | Make each approval apply to exactly one operation | M | P0-T01 | 18, 19, 25, 28 |
| LB-P0-T08 | Approval flood resistance and cooldown | M | P0-T07 | 24 |
| LB-P0-T09 | Never apply a change after the call timed out | M | P0-T07 | 20, 27 |
| LB-P0-T10 | Report check results truthfully | S | P0-T01 | 36, 52 |
| LB-P0-T11 | Protect security settings from workspaces and make auto-start opt-in | S | none | 10, 39 |
| LB-P0-T12 | Harden the OAuth flow used by Gemini Web and others | L | P0-T01, P0-T13 | 6, 7 |
| LB-P0-T13 | Keep Hub authentication in step and reduce what it exposes | M | P0-T01 | 5, 8, 13, 14 |
| LB-P0-T14 | Remove the token from the AI setup prompt | S | none | 9 |
| LB-P0-T15 | Replace the token-in-URL flow with per-connection tokens | L | P0-T12, P0-T13 | 11, 12 |
| LB-P0-T16 | Fix script injection in the sidebar approval card | S | none | 22 |
| LB-P0-T17 | Limit localhost requests to allowed ports | S | P0-T07 | 26 |
| LB-P0-T18 | Make the Hub follow current settings and repair its tunnel | M | P0-T13 | 40, 41 |

### Phase 1: Free-tier client fitness → [tasks/phase-1.md](tasks/phase-1.md)

**Goal:** Each chat client gets a small tool set, fast bounded responses and no lost work to timeouts.

**Exit criteria:**

- [ ] `tools/list` for the default profile is under 24,000 bytes
- [ ] No tool call runs longer than 30 s by default
- [ ] No default response exceeds 12,000 characters
- [ ] Claude.ai, Gemini Web, ChatGPT, Grok and Kimi each connected and recorded in `docs/clients/compat.md`

| Task | Title | Effort | Needs | Findings |
|---|---|---|---|---|
| LB-P1-T01 | Tool profiles that work, with endpoint variants per client | M | P0-T15 | 1, 4, 45, 48 |
| LB-P1-T02 | Compact tool schemas and send real instructions | M | P1-T01 | 2, 53 |
| LB-P1-T03 | Job pattern for commands, tests and checks | L | P0-T03, P0-T10, P1-T04 | 46 |
| LB-P1-T04 | Fix process lifecycle leaks | S | P0-T01 | 37, 38 |
| LB-P1-T05 | Small default outputs with paging and budget reporting | M | P0-T01 | 47, 54 |
| LB-P1-T06 | Make retries safe | S | P1-T03 | 50 |

### Phase 2: Agent-grade workflows → [tasks/phase-2.md](tasks/phase-2.md)

**Goal:** A fresh free-tier chat can pick up a project in one call and run checkpoint, small edit, check, fix, report without getting stuck.

**Exit criteria:**

- [ ] A new chat is oriented with one tool call
- [ ] Every error names a code and a next step
- [ ] A checkpoint restores the exact tree, including new files
- [ ] The five client prompt templates have each completed one real fix

| Task | Title | Effort | Needs | Findings |
|---|---|---|---|---|
| LB-P2-T01 | Structured errors with next-step hints | M | P0-T09 | 3, 51 |
| LB-P2-T02 | Make run_checks the loop's verification primitive | M | P0-T10, P1-T03, P1-T05 | 52 |
| LB-P2-T03 | Patch dry run and one-glance approval | M | P0-T07, P0-T09 | 21 |
| LB-P2-T04 | Checkpoints and undo that restore what they claim | L | P0-T07 | 42, 43 |
| LB-P2-T05 | Project context version 2 | L | P0-T01 | 44, 55 |
| LB-P2-T06 | One-call session bootstrap | S | P1-T05, P2-T05 | 49 |
| LB-P2-T07 | Copy-paste agent prompt templates per client | M | P2-T06 | 66 |
| LB-P2-T08 | Session attribution and a useful audit record | M | P0-T15 | 33 |

### Phase 3: UI and UX → [tasks/phase-3.md](tasks/phase-3.md)

**Goal:** A non-expert can connect a client, understand each request and recover from a mistake without reading docs.

**Exit criteria:**

- [ ] First connection takes one wizard run
- [ ] The sidebar shows server, tunnel, tool count and last error at a glance
- [ ] Every approval states what, where and risk
- [ ] Every feature is usable by keyboard

| Task | Title | Effort | Needs | Findings |
|---|---|---|---|---|
| LB-P3-T01 | First-run setup wizard | L | P1-T01, P2-T07 | 56 |
| LB-P3-T02 | Connection health panel and address changes | M | P0-T18, P1-T01 | 57 |
| LB-P3-T03 | Clear approval requests | M | P0-T07, P0-T08, P0-T16 | 58 |
| LB-P3-T04 | Connections list and token management | M | P0-T15 | 62 |
| LB-P3-T05 | Readable audit log viewer | M | P2-T08, P0-T16 | 59 |
| LB-P3-T06 | One "Safety net" section | M | P2-T04 | 61 |
| LB-P3-T07 | Security explainer, complete permissions screen, accessibility | M | P0-T16 | 60, 63, 64 |

### Phase 4: Advanced and polish → [tasks/phase-4.md](tasks/phase-4.md)

**Goal:** Switching between free chats and projects is routine, and the docs match the product.

**Exit criteria:**

- [ ] Work started in one client finishes in another without retyping context
- [ ] Two open projects are never confused
- [ ] README claims are covered by tests or removed

| Task | Title | Effort | Needs | Findings |
|---|---|---|---|---|
| LB-P4-T01 | Hand work from one chat to another | M | P2-T05, P2-T06 | 49 |
| LB-P4-T02 | Multi-project Hub consistency | M | P1-T01, P0-T13 | 1 |
| LB-P4-T03 | Make the docs match the product | M | P0-T18, P1-T01, P2-T07 | 65, 66 |

## Your must-cover checklist

| Item | Task |
|---|---|
| Deprecate token-in-URL safely, keep Claude/ChatGPT working | P0-T15 |
| Approval system: atomicity, rate/cooldown, flood resistance | P0-T07, P0-T08, P0-T09 |
| apply_patch pre-validation and dry-run summary | P2-T03 |
| http_request localhost port allowlist | P0-T17 |
| Sensitive rules: user-editable, hard-deny, audit entries | P0-T05 |
| Async job pattern for run_command / run_tests | P1-T03 |
| Tool profiles and endpoint variants per client | P1-T01 |
| Structured errors with next_step hints | P2-T01 |
| run_checks as verification primitive | P0-T10, P2-T02 |
| Project context v2 | P2-T05 |
| Agent system-prompt templates per client | P2-T07 |
| Session attribution header and audit by session | P2-T08, P3-T05 |
| Context/read budget reporting | P1-T05 |
| Tunnel URL churn: health, re-copy, static domain guidance | P0-T18, P3-T02 |
| First-run setup wizard | P3-T01 |
| Connection health panel | P3-T02 |
| Approval dialog redesign | P3-T03 |
| Audit log viewer | P3-T05 |
| Onboarding security explainer | P3-T07 |
| Undo/redo, history and checkpoints as one safety net | P2-T04, P3-T06 |

Not covered by a task: LB-A-69 (very large files). Split a file only when a task already rewrites that area; a standalone refactor would be a large diff that is hard to review.

---

## Source files behind SUSPECTED findings

The source was available, so almost everything is confirmed from it. What remains suspected needs a run, not more source:

| Finding | What is unproven | Where to look | How to settle it |
|---|---|---|---|
| LB-A-2, 45, 46, 49 | How each chat UI treats instructions, tool count, time limits, prompts | `src/mcp/server.ts` | Connect each client and fill `docs/clients/compat.md` (LB-P1-T01) |
| LB-A-11 | What each client and tunnel logs | `src/auth/authenticationManager.ts` | Inspect ngrok's request inspector and connector settings |
| LB-A-35 | Quoted git paths escape redaction | `src/git/gitContextProvider.ts` | Test with a non-ASCII `.env` folder name |
| LB-A-38 | Orphaned processes on Windows | `src/execution/processManager.ts`, `processTree.ts` | Start a server through `start_process`, stop it, check the port |
| LB-A-63 | Keyboard and screen reader behaviour | `src/ui/connectorPanel.ts` | Manual accessibility pass |

Not audited: `src/agent/` (built-in agent view), `src/history/ui/`, `src/ui/connectorPanel.ts` beyond approval rendering and actions, the ngrok and Cloudflare tunnel internals, build scripts and the uninstall cleanup. Review these before relying on them.

---

## How to run this plan with Gemini

**Before you start**

- Keep WorkspaceMCP on **localhost only** until Phase 0 is merged. If Gemini works through WorkspaceMCP on this very repository, it is using the vulnerable build to patch itself: stay in `ask` mode, keep Turbo off, never use "Approve All". Safer: attach the files to Gemini and apply changes yourself, or use Gemini CLI locally.
- Make a branch per task. Commit only after `npm run typecheck` and `npm test` pass.
- Build and install the extension after Phase 0 (`npm run compile`, then package) so the fixes are what you actually run.

**How much per Gemini conversation**

| Task size | Per conversation |
|---|---|
| L | one task only |
| M | one task; a second only if it touches the same files and the first is committed |
| S | two or three |

Start a fresh conversation rather than continuing a long one. Paste the work order, then attach the files under "LIKELY FILES". `tools.ts` and `connectorPanel.ts` are each over 2,000 lines: attach them only when listed.

**First week**

Do the six smallest high-value fixes first if you cannot do all of Phase 0 at once: LB-P0-T01, T02, T04, T07, T10, T14. P0-T02 temporarily makes test commands prompt every time until P0-T03 is merged, so do T03 right after.

**What to paste back to Claude after each phase**

1. `git diff main...HEAD` for the phase (or the branch name if Claude has the repo)
2. Real output of `npm run typecheck` and `npm test`
3. The phase's exit criteria, each marked pass, fail or not checked, with how you checked
4. Gemini's "could not verify" notes
5. Anything a chat client did that surprised you, with the client name

Ask: "Review this phase against its acceptance criteria. Try to bypass the safety changes."
