# Connecting ChatGPT to WorkspaceMCP

1. Start WorkspaceMCP in VS Code with a public HTTPS tunnel.
2. In ChatGPT Developer/MCP connector settings, add the WorkspaceMCP `/mcp/core` URL via OAuth or a per-connection token.
3. Run **WorkspaceMCP: Copy agent instructions** -> **ChatGPT** and paste into ChatGPT custom instructions.
4. Keep VS Code visible while ChatGPT works so approval prompts do not time out after 45 seconds.
