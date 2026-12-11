import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { loadExtensionDevEnv } from "./config/envFile.js";
import { StatusBarController } from "./ui/statusBar.js";
import { UsageStatus } from "./ui/usageStatus.js";
import { ActivityFeed } from "./ui/activityFeed.js";
import { runSetupWizard } from "./ui/wizard/setupWizard.js";
import { runTokenManager } from "./ui/tokenManager.js";
import { ConnectorPanel } from "./ui/connectorPanel.js";
import type { ConnectionService } from "./connectionService.js";
import type { AppServices } from "./core/appServices.js";
import type { FileHistoryController } from "./history/ui/fileHistoryController.js";

let connectionService: ConnectionService | undefined;
let appServices: AppServices | undefined;
let fileHistoryController: FileHistoryController | undefined;
let usageStatus: UsageStatus | undefined;
let bootPromise: Promise<void> | undefined;
let workspaceListenersRegistered = false;
let didAutoStartOnBoot = false;

const statusBar = new StatusBarController();
const panel = new ConnectorPanel();
const activityFeed = new ActivityFeed();

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  loadExtensionDevEnv(context.extensionPath, (msg) => {
    console.log(`[WorkspaceMCP] ${msg}`);
  });

  statusBar.setCommand("workspacemcp.statusMenu");
  statusBar.setStatus("stopped");

  panel.setLifecycleHandlers({
    ensureBoot: () => ensureBoot(context),
    onSidebarOpen: () => bootstrapAfterSidebarOpen(context),
  });

  context.subscriptions.push(
    statusBar,
    panel,
    vscode.window.registerWebviewViewProvider("workspacemcp.sidebar", panel),
    activityFeed,
  );
  activityFeed.attachView(
    vscode.window.createTreeView("workspacemcp.activityFeed", {
      treeDataProvider: activityFeed,
    }),
  );

  registerCommands(context);

  const workspaceAutoStart = context.workspaceState.get<boolean>(
    "workspacemcp.autoStartThisWorkspace",
    false,
  );
  if (workspaceAutoStart && vscode.workspace.workspaceFolders?.length) {
    void ensureBoot(context)
      .then(() => bootstrapAfterSidebarOpen(context))
      .catch(() => undefined);
  }
}

