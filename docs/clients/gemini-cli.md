# Connecting Gemini CLI to WorkspaceMCP

Last verified: 2026-12-10 (local config format; live CLI handshake unverified in automated tests).

1. Start WorkspaceMCP in VS Code in **Localhost** mode.
2. Add the local `/mcp/lite` endpoint and Bearer token to `~/.gemini/settings.json`.
3. Ask Gemini CLI to call `start_session` first.
