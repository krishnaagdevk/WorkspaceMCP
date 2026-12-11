# WorkspaceMCP

**WorkspaceMCP** is a VS Code extension that turns the folder you have open in the editor into a **remote MCP server** your AI tools can call safely. The model stays in Claude, ChatGPT, Gemini, or another MCP client; **your code, terminal, git state, and diagnostics stay on your machine**. WorkspaceMCP handles authentication, workspace boundaries, sensitive-file rules, and VS Code approval dialogs before anything destructive runs.

**Connection guides and client compatibility:** [docs/clients/compat.md](docs/clients/compat.md)

Install it from the VS Code Marketplace.

> **Local-first:** WorkspaceMCP is a **free VS Code extension**. There is **no WorkspaceMCP backend server**—the MCP server runs inside VS Code on your computer, your project files stay on disk, and tools execute in your workspace. Remote AI clients only talk to **your machine** (localhost, or an optional tunnel you configure). The **WorkspaceMCP MCP token** and **ngrok authtoken** are stored in **VS Code SecretStorage** on your system.

---

## What it is for

Use WorkspaceMCP when you want an AI agent to:

- Read and edit project files **in the repo you already opened in VS Code**
- Run **tests and shell commands** in that workspace (with limits and approval where needed)
- Inspect **git status/diff**, **editor context**, and **language diagnostics**
- Hit **local dev servers** (localhost HTTP) while you iterate
- Share **project context** across sessions or different agents (`get_project_context` / `update_project_context`)

WorkspaceMCP is **not** a cloud IDE. The MCP server listens on **localhost**; optional **ngrok** or **Cloudflare quick tunnel** exposes it over HTTPS so remote MCP clients (e.g. Claude in the browser) can reach your machine.

---

## How connection works

```
MCP client (Claude, ChatGPT, Gemini, …)
        │  HTTPS + WorkspaceMCP token
        ▼
Public tunnel (optional)     or     http://127.0.0.1:<port>/mcp
        │
        ▼
WorkspaceMCP MCP server in VS Code
        │  auth → workspace checks → permissions → tools
        ▼
Your workspace folder(s)
```

1. **Open a folder** in VS Code (a real project workspace).
2. Open the **WorkspaceMCP** activity bar sidebar.
3. Complete setup if prompted, then click **I understand, start** (workspace auto-start is opt-in per workspace via `workspacemcp.autoStart`).
4. Copy the MCP endpoint or client config:
   - **WorkspaceMCP: Copy MCP Endpoint (with token, for Claude)** — full URL including `access_token` (best for Claude and ChatGPT).
   - **WorkspaceMCP: Copy MCP Config (for Gemini CLI)** — `mcpServers` JSON snippet (`httpUrl` + `Authorization: Bearer`) for `~/.gemini/settings.json` (or `.gemini/settings.json`).
   - Or **Copy MCP Endpoint** + **Copy MCP Authentication Token** and combine manually.
5. In your MCP client:
   - **Claude / ChatGPT (URL-only)**: add a **remote HTTP** connector using **No sign-in / No OAuth** and paste the **full URL with token**.
   - **Gemini Web (`gemini.google.com`)**: enable a **Public** tunnel (`ngrok` or `Cloudflare`), go to **Connectors → + Custom → Connect to an MCP server**, paste the **MCP Endpoint** (`https://.../mcp`, without token), leave **Client ID / Client secret** empty (or enter any Client ID), click **Next**, and authorize with your WorkspaceMCP token on the OAuth consent page.
   - **Gemini CLI**: paste the copied JSON into `~/.gemini/settings.json`.
     Step-by-step guides for each client are in [docs/clients/compat.md](docs/clients/compat.md).

### Credentials

