# WorkspaceMCP Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| **HTTP 401 / Unauthorized** | Token was rotated, revoked, or missing from connector headers/URL | Re-copy the per-connection URL or complete OAuth sign-in again in the WorkspaceMCP sidebar. |
| **Address changed** | Ephemeral quick tunnel restarted and received a new public URL | Copy the new URL from WorkspaceMCP (`Copy new address`), or reserve a free static ngrok domain (`workspacemcp.ngrok.domain`). |
| **No tools shown / 0 tools** | Wrong endpoint path, expired tunnel, or Hub window closed | Verify WorkspaceMCP is running in VS Code, run **Test Connection**, and check `/mcp/lite`, `/mcp/core`, or `/mcp/full`. |
| **Approval timed out** | Prompt in VS Code was unanswered for > 45 seconds | Keep VS Code visible while the AI works, and click **Allow once** before retrying. |
| **Port busy (`EADDRINUSE`)** | Another process or stale Hub is using the configured port | Leave `workspacemcp.mcp.port` at `0` (random) or stop the conflicting process. |
| **Tunnel failure** | `cloudflared` binary missing or ngrok authtoken invalid | Check `workspacemcp.cloudflared.path`, run `WorkspaceMCP: Configure ngrok Authtoken`, or switch to Localhost mode. |
| **Project mismatch (`PROJECT_REQUIRED` / `PROJECT_MISMATCH`)** | Multiple VS Code windows are open and the call omitted `project` or used the wrong slug | Call `list_projects` and pass `project: "<slug>"`, or use the project-locked `/p/<slug>/mcp` URL. |
