# WorkspaceMCP – audit results and backlog

Audit date: 2026-12-11. Baseline: `tsc` clean, 234 tests passing, lint had 3 errors + 4 warnings.

## Fixed in this pass (all verified: tsc, eslint, 236 tests, esbuild compile)

| # | Area | Problem | Fix |
|---|------|---------|-----|
| 1 | `auth/oauthServer.ts` | (Reverted by owner decision) OAuth access tokens said `expires_in: 86400` but never expired. | Now consistent: tokens are intentionally non-expiring for this local tool, `expires_in` is omitted, refresh TTL is 10 years. Revoke from the sidebar. |
| 2 | `auth/oauthServer.ts` | Token endpoint skipped `client_id` / `redirect_uri` checks when the client simply omitted them; `client_secret` was never verified; refresh tokens were not bound to a client. | `client_id` and `redirect_uri` are now required to match; a presented `client_secret` is verified (timing-safe); refresh checks `client_id` when sent. A client that sends no secret still relies on PKCE (kept for compatibility). |
| 3 | `execution/commandPolicy.ts` | `git branch -D main`, `git branch -m`, `git branch newname` were classified **safe** (no approval). `git diff --out=file` (abbreviated `--output`) could write files. | `git branch` is safe only for list-only flags; `--ou*` abbreviations are rejected. |
| 4 | `execution/jobManager.ts` | `jobsById` never evicted finished jobs: unbounded memory growth in long sessions. | Finished jobs dropped 10 min after completion. |
| 5 | `execution/httpClient.ts` | `http_request` to a streaming endpoint (SSE, HMR, long-poll) never returned: Node's `timeout` is idle-only and the body was read without bound. | Total deadline timer + abort once body exceeds 2x the response limit. |
| 6 | 6 files (`filesystem.ts`, `workspaceCwd.ts`, `lspTools.ts`, `executionTools.ts`, `securityEngine.ts`, `fileHistoryController.ts`) | Containment check `!rel.startsWith("..")` rejected legitimate files named `..foo`. | Exact check: `rel !== ".." && !rel.startsWith(".." + path.sep)`. |
| 7 | lint | 3 errors, 4 warnings, dead `createProgressReporter`. | Cleaned. |
| 8 | dependencies | `npm audit` showed 9 vulns (1 critical `cross-spawn`, high `body-parser`, MCP SDK). | `npm audit fix` (non-breaking). |

New tests: git-branch / `--out` policy cases, refresh with wrong `client_id`, `..notes.txt` read, endless SSE stream.

## Remaining backlog (not done; hand to Gemini or me)

### Needs a decision from the owner
1. **No `LICENSE` file**, and `package.json` has `"license": "LICENSE"` (invalid SPDX). `vsce package` warns. Pick MIT/Apache/proprietary, add the file, set `license` to the SPDX id or `SEE LICENSE IN LICENSE`.
2. **`zod` high-severity advisory** (memory exhaustion on oversized collections). Fix needs zod 4 (`npm audit fix --force`), which is breaking for all tool schemas. Do on its own branch, run `npm test` + `npm run test:ci`.
3. **`mcp.allowPrimaryTokenInUrl` defaults to `true`**: the master token in a URL leaks into proxy logs, browser history, referrers. Prefer default `false` and per-client URL tokens (already supported).

### Hygiene
4. `package.json`: `homepage` is empty, `workspacemcp` keyword is duplicated, README has an empty link `[](<>)` under "Product site".
5. Repo root contains `local-bridge-landing-page.zip`, and `.vscodeignore` references a differently named zip. Remove/ignore it. Add `evals/**` to `.vscodeignore`.
6. 154 files show as modified mostly from LF/CRLF churn. Add `.gitattributes` (`* text=auto eol=lf`) and commit once so diffs become readable.
7. `pnpm-lock.yaml` deleted but README/CI may still mention pnpm; keep one package manager.

### Code quality
8. Six copies of the "is path inside root" helper (see fix 6). Extract one `isInside(root, target)` in `workspace/security.ts` and reuse.
9. Giant files: `mcp/tools.ts` (2963 lines), `ui/connectorPanel.ts` (2735), `security/permissionManager.ts` (1438), `connectionService.ts` (1405), `mcp/executionTools.ts` (1185). Split by tool family / panel section; no behaviour change.
10. `execution/commandPolicy.ts`: `node --check` and `npx tsc --noEmit` are "safe" with arbitrary trailing args (`node --check --require ./x.js f.js` preloads code). Restrict trailing flags or require approval when `-r/--require/--import/--loader/-e` appears. `.localhost` hostnames in `httpClient.ts` rely on OS resolver; resolve and verify loopback before connecting.
11. `redactSecrets` works per chunk; a secret split across two output chunks can slip through. Redact on the accumulated buffer tail, or keep a small overlap window.

### Feature ideas (value order)
12. **Failed-auth audit entries** (count + source) shown in the sidebar. Do not add a global lockout: over a tunnel every request comes from the proxy, so a lockout would let an attacker lock out the owner.
13. **Token expiry UI**: show grant expiry in the token list (field already exists) and a "renew" button.
14. **`run_command` live progress**: the job system already exposes `output_tail`; stream it via MCP `notifications/progress` (the removed `createProgressReporter` was the stub for this).
15. **Per-tool rate limits / quotas** per token (budget module already exists in `core/budget.ts`).
16. **Export audit log** (CSV/JSON) from the audit view.
17. **Telemetry-free crash report bundle** (logs redacted via `redactSecrets`) from the status menu, for easier bug reports.
