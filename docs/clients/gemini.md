# Connecting Gemini Web / Gems to WorkspaceMCP

1. Start WorkspaceMCP in VS Code with a public HTTPS tunnel.
2. In Gemini, connect your MCP integration using the `/mcp/lite` endpoint (15 tools, compact schemas) and OAuth (PKCE S256).
3. Run **WorkspaceMCP: Copy agent instructions** -> **Gemini Gem** and paste into your Gem instructions.
4. Call `start_session` at the start of every chat.
