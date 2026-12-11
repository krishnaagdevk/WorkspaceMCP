# Connecting Grok to WorkspaceMCP

1. Start WorkspaceMCP in VS Code with a public HTTPS tunnel.
2. Add the `/mcp/lite` endpoint in Grok's MCP/connector settings using a per-connection token (`scope: edit` or `full`).
3. Run **WorkspaceMCP: Copy agent instructions** -> **Grok** and paste into Grok custom instructions.
4. Start each chat with `start_session`.
