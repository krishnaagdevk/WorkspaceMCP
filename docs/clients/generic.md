# Connecting Generic MCP Clients to WorkspaceMCP

Last verified: 2026-12-10 (verified against `startMcpHttpServer` HTTP harness).

1. Start WorkspaceMCP in VS Code.
2. Point your MCP client at `http://127.0.0.1:<port>/mcp/core` (or `/mcp/lite` for smaller context windows, `/mcp/full` for all tools).
3. Send `Authorization: Bearer <token>` (or `X-WorkspaceMCP-Token: <token>`).
4. Optional: pass `X-WorkspaceMCP-Session: <id>` to group activity in the Audit Log Viewer.