function registerCommands(context: vscode.ExtensionContext): void {
  const withBoot =
    <T extends unknown[]>(fn: () => void | Promise<void>) =>
    async (..._args: T) => {
      await ensureBoot(context);
      await fn();
    };

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "workspacemcp.open",
      withBoot(() => connectionService?.showConnectorPanel()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.openInEditor",
      withBoot(() => connectionService?.showConnectorPanel()),
    ),
    vscode.commands.registerCommand("workspacemcp.focusSidebar", () =>
      vscode.commands.executeCommand("workbench.view.extension.workspacemcp"),
    ),
    vscode.commands.registerCommand("workspacemcp.openSettings", () =>
      vscode.commands.executeCommand(
        "workbench.action.openSettings",
        "@ext:krishnaagarwal.workspacemcp",
      ),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.openPermissions",
      withBoot(async () => {
        await vscode.commands.executeCommand("workbench.view.extension.workspacemcp");
        panel.openPermissionsScreen();
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.toggleTurboMode",
      withBoot(() => connectionService?.toggleTurboMode().then(() => undefined)),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.undoLastEdit",
      withBoot(() => connectionService?.undoLastEdit()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.redoLastEdit",
      withBoot(() => connectionService?.redoLastEdit()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.clearSessionApprovals",
      withBoot(() => {
        const count = appServices?.sessionApprovals.count ?? 0;
        appServices?.sessionApprovals.clear();
        vscode.window.showInformationMessage(
          count > 0
            ? `Cleared ${count} session approval grant(s).`
            : "No active session approval grants to clear.",
        );
      }),
    ),
    vscode.commands.registerCommand("workspacemcp.approveAllPending", async () => {
      const { PermissionManager } = await import("./security/permissionManager.js");
      const { approved, remainingHighRisk } = PermissionManager.approveAllSafePending();
      vscode.window.showInformationMessage(
        approved > 0 || remainingHighRisk > 0
          ? `Approved ${approved} edits. ${remainingHighRisk} high-risk requests still need your decision.`
          : "No pending approvals waiting.",
      );
    }),
    vscode.commands.registerCommand(
      "workspacemcp.statusMenu",
      withBoot(async () => {
        if (connectionService) {
          const { showStatusMenu } = await import("./ui/statusMenu.js");
          await showStatusMenu(connectionService);
        }
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.start",
      withBoot(() => connectionService?.start()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.stop",
      withBoot(() => connectionService?.stop()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.restart",
      withBoot(() => connectionService?.restart()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyConnectorUrl",
      withBoot(() => connectionService?.copyConnectorUrl()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyAuthenticatedConnectorUrl",
      withBoot(() => connectionService?.copyAuthenticatedConnectorUrl()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyGeminiConfig",
      withBoot(() => connectionService?.copyClientConfig("gemini")),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyGeminiLowTokenConfig",
      withBoot(() => connectionService?.copyGeminiLowTokenConfig()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.createGeminiMd",
      withBoot(() => connectionService?.createGeminiMd()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyClaudeCodeConfig",
      withBoot(() => connectionService?.copyClientConfig("claudeCode")),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyCursorConfig",
      withBoot(() => connectionService?.copyClientConfig("cursor")),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyVsCodeConfig",
      withBoot(() => connectionService?.copyClientConfig("vscode")),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyCodexConfig",
      withBoot(() => connectionService?.copyClientConfig("codex")),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyKimiConfig",
      withBoot(() => connectionService?.copyClientConfig("kimi")),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.exportKimiPlugin",
      withBoot(() => connectionService?.exportKimiPlugin()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.showConnector",
      withBoot(() => connectionService?.showConnectorPanel()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.manageTokens",
      withBoot(async () => {
        if (appServices && connectionService) {
          await runTokenManager(appServices.auth, connectionService);
        }
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.setupWizard",
      withBoot(async () => {
        if (connectionService) {
          await runSetupWizard(connectionService);
        }
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyHandoffPrompt",
      withBoot(() => connectionService?.copyHandoffPrompt()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.openProjectContext",
      withBoot(() => connectionService?.openProjectContextPanel()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.testConnection",
      withBoot(() => connectionService?.testConnection()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.createNamedToken",
      withBoot(async () => {
        const label = await vscode.window.showInputBox({
          prompt:
            "Enter a client name for this dedicated token (e.g. Claude, Gemini, Cursor, Codex)",
          placeHolder: "Claude",
        });
        if (!label?.trim()) {
          return;
        }
        const created = await appServices!.auth.createNamedToken(label.trim());
        await connectionService?.syncAuthToHub();
        await vscode.env.clipboard.writeText(created.token);
        vscode.window.showInformationMessage(
          `Created token for "${created.name}" and copied it to clipboard. Existing clients are unaffected.`,
        );
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.revokeNamedToken",
      withBoot(async () => {
        const tokens = await appServices!.auth.listNamedTokens();
        if (tokens.length === 0) {
          vscode.window.showInformationMessage("No named client tokens exist.");
          return;
        }
        const pick = await vscode.window.showQuickPick(
          tokens.map((t) => ({
            label: t.name,
            description: t.preview,
            detail: t.lastUsedAt ? `Last used: ${t.lastUsedAt}` : `Created: ${t.createdAt}`,
            id: t.id,
          })),
          { placeHolder: "Select a named client token to revoke" },
        );
        if (!pick) {
          return;
        }
        await appServices!.auth.revokeNamedToken(pick.id);
        await connectionService?.syncAuthToHub();
        vscode.window.showInformationMessage(`Revoked token for "${pick.label}".`);
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.openLocalConnector",
      withBoot(() => connectionService?.openLocalConnector()),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.copyAuthToken",
      withBoot(async () => {
        const token = await appServices!.auth.getToken();
        if (!token) {
          vscode.window.showWarningMessage("WorkspaceMCP authentication token is not available.");
          return;
        }
        await vscode.env.clipboard.writeText(token);
        vscode.window.showInformationMessage(
          "WorkspaceMCP MCP authentication token copied to clipboard.",
        );
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.regenerateAuthToken",
      withBoot(async () => {
        const confirm = await vscode.window.showWarningMessage(
          "Regenerating invalidates the current token. All MCP clients must be updated. Continue?",
          { modal: true },
          "Regenerate",
        );
        if (confirm !== "Regenerate") {
          return;
        }
        await appServices!.auth.rotateToken();
        await appServices!.audit.record({
          operation: "auth.rotate_token",
          result: "ALLOWED",
          decision: "user-allow",
          detail: "Primary token rotated",
        });
        await connectionService?.syncAuthToHub();
        vscode.window.showInformationMessage(
          "Authentication token regenerated. Use WorkspaceMCP: Copy MCP Authentication Token to configure clients.",
        );
        await connectionService?.restart();
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.configureNgrok",
      withBoot(async () => {
        const { storeNgrokAuthtoken } = await import("./ngrok/secrets.js");
        const token = await vscode.window.showInputBox({
          title: "WorkspaceMCP ngrok authtoken",
          password: true,
          prompt:
            "Enter your ngrok authtoken (stored in VS Code SecretStorage, separate from WorkspaceMCP MCP auth).",
          ignoreFocusOut: true,
        });
        if (token?.trim()) {
          await storeNgrokAuthtoken(context, token);
          vscode.window.showInformationMessage(
            "ngrok authtoken saved securely. Restart WorkspaceMCP to apply.",
          );
        }
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.viewAuditLog",
      withBoot(async () => {
        const { openAuditLogPanel } = await import("./ui/auditView.js");
        await openAuditLogPanel(appServices!.audit);
      }),
    ),
    vscode.commands.registerCommand("workspacemcp.sendProblemsToChat", async () => {
      const { sendProblemsToChat } = await import("./ui/shareToChat.js");
      await sendProblemsToChat();
    }),
    vscode.commands.registerCommand("workspacemcp.sendTerminalToChat", async () => {
      const { sendTerminalToChat } = await import("./ui/shareToChat.js");
      await sendTerminalToChat();
    }),
    vscode.commands.registerCommand("workspacemcp.copyAgentInstructions", async () => {
      const { listAgentTemplates } = await import("./context/agentTemplates.js");
      const templates = listAgentTemplates();
      const picked = await vscode.window.showQuickPick(
        templates.map((t) => ({
          label: t.label,
          description: `Paste into ${t.pasteWhere}`,
          template: t,
        })),
        { placeHolder: "Copy instructions for…" },
      );
      if (!picked) {
        return;
      }
      await vscode.env.clipboard.writeText(picked.template.instructions);
      vscode.window.showInformationMessage(`Copied. Paste into ${picked.template.pasteWhere}.`);
    }),
    vscode.commands.registerCommand(
      "workspacemcp.exportProjectMemory",
      withBoot(async () => {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root) {
          vscode.window.showWarningMessage("Open a workspace folder first.");
          return;
        }
        const md = await appServices!.context.exportMarkdown();
        const dir = path.join(root, ".workspacemcp");
        const target = path.join(dir, "context.md");
        await fsPromises.mkdir(dir, { recursive: true });
        await fsPromises.writeFile(target, md, "utf8");
        vscode.window.showInformationMessage("Exported project memory to .workspacemcp/context.md");
      }),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.clearAuditLog",
      withBoot(async () => {
        const confirm = await vscode.window.showWarningMessage(
          "Clear WorkspaceMCP audit log?",
          "Clear",
        );
        if (confirm === "Clear") {
          await appServices!.audit.clear();
          await appServices!.audit.record({
            operation: "audit.clear",
            result: "ALLOWED",
            decision: "user-allow",
            detail: "Audit log cleared by user",
          });
        }
      }),
    ),
    vscode.commands.registerCommand("workspacemcp.history.showForFile", (uri?: vscode.Uri) =>
      withBoot(() => fileHistoryController?.showForFile(uri))(),
    ),
    vscode.commands.registerCommand("workspacemcp.activity.pause", () => activityFeed.pause()),
    vscode.commands.registerCommand("workspacemcp.activity.resume", () => activityFeed.resume()),
    vscode.commands.registerCommand("workspacemcp.activity.clear", () => activityFeed.clear()),
    vscode.commands.registerCommand("workspacemcp.showUsage", () =>
      withBoot(() => usageStatus?.show())(),
    ),
    vscode.commands.registerCommand("workspacemcp.reviewChanges", () =>
      withBoot(() => fileHistoryController?.reviewChanges())(),
    ),
    vscode.commands.registerCommand("workspacemcp.history.toggleScope", () =>
      withBoot(() => fileHistoryController?.toggleScope())(),
    ),
    vscode.commands.registerCommand("workspacemcp.history.diffWithPrevious", (node) =>
      withBoot(() => fileHistoryController?.diffWithPrevious(node))(),
    ),
    vscode.commands.registerCommand("workspacemcp.history.diffWithWorkingCopy", (node) =>
      withBoot(() => fileHistoryController?.diffWithWorkingCopy(node))(),
    ),
    vscode.commands.registerCommand("workspacemcp.history.restoreVersion", (node) =>
      withBoot(() => fileHistoryController?.restoreVersion(node))(),
    ),
    vscode.commands.registerCommand("workspacemcp.history.revertHunk", (node) =>
      withBoot(() => fileHistoryController?.revertHunk(node))(),
    ),
    vscode.commands.registerCommand("workspacemcp.history.redoRevision", (node) =>
      withBoot(() => fileHistoryController?.redoRevision(node))(),
    ),
    vscode.commands.registerCommand("workspacemcp.toggleProjectExposure", () =>
      withBoot(() => connectionService?.toggleProjectExposure())(),
    ),
    vscode.commands.registerCommand("workspacemcp.openWorktree", () =>
      withBoot(() => connectionService?.openWorktreeAsProject())(),
    ),
    vscode.commands.registerCommand("workspacemcp.copySetupPrompt", () =>
      withBoot(() => connectionService?.copySetupPrompt())(),
    ),
    vscode.commands.registerCommand(
      "workspacemcp.history.revertLatestHunk",
      (relPath: string, hunkIndex: number) =>
        withBoot(() => fileHistoryController?.revertLatestHunkByPath(relPath, hunkIndex))(),
    ),
    vscode.commands.registerCommand("workspacemcp.history.copyPatch", (node) =>
      withBoot(() => fileHistoryController?.copyPatch(node))(),
    ),
    vscode.commands.registerCommand("workspacemcp.setAgentApiKey", async () => {
      const { AGENT_SECRET_KEYS } = await import("./agent/createProvider.js");
      const picked = await vscode.window.showQuickPick(
        [
          { label: "Gemini", id: "gemini" as const },
          { label: "Claude (Anthropic)", id: "claude" as const },
          { label: "Kimi (Moonshot)", id: "kimi" as const },
          { label: "OpenAI-compatible", id: "openai-compatible" as const },
        ],
        { title: "Select provider for API key" },
      );
      if (!picked) {
        return;
      }
      const key = await vscode.window.showInputBox({
        title: `Set ${picked.label} API Key`,
        password: true,
        ignoreFocusOut: true,
      });
      if (key?.trim()) {
        await context.secrets.store(AGENT_SECRET_KEYS[picked.id], key.trim());
        vscode.window.showInformationMessage(
          `Saved ${picked.label} API key securely in SecretStorage.`,
        );
      }
    }),
  );
}

async function ensureBoot(context: vscode.ExtensionContext): Promise<void> {
  if (bootPromise) {
    return bootPromise;
  }

  bootPromise = (async () => {
    const [
      { registerDiffContentProvider },
      { AppServices },
      { ConnectionService },
      { FileHistoryController },
      { AgentChatWebviewProvider },
      { Logger },
    ] = await Promise.all([
      import("./security/permissionManager.js"),
      import("./core/appServices.js"),
      import("./connectionService.js"),
      import("./history/ui/fileHistoryController.js"),
      import("./agent/ui/chatWebviewProvider.js"),
      import("./logger.js"),
    ]);

    registerDiffContentProvider(context);

    appServices = AppServices.create(context);
    if (vscode.workspace.workspaceFolders?.length) {
      await appServices.bindWorkspace(vscode.workspace.workspaceFolders);
    }
    activityFeed.bind(appServices.activity);
    usageStatus?.dispose();
    usageStatus = new UsageStatus(appServices.usage);
    context.subscriptions.push(usageStatus);
    fileHistoryController = new FileHistoryController(context, appServices);
    context.subscriptions.push(fileHistoryController);
    const agentChatProvider = new AgentChatWebviewProvider(
      context,
      appServices,
      new Logger("WorkspaceMCP Agent"),
    );
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider("workspacemcp.agentChat", agentChatProvider),
    );
    connectionService = new ConnectionService(context, appServices, statusBar, panel);
    panel.bindContext(context, connectionService);

    if (!workspaceListenersRegistered) {
      workspaceListenersRegistered = true;
      context.subscriptions.push(
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
          scheduleWorkspaceRestart();
        }),
        vscode.workspace.onDidChangeConfiguration((e) => {
          if (e.affectsConfiguration("workspacemcp")) {
            appServices?.refreshConfig();
          }
          if (e.affectsConfiguration("workspacemcp.ngrok.authtoken")) {
            void (async () => {
              const config = vscode.workspace.getConfiguration("workspacemcp");
              const fromSetting = config.get<string>("ngrok.authtoken", "").trim();
              if (!fromSetting) {
                return;
              }
              const { storeNgrokAuthtoken } = await import("./ngrok/secrets.js");
              await storeNgrokAuthtoken(context, fromSetting);
            })();
          }
        }),
      );
    }
  })().catch((err) => {
    bootPromise = undefined;
    throw err;
  });

  return bootPromise;
}

async function bootstrapAfterSidebarOpen(context: vscode.ExtensionContext): Promise<void> {
  if (!connectionService) {
    return;
  }

  panel.syncSidebarViewStep(context);

  const hasFolders = Boolean(vscode.workspace.workspaceFolders?.length);
  const config = vscode.workspace.getConfiguration("workspacemcp");
  const workspaceAutoStart = context.workspaceState.get<boolean>(
    "workspacemcp.autoStartThisWorkspace",
    false,
  );

  if (!didAutoStartOnBoot && hasFolders && workspaceAutoStart) {
    didAutoStartOnBoot = true;
    await connectionService.start();
    if (config.get<string>("connectionMode", "public") === "public") {
      void vscode.window
        .showInformationMessage(
          "WorkspaceMCP auto-started with a public tunnel for this folder.",
          "Stop",
        )
        .then((choice) => {
          if (choice === "Stop") {
            void connectionService?.stop();
          }
        });
    }
    return;
  }

  statusBar.setStatus("stopped");
  panel.update();
}

export async function deactivate(): Promise<void> {
  await connectionService?.dispose();
  fileHistoryController?.dispose();
  fileHistoryController = undefined;
  connectionService = undefined;
  appServices = undefined;
  bootPromise = undefined;
}

let workspaceRestartTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleWorkspaceRestart(): void {
  if (workspaceRestartTimer) {
    clearTimeout(workspaceRestartTimer);
  }
  workspaceRestartTimer = setTimeout(() => {
    workspaceRestartTimer = undefined;
    void handleWorkspaceChange();
  }, 1_000);
}

async function handleWorkspaceChange(): Promise<void> {
  if (!connectionService) {
    return;
  }
  const wasRunning = connectionService.isRunning;
  await connectionService.stop();
  if (wasRunning && vscode.workspace.workspaceFolders?.length) {
    await connectionService.start();
    return;
  }
  statusBar.setStatus("stopped");
  panel.update();
}
