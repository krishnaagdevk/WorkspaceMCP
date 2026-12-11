import * as vscode from "vscode";
import type { ConnectionService } from "../connectionService.js";
import { CLIENT_CONFIG_META, type McpClientConfigTarget } from "../mcp/clientConfigs.js";

interface StatusQuickPickItem extends vscode.QuickPickItem {
  action?: () => void | Promise<void> | Thenable<void>;
}

export async function showStatusMenu(connectionService: ConnectionService): Promise<void> {
  const state = connectionService.getPanelState();
  const isRunning = state.mcpRunning;
  const isPublic = state.connectionMode === "public";
  const providerLabel =
    state.publicProvider === "cloudflare"
      ? "Cloudflare"
      : state.publicProvider === "ngrok"
        ? "ngrok"
        : undefined;
  const endpoint = state.publicUrl;

  const items: StatusQuickPickItem[] = [];

  // Status indicator item
  if (isRunning) {
    items.push({
      label: `$(pass-filled) WorkspaceMCP: Running`,
      description: isPublic
        ? providerLabel
          ? `Public (${providerLabel})`
          : "Public"
        : "Localhost",
      detail: endpoint ? `Endpoint: ${endpoint}` : undefined,
      action: async () => {
        if (endpoint) {
          await connectionService.copyConnectorUrl();
        }
      },
    });
  } else if (state.error) {
    items.push({
      label: `$(error) WorkspaceMCP: Error`,
      description: "Failed to start",
      detail: state.error,
      action: () => connectionService.showConnectorPanel(),
    });
  } else {
    items.push({
      label: `$(circle-slash) WorkspaceMCP: Stopped`,
      detail: "WorkspaceMCP is not currently running",
      action: () => connectionService.start(),
    });
  }

  // Separator
  items.push({
    label: "",
    kind: vscode.QuickPickItemKind.Separator,
  });

  items.push({
    label: "$(plug) Connect an AI Client…",
    detail: "Guided setup for Claude, Gemini, ChatGPT, Grok, Kimi and more",
    action: () => vscode.commands.executeCommand("workspacemcp.setupWizard"),
  });

  // Action: Copy MCP Endpoint
  if (isRunning && endpoint) {
    items.push({
      label: "$(copy) Copy MCP Endpoint",
      detail: endpoint,
      action: () => connectionService.copyConnectorUrl(),
    });
    items.push({
      label: "$(key) Copy MCP Endpoint (with token, for Claude)",
      detail: "Copies URL with access_token query parameter for URL-only clients",
      action: () => connectionService.copyAuthenticatedConnectorUrl(),
    });
    for (const target of [
      "gemini",
      "claudeCode",
      "cursor",
      "vscode",
      "codex",
    ] as McpClientConfigTarget[]) {
      const meta = CLIENT_CONFIG_META[target];
      items.push({
        label: `$(json) Copy MCP Config (for ${meta.label})`,
        detail: `Copies config snippet for ${meta.targetFile}`,
        action: () => connectionService.copyClientConfig(target),
      });
    }
  }

  // Action: Open WorkspaceMCP panel
  items.push({
    label: "$(layout-sidebar-left) Open WorkspaceMCP",
    detail: "View connection status and configuration",
    action: () => connectionService.showConnectorPanel(),
  });

  items.push({
    label: "$(comment-discussion) Copy AI Handoff Prompt",
    detail: "Copy project objective, task, decisions & recent files to paste into another AI",
    action: () => connectionService.copyHandoffPrompt(),
  });

  items.push({
    label: "$(note) View / Edit Project Context",
    detail: "Inspect or update shared cross-agent project context",
    action: () => connectionService.openProjectContextPanel(),
  });

  // Action: Toggle Turbo Mode
  const turbo = connectionService.isTurboMode();
  items.push({
    label: turbo ? "$(zap) Turbo Mode: ON (Click to disable)" : "$(zap) Enable Turbo Mode",
    detail: turbo
      ? "All file, terminal, and HTTP operations run without VS Code prompts"
      : "Skip all VS Code approval dialogs for Gemini, Claude, and ChatGPT",
    action: () => connectionService.toggleTurboMode().then(() => undefined),
  });

  if (state.lastEditedFile) {
    items.push({
      label: "$(discard) Undo Last AI Edit",
      detail: `Revert ${state.lastEditedFile} (${state.undoableEditCount ?? 1} in history)`,
      action: () => connectionService.undoLastEdit(),
    });
  }

  if (state.lastRedoableFile) {
    items.push({
      label: "$(redo) Redo Last Undone AI Edit",
      detail: `Re-apply ${state.lastRedoableFile} (${state.redoableEditCount ?? 1} available)`,
      action: () => connectionService.redoLastEdit(),
    });
  }

  items.push({
    label: "$(shield) Manage Client Tokens…",
    detail: "See last used, change access level, set expiry, copy or revoke tokens",
    action: () => vscode.commands.executeCommand("workspacemcp.manageTokens"),
  });

  // Action: Open Settings
  items.push({
    label: "$(gear) Open Settings",
    detail: "Open WorkspaceMCP configuration in VS Code Settings",
    action: () =>
      vscode.commands.executeCommand(
        "workbench.action.openSettings",
        "@ext:krishnaagarwal.workspacemcp",
      ),
  });

  // Action: Restart / Stop / Start
  if (isRunning) {
    items.push({
      label: "$(debug-restart) Restart WorkspaceMCP",
      action: () => connectionService.restart(),
    });
    items.push({
      label: "$(primitive-square) Stop WorkspaceMCP",
      action: () => connectionService.stop(),
    });
  } else {
    items.push({
      label: "$(play) Start WorkspaceMCP",
      action: () => connectionService.start(),
    });
  }

  const selected = await vscode.window.showQuickPick(items, {
    placeHolder: isRunning
      ? `WorkspaceMCP is running (${isPublic ? "Public" : "Localhost"})`
      : "WorkspaceMCP is stopped",
    matchOnDetail: true,
  });

  if (selected?.action) {
    await selected.action();
  }
}
