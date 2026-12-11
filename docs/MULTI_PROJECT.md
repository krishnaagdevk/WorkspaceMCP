# Multi-Project Single-Connector Guide

WorkspaceMCP uses **one static connector URL** (`/mcp`) across all of your open VS Code / Antigravity windows.

## Setup (3 Steps)

1. Configure your static ngrok domain once (`workspacemcp.ngrok.domain`, e.g. `my-app.ngrok-free.app`).
2. Add **one** MCP connector in ChatGPT, Claude, Gemini CLI, or Kimi pointing to:
   `https://<your-domain>.ngrok-free.app/mcp`
3. Open as many project windows as you want and click **Start** (or let auto-start register them).

## How Project Selection Works

- Every tool accepts an optional `project` parameter (`slug`, `name`, or unique slug prefix).
- Call `list_projects` to see all open, exposed projects (`{ slug, name, folder, branch, dirty, exposed }`).
- If **1** exposed project is open, `project` can be omitted.
- If **2+** exposed projects are open, `project` is required so edits never land in the wrong window.
- Every tool response begins with `[project: <name>]` (controlled by `workspacemcp.projects.echoHeader`, default `true`).

## Parallel Work & Git Worktrees

- Run `WorkspaceMCP: Open Git Worktree as Project` (or click **+ Worktree** in the sidebar) to create a git worktree and open it in a separate window with its own slug and branch.
- Use **Hide from Hub / Expose to Hub** (`workspacemcp.toggleProjectExposure`) to keep a window private without closing it.

## Error Codes

| Code | Meaning & Recovery |
| --- | --- |
| `PROJECT_REQUIRED` | Multiple projects are open; pass `project="<slug>"` from `list_projects`. |
| `PROJECT_NOT_FOUND` | Project is closed, hidden, or slug is wrong; call `list_projects`. |
| `PROJECT_AMBIGUOUS` | Prefix/name matches multiple projects; pass the full `slug`. |
| `PROJECT_MISMATCH` | Locked `/p/<slug>/mcp` or window received a conflicting `project` argument. |
| `PROJECT_UNAVAILABLE` | No exposed windows are open, or the target window closed mid-request. |