| Credential                             | Purpose                                                                                             | Storage                                                                                         |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **WorkspaceMCP MCP token** (`local_…`) | Authenticates every `/mcp` request. Required when `workspacemcp.mcp.requireAuth` is true (default). | VS Code **SecretStorage**                                                                       |
| **ngrok authtoken** (optional)         | Authenticates the ngrok agent when you enable a public HTTPS tunnel.                                | VS Code **SecretStorage** (command **WorkspaceMCP: Configure ngrok**) or settings/env—see below |

Send the MCP token via **URL query** `access_token=…`, **`Authorization: Bearer`**, or **`X-WorkspaceMCP-Token`**.

Treat the MCP token like a password—especially in URLs (history, logs, screenshots).

### Public HTTPS tunnels

**Public tunnels are on by default** (`workspacemcp.ngrok.enabled`), so Claude, ChatGPT, Gemini and other web chats can reach WorkspaceMCP. On start it tries **ngrok first** (needs an authtoken), then falls back to a **Cloudflare quick tunnel** (no account needed, needs `cloudflared`), and only uses localhost if both fail, telling you why. Set `workspacemcp.public.provider` to `cloudflare` to prefer Cloudflare, or turn the setting off for localhost-only use.

**ngrok (default provider)**

- Set your authtoken via **WorkspaceMCP: Configure ngrok** (recommended—it saves to SecretStorage), setting **`workspacemcp.ngrok.authtoken`**, or `NGROK_AUTHTOKEN` before starting VS Code.
- **Static URL every time:** reserve a domain in the [ngrok dashboard](https://dashboard.ngrok.com/domains), then set **`workspacemcp.ngrok.domain`** (or `NGROK_DOMAIN`) to e.g. `your-name.ngrok-free.app`. WorkspaceMCP reuses that host on each start. If binding fails (for example another ngrok session already holds the domain), it shows an error rather than silently switching URLs; set **`workspacemcp.ngrok.allowEphemeralFallback`** to `true` only if you prefer a random temporary URL instead (connectors then need to be re-pointed).
- **Windows, macOS, and Linux:** the published extension ships native ngrok binaries for common platforms (Windows x64/arm64, macOS Intel/Apple Silicon, Linux x64/arm64 glibc and musl). If ngrok still fails on your system, use **Cloudflare quick tunnel** below.

**Cloudflare quick tunnel**

- Set **`workspacemcp.public.provider`** to **`cloudflare`**.
- **`cloudflared` must be installed on your system** (the extension does not bundle the CLI for quick tunnels).

  **Windows**

```powershell
  winget install --id Cloudflare.cloudflared
```

**macOS**

```bash
  brew install cloudflared
```

- After installing, **restart VS Code** so WorkspaceMCP can find `cloudflared` on your PATH (or set **`workspacemcp.cloudflared.path`** to the full executable path).

---

<!-- MCP_TOOLS_START -->

## MCP tools (60)

All tools operate on the **authorized workspace** unless noted. File mutations and many commands require **explicit approval in VS Code**.

### Workspace (27)

| Tool                    | Mode        | Description                                                                     |
| ----------------------- | ----------- | ------------------------------------------------------------------------------- |
| `read_file`             | read-only   | Read workspace files (sensitive paths prompt when approval is required).        |
| `read_files`            | read-only   | Batch-read multiple workspace files in one round-trip within a token budget.    |
| `search_file`           | read-only   | Search the workspace (sensitive scoped search may prompt).                      |
| `write_file`            | destructive | Modify existing files (full overwrite).                                         |
| `edit_file`             | destructive | Replace exact text blocks in an existing file.                                  |
| `apply_patch`           | destructive | Apply a structured Begin/End Patch across one or more files (including moves).  |
| `undo_edit`             | destructive | Revert the most recent file or directory modification made by WorkspaceMCP.     |
| `redo_edit`             | destructive | Re-apply the most recently undone WorkspaceMCP edit.                            |
| `glob_files`            | read-only   | Discover workspace files matching a glob pattern.                               |
| `list_directory`        | read-only   | List files and subdirectories in a workspace folder.                            |
| `move_file`             | destructive | Move or rename a file (supports binary files).                                  |
| `copy_file`             | mutating    | Copy a file to a new path (supports binary files).                              |
| `create_file`           | mutating    | Create new files.                                                               |
| `delete_file`           | destructive | Delete files.                                                                   |
| `create_directory`      | mutating    | Create folders.                                                                 |
| `delete_directory`      | destructive | Delete folders and contents.                                                    |
| `lsp_document_symbols`  | read-only   | List functions, classes, and symbols in a file.                                 |
| `lsp_go_to_definition`  | read-only   | Find symbol definitions via VS Code language servers.                           |
| `lsp_find_references`   | read-only   | Find symbol references via VS Code language servers.                            |
| `lsp_hover`             | read-only   | Get symbol type signature and docs via VS Code language servers.                |
| `lsp_workspace_symbols` | read-only   | Search symbols across the workspace via VS Code language servers.               |
| `lsp_rename`            | destructive | Semantically rename a symbol across the workspace via VS Code language servers. |
| `format_file`           | mutating    | Format a workspace file using VS Code's configured formatter.                   |
| `get_repo_map`          | read-only   | Return a compact, budgeted symbol map across key workspace files.               |
| `get_workspace_info`    | read-only   | Workspace roots and layout.                                                     |
| `list_projects`         | read-only   | List open VS Code / Antigravity projects registered with the WorkspaceMCP Hub.  |
| `get_active_editor`     | read-only   | Active editor file and selection.                                               |

### Git (9)

| Tool                 | Mode        | Description                                                                   |
| -------------------- | ----------- | ----------------------------------------------------------------------------- |
| `git_status`         | read-only   | Read git status.                                                              |
| `git_branch`         | read-only   | List or describe branches.                                                    |
| `git_diff`           | read-only   | Read git diffs (sensitive paths may prompt).                                  |
| `git_log`            | read-only   | Read commit history.                                                          |
| `git_show`           | read-only   | Show a commit.                                                                |
| `git_staged_diff`    | read-only   | Diff staged changes (sensitive paths may prompt).                             |
| `git_blame`          | read-only   | Show line-by-line commit and author blame for a workspace file.               |
| `create_checkpoint`  | mutating    | Create a non-destructive git checkpoint before making changes.                |
| `restore_checkpoint` | destructive | Restore working tree and index to a saved git checkpoint (requires approval). |

### Context (3)

| Tool                     | Mode      | Description                                                                   |
| ------------------------ | --------- | ----------------------------------------------------------------------------- |
| `get_project_context`    | read-only | Read shared project context.                                                  |
| `update_project_context` | mutating  | Update shared project context.                                                |
| `add_project_decision`   | mutating  | Record an architectural or implementation decision in shared project context. |

### Execution (15)

| Tool                      | Mode        | Description                                                                    |
| ------------------------- | ----------- | ------------------------------------------------------------------------------ |
| `run_command`             | destructive | Run a shell command in the workspace.                                          |
| `start_process`           | mutating    | Start a long-running process.                                                  |
| `read_process_output`     | read-only   | Read output from a managed process.                                            |
| `wait_for_process_output` | read-only   | Wait until a managed process outputs a matching pattern or exits.              |
| `wait_for_local_server`   | read-only   | Poll a localhost URL until it responds or times out.                           |
| `send_process_input`      | destructive | Send stdin to a managed process.                                               |
| `stop_process`            | destructive | Stop a managed process.                                                        |
| `list_processes`          | read-only   | List managed processes.                                                        |
| `read_terminal`           | read-only   | Read integrated terminal output.                                               |
| `get_diagnostics`         | read-only   | Read VS Code problems/diagnostics.                                             |
| `run_tests`               | mutating    | Run project tests via detected test command.                                   |
| `list_local_servers`      | read-only   | Detect local dev servers.                                                      |
| `http_request`            | destructive | HTTP requests to localhost only.                                               |
| `get_environment`         | read-only   | Environment and tooling info.                                                  |
| `run_checks`              | read-only   | Run detected typecheck, lint, build, and test checks with structured failures. |

### History (2)

| Tool                   | Mode        | Description                                                                |
| ---------------------- | ----------- | -------------------------------------------------------------------------- |
| `get_file_history`     | read-only   | Read per-file AI edit history metadata (revisions, stats, timestamps).     |
| `restore_file_version` | destructive | Restore a file to a previous AI history revision (requires user approval). |

### Files (3)

| Tool               | Mode        | Description                                                                 |
| ------------------ | ----------- | --------------------------------------------------------------------------- |
| `insert_lines`     | destructive | Insert lines after a 0-based line number in an existing file.               |
| `replace_range`    | destructive | Replace an inclusive 1-based line range in an existing file.                |
| `apply_and_verify` | destructive | Apply surgical edits to a file and immediately run selected project checks. |

### LSP (1)

| Tool             | Mode        | Description                                                      |
| ---------------- | ----------- | ---------------------------------------------------------------- |
| `replace_symbol` | destructive | Replace a named symbol in a file using VS Code document symbols. |

<!-- MCP_TOOLS_END -->

---

## Security model (summary)

- Paths are resolved under workspace roots with traversal and symlink checks.
- Sensitive files (e.g. `.env`, keys) use read/search/write rules in `sensitivePathDetector`.
- **Destructive file ops** and **risky commands** use centralized VS Code modals (`PermissionManager`).
- Command output is **size-limited** and **redacted** for common secret patterns.
- **Audit log** records operation metadata locally (no file contents)—**WorkspaceMCP: View Audit Log**.

Details and client-specific connection troubleshooting: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

---

## VS Code commands

| Command                                                  | Purpose                                                 |
| -------------------------------------------------------- | ------------------------------------------------------- |
| WorkspaceMCP: Start / Stop / Restart                     | Control the MCP server (and optional tunnel).           |
| WorkspaceMCP: Open / Show Connector                      | Open the connector panel.                               |
| WorkspaceMCP: Copy MCP Endpoint                          | URL without token.                                      |
| WorkspaceMCP: Copy MCP Endpoint (with token, for Claude) | Full authenticated URL for MCP clients.                 |
| WorkspaceMCP: Copy MCP Config (for Gemini CLI)           | `mcpServers` JSON config for `~/.gemini/settings.json`. |
| WorkspaceMCP: Copy MCP Authentication Token              | Token only.                                             |
| WorkspaceMCP: Regenerate Authentication Token            | Invalidate old clients’ URLs.                           |
| WorkspaceMCP: Configure ngrok                            | Store ngrok authtoken in SecretStorage.                 |
| WorkspaceMCP: Open Settings                              | Extension settings.                                     |
| WorkspaceMCP: View / Clear Audit Log                     | Local operation history.                                |

Status bar shows **WorkspaceMCP: Local** (localhost) or **Connected** (public tunnel). Click for the status menu.

---

## Settings worth knowing

| Setting                                             | Default | Meaning                                                                               |
| --------------------------------------------------- | ------- | ------------------------------------------------------------------------------------- |
| `workspacemcp.mcp.requireAuth`                      | `true`  | Require MCP token on `/mcp`.                                                          |
| `workspacemcp.ngrok.enabled`                        | `true`  | Expose MCP via ngrok, falling back to Cloudflare (see `workspacemcp.public.provider`); localhost if both fail. |
| `workspacemcp.mcp.port`                             | `0`     | Local port (`0` = automatic).                                                         |
| `workspacemcp.maxReadFileSize` / `maxWriteFileSize` | 5 MiB   | File tool limits.                                                                     |
| `workspacemcp.execution.defaultCommandTimeoutMs`    | 120000  | Default `run_command` timeout.                                                        |

**ngrok authtoken:** **WorkspaceMCP: Configure ngrok** (SecretStorage), `workspacemcp.ngrok.authtoken`, or `NGROK_AUTHTOKEN` before launching VS Code.

**ngrok static domain:** `workspacemcp.ngrok.domain` or `NGROK_DOMAIN` — same public MCP URL on every start (see [Public HTTPS tunnels](#public-https-tunnels)).

**Cloudflare:** `workspacemcp.public.provider` = `cloudflare`; install `cloudflared` and restart VS Code (see above).

---

## Output and support

- **Output** panel → channel **WorkspaceMCP** for connection events (no file contents or tokens).
- Uninstalling runs cleanup of WorkspaceMCP secrets and related user settings where possible.
- See [docs/SECURITY.md](docs/SECURITY.md), [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md), and [docs/clients/compat.md](docs/clients/compat.md).

## Tool Profiles

- `/mcp/lite` (17 tools — default for Gemini, Grok, Kimi)
- `/mcp/core` (30 tools — default for Claude, ChatGPT, and generic clients)
- `/mcp/full` (all tools)

<!-- BEGIN GENERATED TOOLS -->
| Tool | Category | Profiles |
|---|---|---|
| `start_session` | Context | lite, core, full |
| `read_file` | Workspace | core, full |
| `read_files` | Workspace | lite, core, full |
| `search_file` | Workspace | lite, core, full |
| `write_file` | Workspace | core, full |
| `edit_file` | Workspace | lite, core, full |
| `apply_patch` | Workspace | lite, core, full |
| `undo_edit` | Workspace | core, full |
| `redo_edit` | Workspace | full |
| `glob_files` | Workspace | lite, core, full |
| `list_directory` | Workspace | core, full |
| `move_file` | Workspace | core, full |
| `copy_file` | Workspace | full |
| `create_file` | Workspace | lite, core, full |
| `delete_file` | Workspace | core, full |
| `create_directory` | Workspace | full |
| `delete_directory` | Workspace | full |
| `git_status` | Git | lite, core, full |
| `git_branch` | Git | full |
| `git_diff` | Git | lite, core, full |
| `git_log` | Git | full |
| `git_show` | Git | full |
| `git_staged_diff` | Git | full |
| `git_blame` | Git | full |
| `run_command` | Execution | lite, core, full |
| `start_process` | Execution | core, full |
| `read_process_output` | Execution | full |
| `wait_for_process_output` | Execution | lite, core, full |
| `wait_for_local_server` | Execution | full |
| `send_process_input` | Execution | full |
| `stop_process` | Execution | core, full |
| `list_processes` | Execution | full |
| `read_terminal` | Execution | full |
| `get_diagnostics` | Execution | core, full |
| `lsp_document_symbols` | Workspace | full |
| `lsp_go_to_definition` | Workspace | full |
| `lsp_find_references` | Workspace | full |
| `lsp_hover` | Workspace | full |
| `lsp_workspace_symbols` | Workspace | full |
| `lsp_rename` | Workspace | full |
| `format_file` | Workspace | full |
| `get_repo_map` | Workspace | lite, core, full |
| `run_tests` | Execution | core, full |
| `list_local_servers` | Execution | full |
| `http_request` | Execution | full |
| `get_environment` | Execution | full |
| `get_project_context` | Context | core, full |
| `update_project_context` | Context | lite, core, full |
| `add_project_decision` | Context | core, full |
| `get_workspace_info` | Workspace | core, full |
| `list_projects` | Workspace | core, full |
| `get_active_editor` | Workspace | full |
| `get_file_history` | History | full |
| `restore_file_version` | History | full |
| `insert_lines` | Files | full |
| `replace_range` | Files | full |
| `replace_symbol` | LSP | full |
| `run_checks` | Execution | lite, core, full |
| `apply_and_verify` | Files | lite, core, full |
| `create_checkpoint` | Git | lite, core, full |
| `list_checkpoints` | Git | core, full |
| `restore_checkpoint` | Git | lite, core, full |
<!-- END GENERATED TOOLS -->

For documentation and connector setup, see [docs/clients/compat.md](docs/clients/compat.md) and [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).
