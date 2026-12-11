# WorkspaceMCP Security Model

## What an AI chat can do
- Read and search non-sensitive files inside your open VS Code workspace.
- Propose edits, file creations, or git checkpoints (prompting for approval in `ask` mode).
- Run commands or tests **only after you approve them** (or after you trust a specific check script's exact contents until it changes).

## What it cannot do without asking (or at all)
- **Hard-denied paths (`workspacemcp.sensitive.denyPatterns`)**: blocked in every autonomy mode, including `full`.
- **Sensitive files (`.env`, `.ENV`, private keys, `.mcp.json`, etc.)**: always prompt, even in `workspace-auto` or `full` autonomy.
- **Default autonomy is `unrestricted`**: no approval prompts at all (like a normal coding agent). Anyone holding a valid MCP token can then run commands and read/write files in the workspace, so keep tokens private and revoke unused ones. Set `workspacemcp.autonomy` to `full`, `workspace-auto` or `ask` to get prompts back; blocked tools, hard-denied paths and hard-blocked shell patterns apply in every mode.
- **Deletes & checkpoint/history restores**: always prompt.
- **Outside workspace**: path traversal and symlinks escaping the workspace are blocked.

## Approved commands are NOT sandboxed
> **Important:** Any command you approve in `run_command` or `start_process` runs on your computer with your user account's permissions and can reach anything you can.

## Tokens, OAuth, and Tunnels
- Prefer **OAuth (PKCE S256)** over putting a token in a URL.
- Use **per-connection tokens** with the smallest scope needed (`read`, `edit`, or `full`) instead of sharing the primary token.
- Security-sensitive settings (`autonomy`, `turboMode`, `mcp.requireAuth`, `ngrok.enabled`, `cloudflared.path`, `sensitive.*`) are `"scope": "machine"` so a cloned repository's `.vscode/settings.json` cannot weaken your security.
