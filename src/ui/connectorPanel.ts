import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { PermissionManager } from "../security/permissionManager.js";
import type { ConnectionService } from "../connectionService.js";
import {
  clearNgrokAuthtoken,
  hasNgrokAuthtokenSecure,
  resolveNgrokAuthtokenSecure,
  storeNgrokAuthtoken,
} from "../ngrok/secrets.js";
import { formatFriendlyError, type FriendlyError } from "./friendlyError.js";
import { renderPermissionsScreenBody } from "./permissionsViewHtml.js";
import { formatApprovalSummary } from "../security/approvalSummary.js";
import {
  createCheckpoint,
  listCheckpoints,
  previewRestoreCheckpoint,
  restoreCheckpoint,
} from "../git/checkpoint.js";
import type { ToolPermissionLevel } from "../security/toolPermissions.js";
import type { ProjectContext } from "../context/projectContext.js";
import type { ActivityEvent } from "../audit/activityBus.js";
import type { McpSessionSummary } from "../mcp/server.js";
import { readHubRegistry, type RegisteredWindowEntry } from "../hub/registry.js";

export type PanelViewStep = "welcome" | "setup" | "running" | "permissions" | "context";

export type PublicTunnelProvider = "ngrok" | "cloudflare";

export interface ConnectorPanelState {
  workspaceName: string;
  mcpRunning: boolean;
  publicUrl?: string;
  lockedProjectUrl?: string;
  localPort?: number;
  connectionMode?: "public" | "local";
  publicProvider?: PublicTunnelProvider;
  projectSlug?: string;
  projectExposed?: boolean;
  hasProjectToken?: boolean;
  hubEnabled?: boolean;
  routeRootToFocusedWindow?: boolean;
  turboMode?: boolean;
  lastEditedFile?: string;
  undoableEditCount?: number;
  lastRedoableFile?: string;
  redoableEditCount?: number;
  warning?: string;
  error?: string;
}

export { formatFriendlyError, type FriendlyError };

const PUBLIC_DIR = "public";
const BRAND_PNG = "workspacemcp.png";
const BRAND_ICO = "workspacemcp.ico";

function brandLogoImgMarkup(logoUri: string): string {
  return `<img class="brand-logo" src="${escapeHtml(logoUri)}" width="22" height="22" alt="" aria-hidden="true" />`;
}

function brandLogoLargeMarkup(logoUri: string): string {
  return `<img class="brand-logo-lg" src="${escapeHtml(logoUri)}" width="72" height="72" alt="" aria-hidden="true" />`;
}

export class ConnectorPanel implements vscode.WebviewViewProvider {
  private panel: vscode.WebviewPanel | undefined;
  private sidebarView: vscode.WebviewView | undefined;
  private updateTimer: ReturnType<typeof setTimeout> | undefined;
  private lastRenderAt = 0;
  private cachedNgrokToken:
    { value: string | undefined; hasToken: boolean; expiresAt: number } | undefined;
  private cachedProjectContext:
    | { value: Awaited<ReturnType<ConnectionService["getProjectContext"]>>; expiresAt: number }
    | undefined;
  private currentStep: PanelViewStep = "welcome";
  private context: vscode.ExtensionContext | undefined;
  private connectionService: ConnectionService | undefined;
  private ensureBoot: (() => Promise<void>) | undefined;
  private onSidebarOpen: (() => void | Promise<void>) | undefined;
  private permissionStoreSub: vscode.Disposable | undefined;
  private editHistorySub: { dispose(): void } | undefined;
  private activitySub: { dispose(): void } | undefined;
  private renderDebounceTimer: ReturnType<typeof setTimeout> | undefined;

  readonly viewType = "workspacemcp.sidebar";

  setLifecycleHandlers(handlers: {
    ensureBoot: () => Promise<void>;
    onSidebarOpen: () => void | Promise<void>;
  }): void {
    this.ensureBoot = handlers.ensureBoot;
    this.onSidebarOpen = handlers.onSidebarOpen;
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.sidebarView = webviewView;
    const updateBadge = (count: number) => {
      if (!this.sidebarView) {
        return;
      }
      this.sidebarView.badge =
        count > 0
          ? { value: count, tooltip: `${count} approval${count === 1 ? "" : "s"} waiting` }
          : undefined;
    };
    updateBadge(PermissionManager.getPendingApprovalCount());
    const unsubBadge = PermissionManager.onPendingApprovalCountChange((count) => {
      updateBadge(count);
      this.update();
    });
    webviewView.onDidDispose(() => {
      unsubBadge();
      this.sidebarView = undefined;
    });

    webviewView.onDidChangeVisibility(() => {
      if (!webviewView.visible || !this.context) {
        return;
      }
      this.syncSidebarViewStep(this.context);
      void this.renderHtml();
    });

    void (async () => {
      await this.ensureBoot?.();
      if (!this.context) {
        return;
      }
      webviewView.webview.options = {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, PUBLIC_DIR)],
      };
      webviewView.webview.onDidReceiveMessage(
        (message: { command: string; [key: string]: unknown }) => {
          void this.handleWebviewMessage(message);
        },
      );
      webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible) {
          void this.renderHtml();
        }
      });
      await this.onSidebarOpen?.();
      void this.renderHtml();
    })();
  }

  bindContext(context: vscode.ExtensionContext, connectionService: ConnectionService): void {
    this.context = context;
    this.connectionService = connectionService;
    this.permissionStoreSub?.dispose();
    this.permissionStoreSub = connectionService.getToolPermissionStore().onDidChange(() => {
      if (this.currentStep === "permissions") {
        this.scheduleRender(150);
      }
    });
    this.editHistorySub?.dispose();
    this.editHistorySub = connectionService.getEditHistoryStore().onDidChange(() => {
      if (this.currentStep === "running") {
        this.scheduleRender(350);
      }
    });
    this.activitySub?.dispose();
    this.activitySub = connectionService.getActivityBus().onDidRecord(() => {
      if (this.currentStep === "running") {
        this.scheduleRender(450);
      }
    });
  }

  private scheduleRender(delayMs = 350): void {
    if (!this.panel?.visible && !this.sidebarView?.visible) {
      return;
    }
    if (this.renderDebounceTimer) {
      clearTimeout(this.renderDebounceTimer);
    }
    this.renderDebounceTimer = setTimeout(() => {
      this.renderDebounceTimer = undefined;
      void this.renderHtml();
    }, delayMs);
  }

  /** Full-screen permissions step inside the same sidebar webview. */
  openPermissionsScreen(): void {
    this.currentStep = "permissions";
    void this.renderHtml();
  }

  showAtStep(_state: ConnectorPanelState, step: PanelViewStep): void {
    this.currentStep = step;
    if (this.panel) {
      this.panel.reveal();
    } else if (this.sidebarView) {
      this.sidebarView.show?.(true);
    } else if (this.context && this.connectionService) {
      this.show(this.context, this.connectionService, step);
      return;
    }
    void this.renderHtml();
  }

  /** Sidebar open / visible: welcome until onboarding Continue; then dashboard. */
  syncSidebarViewStep(context: vscode.ExtensionContext): void {
    const hasCompletedSetup = context.globalState.get<boolean>(
      "workspacemcp.hasCompletedSetup",
      false,
    );
    if (!hasCompletedSetup) {
      if (this.currentStep !== "setup") {
        this.currentStep = "welcome";
      }
      return;
    }
    if (this.currentStep === "welcome") {
      this.currentStep = "running";
    }
    if (this.currentStep === "permissions") {
      return;
    }
  }

  showWelcomeInSidebar(context: vscode.ExtensionContext): void {
    this.currentStep = "welcome";
    this.syncSidebarViewStep(context);
    void this.renderHtml();
  }

  show(
    context: vscode.ExtensionContext,
    connectionService: ConnectionService,
    initialStep?: PanelViewStep,
  ): void {
    this.bindContext(context, connectionService);

    const hasCompletedSetup = context.globalState.get<boolean>(
      "workspacemcp.hasCompletedSetup",
      false,
    );
    if (initialStep) {
      this.currentStep = initialStep;
    } else {
      this.currentStep = hasCompletedSetup ? "running" : "welcome";
    }

    if (this.panel) {
      this.panel.reveal();
      void this.renderHtml();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      "workspacemcpConnector",
      "WorkspaceMCP",
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, PUBLIC_DIR)],
      },
    );

    this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, PUBLIC_DIR, BRAND_ICO);

    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });

    this.panel.webview.onDidReceiveMessage(
      (message: { command: string; [key: string]: unknown }) => {
        void this.handleWebviewMessage(message);
      },
    );

    context.subscriptions.push(this.panel);
    void this.renderHtml();
  }

  update(): void {
    if (!this.panel?.visible && !this.sidebarView?.visible) {
      return;
    }
    const elapsed = Date.now() - this.lastRenderAt;
    if (elapsed >= 500) {
      if (this.updateTimer) {
        clearTimeout(this.updateTimer);
        this.updateTimer = undefined;
      }
      this.lastRenderAt = Date.now();
      void this.renderHtml();
      return;
    }
    if (!this.updateTimer) {
      this.updateTimer = setTimeout(() => {
        this.updateTimer = undefined;
        if (!this.panel?.visible && !this.sidebarView?.visible) {
          return;
        }
        this.lastRenderAt = Date.now();
        void this.renderHtml();
      }, 500 - elapsed);
    }
  }

  private getActiveWebviews(): vscode.Webview[] {
    const views: vscode.Webview[] = [];
    if (this.panel) {
      views.push(this.panel.webview);
    }
    if (this.sidebarView) {
      views.push(this.sidebarView.webview);
    }
    return views;
  }

  private async handleWebviewMessage(message: {
    command: string;
    [key: string]: unknown;
  }): Promise<void> {
    if (!this.connectionService || !this.context) {
      return;
    }

    switch (message.command) {
      case "getStarted":
        this.currentStep = "setup";
        await this.renderHtml();
        break;

      case "goToStep":
        if (
          message.step === "welcome" ||
          message.step === "setup" ||
          message.step === "running" ||
          message.step === "permissions"
        ) {
          this.currentStep = message.step;
          await this.renderHtml();
        }
        break;

      case "saveConnection": {
        const mode = message.mode === "public" ? "public" : "local";
        const ngrokAuthtoken =
          typeof message.ngrokAuthtoken === "string" ? message.ngrokAuthtoken.trim() : "";
        const ngrokDomain =
          typeof message.ngrokDomain === "string" ? message.ngrokDomain.trim() : "";

        const config = vscode.workspace.getConfiguration("workspacemcp");

        // Save connection mode preference
        await config.update("ngrok.enabled", mode === "public", vscode.ConfigurationTarget.Global);

        const publicProvider = message.publicProvider === "cloudflare" ? "cloudflare" : "ngrok";
        if (mode === "public") {
          await config.update("public.provider", publicProvider, vscode.ConfigurationTarget.Global);
        }

        // Save ngrok credentials securely if provided
        if (ngrokAuthtoken) {
          await storeNgrokAuthtoken(this.context, ngrokAuthtoken);
        }

        // Save static domain if provided
        if (ngrokDomain !== undefined) {
          await config.update("ngrok.domain", ngrokDomain, vscode.ConfigurationTarget.Global);
        }

        // Mark setup complete
        await this.context.globalState.update("workspacemcp.hasCompletedSetup", true);

        // Switch to running view and start/restart connection
        this.currentStep = "running";
        await this.renderHtml();

        await this.connectionService.restart();
        await this.renderHtml();
        break;
      }

      case "copyEndpoint":
        await this.connectionService.copyConnectorUrl();
        break;

      case "copyAuthenticatedEndpoint":
        await this.connectionService.copyAuthenticatedConnectorUrl();
        break;

      case "resolveApproval": {
        const id = String(message.id ?? "");
        const decision = message.decision === "allow" ? "allow" : "deny";
        if (id && PermissionManager.isPendingApprovalId(id)) {
          PermissionManager.resolvePendingApproval(id, decision);
          this.update();
        }
        break;
      }

      case "approveAllPending": {
        const { approved, remainingHighRisk } = PermissionManager.approveAllSafePending();
        if (remainingHighRisk > 0) {
          void vscode.window.showInformationMessage(
            `Approved ${approved} edits. ${remainingHighRisk} high-risk requests still need your decision.`,
          );
        }
        this.update();
        break;
      }

      case "copyGeminiConfig":
        await this.connectionService.copyClientConfig("gemini");
        break;

      case "copyClaudeCodeConfig":
        await this.connectionService.copyClientConfig("claudeCode");
        break;

      case "copyCursorConfig":
        await this.connectionService.copyClientConfig("cursor");
        break;

      case "copyVsCodeConfig":
        await this.connectionService.copyClientConfig("vscode");
        break;

      case "copyCodexConfig":
        await this.connectionService.copyClientConfig("codex");
        break;

      case "copyKimiConfig":
        await this.connectionService.copyClientConfig("kimi");
        break;

      case "exportKimiPlugin":
        await this.connectionService.exportKimiPlugin();
        break;

      case "rotateProjectToken":
        await this.connectionService.ensureOrRotateProjectToken();
        break;

      case "toggleProjectExposure":
        await this.connectionService.toggleProjectExposure();
        break;

      case "openWorktree":
        await this.connectionService.openWorktreeAsProject();
        break;

      case "copySetupPrompt":
        await this.connectionService.copySetupPrompt();
        break;

      case "openSettings":
        await vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "@ext:krishnaagarwal.workspacemcp",
        );
        break;

      case "openPermissions":
        this.currentStep = "permissions";
        await this.renderHtml();
        break;

      case "openContext":
        this.currentStep = "context";
        await this.renderHtml();
        break;

      case "copyHandoffPrompt":
        await this.connectionService.copyHandoffPrompt();
        break;

      case "testConnection":
        await this.connectionService.testConnection();
        break;

      case "clearActivity":
        this.connectionService.getActivityBus().clear();
        await this.renderHtml();
        break;

      case "saveProjectContext": {
        const todosRaw = typeof message.todosText === "string" ? message.todosText : "";
        const todos = todosRaw
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const taskStatusRaw = message.taskStatus;
        const taskStatus =
          taskStatusRaw === "pending" || taskStatusRaw === "in_progress" || taskStatusRaw === "done"
            ? taskStatusRaw
            : undefined;
        await this.connectionService.updateProjectContextFromUi({
          projectSummary:
            typeof message.projectSummary === "string" ? message.projectSummary.trim() : "",
          currentObjective:
            typeof message.currentObjective === "string" ? message.currentObjective.trim() : "",
          activeTask: typeof message.activeTask === "string" ? message.activeTask.trim() : "",
          taskStatus,
          todos,
          conventions: typeof message.conventions === "string" ? message.conventions.trim() : "",
        });
        vscode.window.showInformationMessage("Saved shared project context.");
        await this.renderHtml();
        break;
      }

      case "clearProjectContext": {
        const confirm = await vscode.window.showWarningMessage(
          "Clear saved project context for this workspace?",
          { modal: true },
          "Clear Context",
        );
        if (confirm === "Clear Context") {
          await this.connectionService.clearProjectContext();
          await this.renderHtml();
        }
        break;
      }

      case "toggleTurboMode":
        await this.connectionService.toggleTurboMode();
        await this.renderHtml();
        break;

      case "undoLastEdit":
        await this.connectionService.undoLastEdit();
        await this.renderHtml();
        break;

      case "redoLastEdit":
        await this.connectionService.redoLastEdit();
        await this.renderHtml();
        break;

      case "clearNgrokToken":
        await clearNgrokAuthtoken(this.context);
        await this.renderHtml();
        break;

      case "copyAuthToken":
        await vscode.commands.executeCommand("workspacemcp.copyAuthToken");
        break;

      case "manageTokens":
        await vscode.commands.executeCommand("workspacemcp.manageTokens");
        break;

      case "setupWizard":
        await vscode.commands.executeCommand("workspacemcp.setupWizard");
        break;

      case "viewAuditLog":
        await vscode.commands.executeCommand("workspacemcp.viewAuditLog");
        break;

      case "copyAgentInstructions":
        await vscode.commands.executeCommand("workspacemcp.copyAgentInstructions");
        break;

      case "showFileHistory":
        await vscode.commands.executeCommand("workspacemcp.history.showForFile");
        break;

      case "createCheckpointUi": {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root) break;
        try {
          const ckpt = await createCheckpoint(root, "manual");
          vscode.window.showInformationMessage(`Checkpoint created: ${ckpt.id}`);
        } catch (err) {
          vscode.window.showWarningMessage(err instanceof Error ? err.message : String(err));
        }
        await this.renderHtml();
        break;
      }

      case "restoreCheckpointUi": {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root) break;
        try {
          const list = await listCheckpoints(root, 20);
          if (list.length === 0) {
            vscode.window.showInformationMessage(
              "No checkpoints yet. Ask your AI to create one before big changes, or create one now.",
            );
            break;
          }
          const picked = await vscode.window.showQuickPick(
            list.map((c) => ({
              label: c.label,
              description: `${c.id} · ${new Date(c.timestamp).toLocaleTimeString()}`,
              ckpt: c,
            })),
            { placeHolder: "Go back to a checkpoint" },
          );
          if (!picked) break;
          const preview = await previewRestoreCheckpoint(root, picked.ckpt.id);
          const changedCount = preview.modified.length + preview.restored.length;
          const confirm = await vscode.window.showWarningMessage(
            `Go back to ${picked.ckpt.label}? ${changedCount} files change and ${preview.removed.length} newer files are removed. We save the current state first.`,
            { modal: true },
            "Restore",
            "Cancel",
          );
          if (confirm === "Restore") {
            await restoreCheckpoint(root, picked.ckpt.id);
            vscode.window.showInformationMessage(`Restored checkpoint ${picked.ckpt.label}.`);
          }
        } catch (err) {
          vscode.window.showWarningMessage(err instanceof Error ? err.message : String(err));
        }
        await this.renderHtml();
        break;
      }

      case "continueInAnotherChat": {
        await vscode.commands.executeCommand("workspacemcp.copyHandoffPrompt");
        break;
      }

      case "setPermissionLevel": {
        const tool = typeof message.tool === "string" ? message.tool : "";
        const level = message.level as ToolPermissionLevel;
        if (
          tool &&
          (level === "always_allow" || level === "needs_approval" || level === "blocked")
        ) {
          this.connectionService.getToolPermissionStore().setLevel(tool, level);
          await this.renderHtml();
        }
        break;
      }

      case "resetAllPermissions": {
        const confirm = await vscode.window.showWarningMessage(
          "Reset all tool permissions to Needs Approval?",
          "Reset",
        );
        if (confirm === "Reset") {
          this.connectionService.getToolPermissionStore().resetAll();
          await this.renderHtml();
        }
        break;
      }

      case "start":
        await this.connectionService.start();
        await this.renderHtml();
        break;

      case "stop":
        await this.connectionService.stop();
        await this.renderHtml();
        break;

      case "restart":
        await this.connectionService.restart();
        await this.renderHtml();
        break;

      case "changePort": {
        const config = vscode.workspace.getConfiguration("workspacemcp");
        const currentPort = config.get<number>("mcp.port", 0);
        const input = await vscode.window.showInputBox({
          title: "WorkspaceMCP MCP Port",
          prompt:
            "Enter a port number for the local MCP server (0 = pick a free port automatically)",
          value: currentPort === 0 ? "" : String(currentPort),
          validateInput: (v) => {
            if (!v.trim() || v.trim() === "0") {
              return null;
            }
            const num = Number(v.trim());
            if (!Number.isInteger(num) || num < 1 || num > 65535) {
              return "Port must be an integer between 1 and 65535 (or 0 for automatic)";
            }
            return null;
          },
        });

        if (input !== undefined) {
          const newPort = input.trim() === "" ? 0 : parseInt(input.trim(), 10);
          await config.update("mcp.port", newPort, vscode.ConfigurationTarget.Global);
          await this.connectionService.restart();
          await this.renderHtml();
        }
        break;
      }
    }
  }

  private async renderHtml(): Promise<void> {
    if (!this.context || !this.connectionService) {
      return;
    }
    if (!this.panel?.visible && !this.sidebarView?.visible) {
      return;
    }

    const state = this.connectionService.getPanelState();
    const config = vscode.workspace.getConfiguration("workspacemcp");
    const ngrokEnabled = config.get<boolean>("ngrok.enabled", true);
    const publicProvider = config.get<PublicTunnelProvider>("public.provider", "ngrok");
    const ngrokDomain = config.get<string>("ngrok.domain", "");
    const now = Date.now();
    let resolvedNgrokToken: string | undefined;
    let hasNgrokToken = false;
    if (this.cachedNgrokToken && now < this.cachedNgrokToken.expiresAt) {
      resolvedNgrokToken = this.cachedNgrokToken.value;
      hasNgrokToken = this.cachedNgrokToken.hasToken;
    } else {
      resolvedNgrokToken = await resolveNgrokAuthtokenSecure(
        this.context,
        config.get<string>("ngrok.authtoken", ""),
      );
      hasNgrokToken = Boolean(resolvedNgrokToken) || (await hasNgrokAuthtokenSecure(this.context));
      this.cachedNgrokToken = {
        value: resolvedNgrokToken,
        hasToken: hasNgrokToken,
        expiresAt: now + 10_000,
      };
    }
    const ngrokTokenPreview = resolvedNgrokToken
      ? maskSecretPreview(resolvedNgrokToken)
      : undefined;
    const hasCompletedSetup = this.context.globalState.get<boolean>(
      "workspacemcp.hasCompletedSetup",
      false,
    );

    const friendlyErr = formatFriendlyError(state.error, state.localPort);
    let projectContext;
    if (this.cachedProjectContext && now < this.cachedProjectContext.expiresAt) {
      projectContext = this.cachedProjectContext.value;
    } else {
      projectContext = await this.connectionService.getProjectContext();
      this.cachedProjectContext = { value: projectContext, expiresAt: now + 2_000 };
    }
    const recentActivity = this.connectionService.getActivityBus().recent(50);
    const connectedSessions = this.connectionService.getConnectedSessions();
    const hubRegistry = await readHubRegistry().catch(() => ({ version: 1 as const, windows: {} }));
    const openProjects = Object.values(hubRegistry.windows);

    const permissionLevels = this.connectionService.getToolPermissionStore().snapshot();

    const baseData = {
      step: this.currentStep,
      permissionLevels,
      workspaceName: state.workspaceName,
      mcpRunning: state.mcpRunning,
      publicUrl: state.publicUrl,
      lockedProjectUrl: state.lockedProjectUrl,
      endpointUrl: state.publicUrl,
      localPort: state.localPort,
      connectionMode: state.connectionMode ?? (ngrokEnabled ? "public" : "local"),
      publicProvider: state.publicProvider ?? publicProvider,
      projectSlug: state.projectSlug,
      projectExposed: state.projectExposed ?? true,
      hasProjectToken: state.hasProjectToken ?? false,
      hubEnabled: state.hubEnabled ?? true,
      routeRootToFocusedWindow: state.routeRootToFocusedWindow ?? false,
      openProjects,
      turboMode: state.turboMode ?? false,
      lastEditedFile: state.lastEditedFile,
      undoableEditCount: state.undoableEditCount ?? 0,
      lastRedoableFile: state.lastRedoableFile,
      redoableEditCount: state.redoableEditCount ?? 0,
      setupPublicProvider: publicProvider,
      hasNgrokToken,
      ngrokTokenPreview,
      ngrokDomain,
      hasCompletedSetup,
      friendlyError: friendlyErr,
      warning: state.warning,
      projectContext,
      recentActivity,
      connectedSessions,
    };

    for (const webview of this.getActiveWebviews()) {
      const logoUri = webview
        .asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, PUBLIC_DIR, BRAND_PNG))
        .toString();
      webview.html = this.generateHtml({
        ...baseData,
        logoUri,
        webviewCspSource: webview.cspSource,
      });
    }
  }

  private generateHtml(data: {
    logoUri: string;
    webviewCspSource: string;
    step: PanelViewStep;
    workspaceName: string;
    mcpRunning: boolean;
    endpointUrl?: string;
    lockedProjectUrl?: string;
    localPort?: number;
    connectionMode: "public" | "local";
    publicProvider?: PublicTunnelProvider;
    projectSlug?: string;
    projectExposed: boolean;
    hasProjectToken: boolean;
    hubEnabled: boolean;
    routeRootToFocusedWindow: boolean;
    openProjects: RegisteredWindowEntry[];
    turboMode: boolean;
    lastEditedFile?: string;
    undoableEditCount: number;
    lastRedoableFile?: string;
    redoableEditCount: number;
    setupPublicProvider: PublicTunnelProvider;
    hasNgrokToken: boolean;
    ngrokTokenPreview?: string;
    ngrokDomain: string;
    hasCompletedSetup: boolean;
    friendlyError?: FriendlyError;
    warning?: string;
    permissionLevels: Record<string, ToolPermissionLevel>;
    projectContext: ProjectContext;
    recentActivity: ActivityEvent[];
    connectedSessions: McpSessionSummary[];
  }): string {
    const {
      logoUri,
      webviewCspSource,
      step,
      workspaceName,
      mcpRunning,
      endpointUrl,
      lockedProjectUrl,
      localPort,
      connectionMode,
      publicProvider,
      projectSlug,
      projectExposed,
      hasProjectToken,
      hubEnabled,
      routeRootToFocusedWindow,
      openProjects,
      turboMode,
      lastEditedFile,
      undoableEditCount,
      lastRedoableFile,
      redoableEditCount,
      setupPublicProvider,
      hasNgrokToken,
      ngrokTokenPreview,
      ngrokDomain,
      hasCompletedSetup,
      friendlyError,
      warning,
      permissionLevels,
      projectContext,
      recentActivity,
      connectedSessions,
    } = data;

    const scriptNonce = randomBytes(16).toString("base64");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webviewCspSource}; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}';" />
  <title>WorkspaceMCP</title>
  <style>
    :root {
      --font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif);
      --font-size: var(--vscode-font-size, 13px);
      --editor-font: var(--vscode-editor-font-family, Menlo, Monaco, "Courier New", monospace);
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    body {
      font-family: var(--font-family);
      font-size: var(--font-size);
      color: var(--vscode-foreground);
      background-color: var(--vscode-editor-background);
      margin: 0;
      padding: 32px 20px;
      display: flex;
      justify-content: center;
      line-height: 1.5;
    }
    .wrapper {
      width: 100%;
      max-width: 480px;
    }
    .header-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 6px;
      flex-wrap: wrap;
    }
    .header-row.with-status {
      margin-bottom: 16px;
      justify-content: space-between;
    }
    .brand-title {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .brand-logo {
      width: 22px;
      height: 22px;
      flex-shrink: 0;
      display: block;
      object-fit: contain;
      border-radius: 8px;
    }
    .brand-logo-lg {
      width: 72px;
      height: 72px;
      display: block;
      object-fit: contain;
      border-radius: 16px;
    }
    .logo-wrap-lg {
      position: relative;
      display: inline-block;
      margin-bottom: 16px;
    }
    .logo-live-dot {
      position: absolute;
      top: 4px;
      right: 4px;
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background-color: #22c55e;
      box-shadow: 0 0 0 2px var(--vscode-editor-background, #1e1e1e);
    }
    /* Welcome */
    .welcome-screen {
      text-align: center;
      padding-top: 8px;
      display: flex;
      flex-direction: column;
      align-items: center;
      width: 100%;
    }
    .welcome-hero {
      display: flex;
      flex-direction: column;
      align-items: center;
      width: 100%;
      margin-bottom: 4px;
    }
    .welcome-title {
      font-size: 1.75rem;
      font-weight: 700;
      margin: 0 0 16px 0;
      letter-spacing: -0.02em;
      display: block;
      width: 100%;
      text-align: center;
    }
    .welcome-lead {
      font-size: 15px;
      line-height: 1.45;
      color: var(--vscode-foreground);
      margin: 0 0 10px 0;
      max-width: 360px;
      margin-left: auto;
      margin-right: auto;
    }
    .welcome-sub {
      font-size: 12px;
      line-height: 1.5;
      color: var(--vscode-descriptionForeground);
      margin: 0 0 28px 0;
      max-width: 340px;
      margin-left: auto;
      margin-right: auto;
    }
    .text-accent {
      color: var(--vscode-textLink-foreground, #3794ff);
      font-weight: 600;
    }
    .feature-list {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-bottom: 28px;
      text-align: left;
      width: 100%;
    }
    .feature-card {
      display: flex;
      align-items: flex-start;
      gap: 14px;
      padding: 16px;
      border-radius: 10px;
      background-color: var(--vscode-sideBar-background, rgba(128, 128, 128, 0.12));
      border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.2));
    }
    .feature-icon {
      flex-shrink: 0;
      width: 28px;
      height: 28px;
      color: var(--vscode-textLink-foreground, #3794ff);
    }
    .feature-icon svg {
      width: 28px;
      height: 28px;
      display: block;
    }
    .feature-title {
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 4px;
      color: var(--vscode-foreground);
    }
    .feature-desc {
      font-size: 12px;
      line-height: 1.45;
      color: var(--vscode-descriptionForeground);
      margin: 0;
    }
    .welcome-footnote {
      margin: 20px 0 0 0;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      opacity: 0.75;
    }
    .btn-block {
      width: 100%;
    }
    .btn-get-started {
      padding: 10px 16px;
      font-size: 13px;
      font-weight: 600;
    }
    .dashboard-divider {
      border: none;
      border-top: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.2));
      margin: 0 0 14px 0;
    }
    .brand-title h1 {
      font-size: 1.3rem;
      font-weight: 600;
      margin: 0;
      color: var(--vscode-foreground);
      display: flex;
      align-items: center;
      line-height: 1.2;
    }
    .tagline {
      font-size: 13px;
      color: var(--vscode-descriptionForeground);
      margin: 0 0 20px 0;
    }
    .text-block {
      color: var(--vscode-descriptionForeground);
      margin-bottom: 24px;
      font-size: 13px;
    }
    .section-title {
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: var(--vscode-descriptionForeground);
      margin: 0 0 10px 0;
    }
    /* Option Cards */
    .option-group {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-bottom: 20px;
    }
    .option-card {
      border: 1px solid var(--vscode-widget-border, var(--vscode-editorGroup-border, rgba(128,128,128,0.25)));
      border-radius: 4px;
      padding: 12px 14px;
      cursor: pointer;
      display: flex;
      align-items: flex-start;
      gap: 12px;
      background-color: transparent;
      user-select: none;
      transition: border-color 0.1s ease, background-color 0.1s ease;
    }
    .option-card:hover {
      border-color: var(--vscode-focusBorder);
    }
    .option-card:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 1px;
    }
    .option-card.selected {
      border-color: var(--vscode-focusBorder);
      background-color: var(--vscode-list-activeSelectionBackground, rgba(128,128,128,0.08));
    }
    .option-card-nested {
      padding: 10px 12px;
    }
    .radio-circle {
      width: 16px;
      height: 16px;
      border-radius: 50%;
      border: 1.5px solid var(--vscode-descriptionForeground);
      margin-top: 2px;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .option-card.selected .radio-circle {
      border-color: var(--vscode-focusBorder);
    }
    .option-card.selected .radio-circle::after {
      content: "";
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background-color: var(--vscode-focusBorder);
    }
    .option-content {
      flex: 1;
    }
    .option-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 2px;
    }
    .option-title {
      font-weight: 600;
      font-size: 13px;
      color: var(--vscode-foreground);
    }
    .option-desc {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      margin: 0;
    }
    .badge-recommended {
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 3px;
      background-color: var(--vscode-badge-background, rgba(128,128,128,0.2));
      color: var(--vscode-badge-foreground, var(--vscode-foreground));
      text-transform: uppercase;
      letter-spacing: 0.3px;
    }
    /* ngrok form */
    .ngrok-fields {
      border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.2));
      border-radius: 4px;
      padding: 14px;
      margin: -6px 0 20px 0;
      background-color: var(--vscode-editor-background);
    }
    .form-group {
      margin-bottom: 12px;
    }
    .form-group:last-child {
      margin-bottom: 0;
    }
    label {
      display: block;
      font-size: 12px;
      font-weight: 500;
      margin-bottom: 4px;
      color: var(--vscode-foreground);
    }
    input[type="text"], input[type="password"] {
      width: 100%;
      padding: 6px 8px;
      font-family: var(--font-family);
      font-size: 12px;
      border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.3));
      background-color: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border-radius: 2px;
    }
    input::placeholder {
      color: var(--vscode-input-placeholderForeground);
    }
    input:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      border-color: var(--vscode-focusBorder);
    }
    .helper-text {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      margin-top: 6px;
      margin-bottom: 0;
    }
    .label-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 4px;
    }
    .label-row label {
      margin-bottom: 0;
    }
    .saved-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: #4ade80;
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .link-btn {
      background: transparent;
      border: none;
      padding: 0;
      width: auto;
      font-size: 11px;
      color: var(--vscode-textLink-foreground, #60a5fa);
      cursor: pointer;
      text-decoration: underline;
    }
    .guide-box {
      margin-top: 10px;
      padding: 10px 12px;
      border-radius: 6px;
      border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.22));
      background-color: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.08));
      font-size: 11.5px;
      line-height: 1.5;
      color: var(--vscode-descriptionForeground);
    }
    .guide-title {
      font-size: 11.5px;
      font-weight: 600;
      color: var(--vscode-foreground);
      margin-bottom: 6px;
    }
    .guide-steps {
      margin: 0;
      padding-left: 16px;
    }
    .guide-steps li {
      margin-bottom: 4px;
    }
    .guide-steps li:last-child {
      margin-bottom: 0;
    }
    /* Status view */
    .status-pill {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 600;
      line-height: 1;
      padding: 4px 10px 4px 8px;
      min-height: 24px;
      border-radius: 9999px;
      background-color: var(--vscode-badge-background, rgba(128,128,128,0.15));
      color: var(--vscode-badge-foreground, var(--vscode-foreground));
      user-select: none;
      box-sizing: border-box;
      vertical-align: middle;
      flex-shrink: 0;
      border: 1px solid transparent;
    }
    .status-pill--running {
      background-color: rgba(34, 197, 94, 0.12);
      border-color: rgba(34, 197, 94, 0.35);
      color: #4ade80;
    }
    .status-pill--stopped {
      background-color: rgba(128, 128, 128, 0.12);
      border-color: rgba(128, 128, 128, 0.35);
      color: var(--vscode-foreground);
    }
    .status-pill--error {
      background-color: rgba(239, 68, 68, 0.12);
      border-color: rgba(239, 68, 68, 0.35);
      color: #f87171;
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      display: block;
      margin: 0;
      padding: 0;
      /* Base fill; state classes override (theme vars are often white in webviews) */
      background-color: #6b7280;
    }
    .status-dot.running {
      background-color: #22c55e;
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.12), 0 0 5px rgba(34, 197, 94, 0.55);
    }
    .status-dot.stopped {
      background-color: #ef4444;
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.12), 0 0 4px rgba(239, 68, 68, 0.45);
    }
    .status-dot.connecting {
      background-color: #eab308;
      box-shadow: 0 0 4px rgba(234, 179, 8, 0.45);
    }
    .status-dot.error {
      background-color: #ef4444;
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.12), 0 0 4px rgba(239, 68, 68, 0.45);
    }
    .status-text {
      display: inline-block;
      line-height: 1;
      margin: 0;
      padding: 0;
      letter-spacing: 0.2px;
    }
    .info-list {
      margin-bottom: 20px;
    }
    .info-item {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      padding: 6px 0;
      border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.1));
      font-size: 13px;
    }
    .info-item:last-child {
      border-bottom: none;
    }
    .info-label {
      color: var(--vscode-descriptionForeground);
    }
    .info-value {
      font-weight: 500;
      color: var(--vscode-foreground);
    }
    .info-value.mono {
      font-family: var(--editor-font);
      font-size: 12px;
    }
    .endpoint-card {
      margin-bottom: 20px;
    }
    .endpoint-box {
      font-family: var(--editor-font);
      font-size: 12px;
      padding: 10px 12px;
      background-color: var(--vscode-input-background, rgba(0, 0, 0, 0.25));
      border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.25));
      border-radius: 6px;
      word-break: break-all;
      user-select: all;
      margin: 6px 0 12px 0;
      color: var(--vscode-foreground);
    }
    .endpoint-box.muted {
      color: var(--vscode-descriptionForeground);
    }
    .btn-stack {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .btn-stack button {
      width: 100%;
      padding: 9px 14px;
      font-size: 13px;
    }
    .btn-grid-2x2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }
    .btn-grid-2x2 button {
      width: 100%;
      min-height: 36px;
      padding: 7px 8px;
      font-size: 12px;
      line-height: 1.25;
      white-space: normal;
      text-align: center;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
    }
    .guide-box a {
      color: var(--vscode-textLink-foreground, #60a5fa);
      text-decoration: underline;
    }
    .btn-icon {
      opacity: 0.9;
      font-size: 14px;
    }
    .control-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-top: 20px;
      padding-top: 16px;
      border-top: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.2));
    }
    .control-grid button {
      width: 100%;
      padding: 8px 10px;
      font-size: 12px;
    }
    .control-row-three {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 8px;
      margin-top: 20px;
      padding-top: 16px;
      border-top: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.2));
    }
    .control-row-three button {
      width: 100%;
      padding: 8px 6px;
      font-size: 11px;
    }
    /* Buttons */
    .button-row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 16px;
    }
    button {
      padding: 6px 14px;
      font-family: inherit;
      font-size: 12px;
      border-radius: 2px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      border: 1px solid transparent;
      user-select: none;
      transition: background-color 0.1s ease;
    }
    button:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 1px;
    }
    button.primary {
      background-color: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    button.primary:hover {
      background-color: var(--vscode-button-hoverBackground);
    }
    button.secondary {
      background-color: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover {
      background-color: var(--vscode-button-secondaryHoverBackground);
    }
    /* Alerts */
    .alert {
      border-radius: 4px;
      padding: 10px 12px;
      margin-bottom: 16px;
      font-size: 12px;
      line-height: 1.4;
    }
    .alert-error {
      background-color: var(--vscode-inputValidation-errorBackground, rgba(241, 76, 76, 0.15));
      border: 1px solid var(--vscode-inputValidation-errorBorder, #f14c4c);
      color: var(--vscode-errorForeground, #f14c4c);
    }
    .alert-warn {
      background-color: var(--vscode-inputValidation-warningBackground, rgba(204, 167, 0, 0.15));
      border: 1px solid var(--vscode-inputValidation-warningBorder, #cca700);
      color: var(--vscode-editorWarning-foreground, #cca700);
    }
    .alert-turbo {
      background-color: rgba(34, 197, 94, 0.12);
      border: 1px solid rgba(34, 197, 94, 0.45);
      color: var(--vscode-foreground);
    }
    .turbo-pill-on {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background-color: rgba(34, 197, 94, 0.16);
      color: #4ade80;
      border: 1px solid rgba(34, 197, 94, 0.4);
    }
    .turbo-pill-off {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible {
      outline: 2px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }
    .perm-level-radio {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin-right: 8px;
      cursor: pointer;
    }
    .perm-always-asks {
      display: inline-block;
      font-size: 11px;
      font-weight: 600;
      margin-right: 8px;
      color: var(--vscode-editorWarning-foreground, #cca700);
    }
    .alert-actions {
      display: flex;
      gap: 8px;
      margin-top: 8px;
    }
    .nav-actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-top: 24px;
    }
    .perm-screen { padding-bottom: 16px; }
    .perm-header-row { margin-bottom: 12px; }
    .perm-back { font-size: 0.9em; }
    .perm-title { font-size: 1.15em; font-weight: 600; margin: 0 0 4px; }
    .perm-subtitle { font-size: 0.88em; opacity: 0.75; margin: 0 0 10px; font-weight: 500; }
    .perm-lead { opacity: 0.85; margin: 0 0 12px; font-size: 0.92em; line-height: 1.45; }
    .perm-toolbar { margin-bottom: 12px; }
    .perm-category-title {
      font-size: 0.72em;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      opacity: 0.7;
      margin: 16px 0 8px;
      font-weight: 600;
    }
    .perm-tool {
      border: 1px solid var(--border-color);
      border-radius: var(--radius-md);
      padding: 10px;
      margin-bottom: 8px;
      background: var(--vscode-editor-background);
    }
    .perm-tool-name { font-weight: 600; font-size: 0.95em; }
    .perm-tool-id {
      font-family: var(--vscode-editor-font-family);
      font-size: 0.78em;
      opacity: 0.65;
      display: block;
    }
    .perm-tool-desc { font-size: 0.82em; opacity: 0.8; margin: 4px 0 8px; }
    .perm-levels { display: flex; flex-wrap: wrap; gap: 6px; }
    .perm-level-btn {
      flex: 1 1 30%;
      min-width: 0;
      font-size: 0.72em;
      padding: 6px 4px;
      border-radius: 4px;
      border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.45));
      background: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.12));
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      cursor: pointer;
      font-weight: 400;
    }
    .perm-level-btn.active {
      background-color: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #ffffff);
      border-color: var(--vscode-focusBorder, #0078d4);
      box-shadow: 0 0 0 1px var(--vscode-focusBorder, #0078d4);
      font-weight: 600;
    }
    .perm-level-btn:hover:not(.active) {
      background: var(--vscode-list-hoverBackground);
    }
    /* Tabbed Running Dashboard */
    .sticky-top {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      padding: 4px 0 8px 0;
      margin-bottom: 10px;
      border-bottom: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.22));
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .icon-btn {
      width: auto;
      padding: 4px 8px;
      font-size: 11px;
      line-height: 1.2;
      border-radius: 4px;
      background: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.16));
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.25));
      cursor: pointer;
    }
    .icon-btn:hover:not(:disabled) {
      background: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.26));
    }
    .tab-bar {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      margin-top: 8px;
      padding: 3px;
      border-radius: 6px;
      background: var(--vscode-input-background, rgba(128, 128, 128, 0.12));
      border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.2));
    }
    .tab-btn {
      width: 100%;
      padding: 5px 6px;
      font-size: 11.5px;
      font-weight: 500;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
    }
    .tab-btn:hover {
      color: var(--vscode-foreground);
      background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.12));
    }
    .tab-btn.active {
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #ffffff);
      font-weight: 600;
    }
    .tab-badge {
      font-size: 10px;
      padding: 0 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.2);
      color: inherit;
    }
    .tab-badge--warn {
      background: #f59e0b;
      color: #111827;
      font-weight: 700;
    }
    .tab-panel {
      display: none;
    }
    .tab-panel.active {
      display: block;
    }
    .mode-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 10px;
      margin-bottom: 10px;
      border-radius: 6px;
      border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.22));
      background: var(--vscode-editor-background);
      font-size: 12px;
    }
    .client-select {
      width: 100%;
      padding: 6px 8px;
      font-size: 12px;
      border-radius: 4px;
      border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, rgba(128, 128, 128, 0.35)));
      background: var(--vscode-dropdown-background, var(--vscode-input-background));
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      margin-bottom: 8px;
    }
    .client-pane {
      display: none;
    }
    .client-pane.active {
      display: block;
    }
    .compact-details {
      border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.22));
      border-radius: 6px;
      padding: 8px 10px;
      margin-bottom: 10px;
      background: var(--vscode-editor-background);
    }
    .compact-details summary {
      cursor: pointer;
      font-size: 12px;
      font-weight: 600;
      color: var(--vscode-foreground);
    }
    @media (min-width: 720px) {
      .wrapper {
        max-width: 920px;
      }
    }
  </style>
</head>
<body>
  <div class="wrapper">
    ${this.renderViewContent({
      logoUri,
      step,
      workspaceName,
      mcpRunning,
      endpointUrl,
      lockedProjectUrl,
      localPort,
      connectionMode,
      publicProvider,
      projectSlug,
      projectExposed,
      hasProjectToken,
      hubEnabled,
      routeRootToFocusedWindow,
      openProjects,
      turboMode,
      lastEditedFile,
      undoableEditCount,
      lastRedoableFile,
      redoableEditCount,
      setupPublicProvider,
      hasNgrokToken,
      ngrokTokenPreview,
      ngrokDomain,
      hasCompletedSetup,
      friendlyError,
      warning,
      permissionLevels,
      projectContext,
      recentActivity,
      connectedSessions,
    })}
  </div>
  <script nonce="${scriptNonce}">
    const vscode = acquireVsCodeApi();

    function post(command, payload = {}) {
      vscode.postMessage({ command, ...payload });
    }

    function setPermissionLevel(tool, level) {
      post("setPermissionLevel", { tool, level });
    }

    let selectedMode = "${connectionMode === "public" ? "public" : "local"}";
    let selectedPublicProvider = "${setupPublicProvider === "cloudflare" ? "cloudflare" : "ngrok"}";

    function syncPublicSections() {
      const publicDetails = document.getElementById("public-details");
      const ngrokSection = document.getElementById("ngrok-section");
      const cloudflareSection = document.getElementById("cloudflare-section");
      const isPublic = selectedMode === "public";
      if (publicDetails) publicDetails.style.display = isPublic ? "block" : "none";
      if (!isPublic) return;
      const isNgrok = selectedPublicProvider === "ngrok";
      if (ngrokSection) ngrokSection.style.display = isNgrok ? "block" : "none";
      if (cloudflareSection) cloudflareSection.style.display = isNgrok ? "none" : "block";
    }

    function selectMode(mode) {
      selectedMode = mode;
      const localCard = document.getElementById("mode-local");
      const publicCard = document.getElementById("mode-public");

      if (localCard && publicCard) {
        if (mode === "local") {
          localCard.classList.add("selected");
          localCard.setAttribute("aria-checked", "true");
          publicCard.classList.remove("selected");
          publicCard.setAttribute("aria-checked", "false");
        } else {
          publicCard.classList.add("selected");
          publicCard.setAttribute("aria-checked", "true");
          localCard.classList.remove("selected");
          localCard.setAttribute("aria-checked", "false");
        }
      }
      syncPublicSections();
    }

    function selectPublicProvider(provider) {
      selectedPublicProvider = provider;
      const ngrokCard = document.getElementById("provider-ngrok");
      const cloudflareCard = document.getElementById("provider-cloudflare");
      if (ngrokCard && cloudflareCard) {
        if (provider === "ngrok") {
          ngrokCard.classList.add("selected");
          ngrokCard.setAttribute("aria-checked", "true");
          cloudflareCard.classList.remove("selected");
          cloudflareCard.setAttribute("aria-checked", "false");
        } else {
          cloudflareCard.classList.add("selected");
          cloudflareCard.setAttribute("aria-checked", "true");
          ngrokCard.classList.remove("selected");
          ngrokCard.setAttribute("aria-checked", "false");
        }
      }
      syncPublicSections();
    }

    function submitConnection() {
      const authtokenInput = document.getElementById("ngrokAuthtoken");
      const domainInput = document.getElementById("ngrokDomain");
      const isSavedUnchanged = authtokenInput && authtokenInput.dataset && authtokenInput.dataset.saved === "1";
      const authtoken = authtokenInput && !isSavedUnchanged ? authtokenInput.value : "";
      const domain = domainInput ? domainInput.value : "";

      post("saveConnection", {
        mode: selectedMode,
        publicProvider: selectedPublicProvider,
        ngrokAuthtoken: authtoken,
        ngrokDomain: domain
      });
    }

    syncPublicSections();

    // Tab & Client Picker state persistence across webview re-renders
    const savedUiState = (typeof vscode.getState === "function" && vscode.getState()) || {};
    let activeTab = savedUiState.activeTab || "connect";
    let activeClient = savedUiState.activeClient || "gemini-web";

    function persistUiState() {
      if (typeof vscode.setState === "function") {
        vscode.setState({ activeTab, activeClient });
      }
    }

    function selectTab(tab) {
      const valid = ["connect", "projects", "security"];
      if (!valid.includes(tab)) return;
      activeTab = tab;
      document.querySelectorAll("[data-tab]").forEach((btn) => {
        const isMatch = btn.dataset.tab === tab;
        btn.classList.toggle("active", isMatch);
        btn.setAttribute("aria-selected", isMatch ? "true" : "false");
      });
      document.querySelectorAll("[data-tab-panel]").forEach((panel) => {
        panel.classList.toggle("active", panel.dataset.tabPanel === tab);
      });
      persistUiState();
    }

    function selectClient(client) {
      activeClient = client;
      const sel = document.getElementById("clientSelect");
      if (sel && sel.value !== client) sel.value = client;
      document.querySelectorAll("[data-client-pane]").forEach((pane) => {
        pane.classList.toggle("active", pane.dataset.clientPane === client);
      });
      persistUiState();
    }

    selectTab(activeTab);
    selectClient(activeClient);

    // Delegated click and input handlers (no inline onclick/oninput)
    document.addEventListener("click", (e) => {
      const el = e.target && e.target.closest ? e.target.closest("[data-action]") : null;
      if (!el) return;
      const action = el.dataset.action;
      if (!action) return;
      if (action === "switchTab") {
        selectTab(el.dataset.tab);
      } else if (action === "goToStep") {
        post("goToStep", { step: el.dataset.step });
      } else if (action === "resolveApproval") {
        post("resolveApproval", { id: el.dataset.id, decision: el.dataset.decision });
      } else if (action === "setPermissionLevel") {
        setPermissionLevel(el.dataset.tool, el.dataset.level);
      } else if (action === "selectMode") {
        selectMode(el.dataset.mode);
      } else if (action === "selectPublicProvider") {
        selectPublicProvider(el.dataset.provider);
      } else if (action === "submitConnection") {
        submitConnection();
      } else if (action === "saveProjectContext") {
        post("saveProjectContext", {
          projectSummary: document.getElementById("ctxSummary")?.value ?? "",
          currentObjective: document.getElementById("ctxObjective")?.value ?? "",
          activeTask: document.getElementById("ctxActiveTask")?.value ?? "",
          taskStatus: document.getElementById("ctxStatus")?.value ?? "",
          todosText: document.getElementById("ctxTodos")?.value ?? "",
          conventions: document.getElementById("ctxConventions")?.value ?? "",
        });
      } else {
        post(action);
      }
    });

    document.addEventListener("change", (e) => {
      const el = e.target;
      if (el && el.id === "clientSelect") {
        selectClient(el.value);
      }
    });

    document.addEventListener("input", (e) => {
      const el = e.target;
      if (el && el.dataset && el.dataset.oninput === "clearSaved") {
        el.dataset.saved = "0";
      }
    });

    // Keyboard support for cards
    document.addEventListener("keydown", (e) => {
      const target = e.target;
      if (target && target.classList && target.classList.contains("option-card")) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          target.click();
        }
      }
    });
  </script>
</body>
</html>`;
  }

  private renderViewContent(data: {
    logoUri: string;
    step: PanelViewStep;
    workspaceName: string;
    mcpRunning: boolean;
    endpointUrl?: string;
    lockedProjectUrl?: string;
    localPort?: number;
    connectionMode: "public" | "local";
    publicProvider?: PublicTunnelProvider;
    projectSlug?: string;
    projectExposed: boolean;
    hasProjectToken: boolean;
    hubEnabled: boolean;
    routeRootToFocusedWindow: boolean;
    openProjects: RegisteredWindowEntry[];
    turboMode: boolean;
    lastEditedFile?: string;
    undoableEditCount: number;
    lastRedoableFile?: string;
    redoableEditCount: number;
    setupPublicProvider: PublicTunnelProvider;
    hasNgrokToken: boolean;
    ngrokTokenPreview?: string;
    ngrokDomain: string;
    hasCompletedSetup: boolean;
    friendlyError?: FriendlyError;
    warning?: string;
    permissionLevels: Record<string, ToolPermissionLevel>;
    projectContext: ProjectContext;
    recentActivity: ActivityEvent[];
    connectedSessions: McpSessionSummary[];
  }): string {
    switch (data.step) {
      case "welcome":
        return this.renderWelcomeView(data.logoUri);
      case "setup":
        return this.renderSetupView(data);
      case "permissions":
        return renderPermissionsScreenBody(data.permissionLevels, data.turboMode);
      case "context":
        return this.renderContextView(data.projectContext);
      case "running":
      default:
        return this.renderRunningView(data);
    }
  }

  private renderWelcomeView(logoUri: string): string {
    const monitorIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>`;
    const lockIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`;

    return `
      <div class="welcome-screen">
        <div class="welcome-hero">
          <div class="logo-wrap-lg">
            ${brandLogoLargeMarkup(logoUri)}
            <span class="logo-live-dot" aria-hidden="true"></span>
          </div>
          <h1 class="welcome-title">WorkspaceMCP</h1>
        </div>
        <p class="welcome-lead">
          Connect your local codebase through <span class="text-accent">MCP</span> to online web-based AI agents.
        </p>
        <p class="welcome-sub">
          Expose tools, file context, and terminals safely to Claude, ChatGPT, Gemini, and custom models in real-time.
        </p>

        <div class="feature-list">
          <div class="feature-card">
            <div class="feature-icon">${monitorIcon}</div>
            <div>
              <div class="feature-title">Instant MCP Server</div>
              <p class="feature-desc">Bridge Claude, ChatGPT, Gemini, or web-based AI agents directly to your workspace.</p>
            </div>
          </div>
          <div class="feature-card">
            <div class="feature-icon">${lockIcon}</div>
            <div>
              <div class="feature-title">Security &amp; Approvals</div>
              <p class="feature-desc">What your AI chat can do: read and edit files in this folder, and run commands you approve.</p>
              <p class="feature-desc">What it cannot do without asking: delete, open secret files, run new commands.</p>
              <p class="feature-desc"><strong>Remember: a command you approve runs on your computer and can reach anything you can.</strong></p>
            </div>
          </div>
        </div>

        <button class="primary btn-block btn-get-started" data-action="getStarted" aria-label="I understand, start">
          I understand, start
        </button>
          Get Started <span aria-hidden="true">→</span>
        </button>
        <p class="welcome-footnote">Requires MCP-compatible client</p>
      </div>
    `;
  }

  private renderSetupView(data: {
    logoUri: string;
    connectionMode: "public" | "local";
    setupPublicProvider: PublicTunnelProvider;
    hasNgrokToken: boolean;
    ngrokTokenPreview?: string;
    ngrokDomain: string;
    hasCompletedSetup: boolean;
  }): string {
    const isPublic = data.connectionMode === "public";
    const isNgrok = data.setupPublicProvider !== "cloudflare";
    const tokenPlaceholder = data.hasNgrokToken
      ? "Configured in SecretStorage (leave blank to keep)"
      : "Enter your ngrok authtoken";

    return `
      <div class="header-row">
        <div class="brand-title">
          ${brandLogoImgMarkup(data.logoUri)}
          <h1>WorkspaceMCP</h1>
        </div>
      </div>
      <p class="tagline">How do you want WorkspaceMCP to connect?</p>

      <div class="option-group" role="radiogroup" aria-label="Connection options">
        <div
          id="mode-local"
          class="option-card ${!isPublic ? "selected" : ""}"
          data-action="selectMode" data-mode="local"
          tabindex="0"
          role="radio"
          aria-checked="${!isPublic ? "true" : "false"}"
          aria-label="Localhost option"
        >
          <div class="radio-circle"></div>
          <div class="option-content">
            <div class="option-header">
              <span class="option-title">Localhost only</span>
            </div>
            <p class="option-desc">Only accessible from this computer.</p>
          </div>
        </div>

        <div
          id="mode-public"
          style="order:-1"
          class="option-card ${isPublic ? "selected" : ""}"
          data-action="selectMode" data-mode="public"
          tabindex="0"
          role="radio"
          aria-checked="${isPublic ? "true" : "false"}"
          aria-label="Public connection option"
        >
          <div class="radio-circle"></div>
          <div class="option-content">
            <div class="option-header">
              <span class="option-title">Public connection (ngrok / Cloudflare)</span>
              <span class="badge-recommended">Recommended</span>
            </div>
            <p class="option-desc">Expose WorkspaceMCP through an HTTPS tunnel, available to web agents.</p>
          </div>
        </div>
      </div>

      <div id="public-details" style="display: ${isPublic ? "block" : "none"};">
        <p class="section-title" style="margin-top: 4px;">Tunnel provider</p>
        <div class="option-group" role="radiogroup" aria-label="Public tunnel provider">
          <div
            id="provider-ngrok"
            class="option-card option-card-nested ${isNgrok ? "selected" : ""}"
            data-action="selectPublicProvider" data-provider="ngrok"
            tabindex="0"
            role="radio"
            aria-checked="${isNgrok ? "true" : "false"}"
          >
            <div class="radio-circle"></div>
            <div class="option-content">
              <span class="option-title">Ngrok</span>
              <p class="option-desc">Reserved domains and production-friendly tunnels (requires ngrok account).</p>
            </div>
          </div>
          <div
            id="provider-cloudflare"
            class="option-card option-card-nested ${!isNgrok ? "selected" : ""}"
            data-action="selectPublicProvider" data-provider="cloudflare"
            tabindex="0"
            role="radio"
            aria-checked="${!isNgrok ? "true" : "false"}"
          >
            <div class="radio-circle"></div>
            <div class="option-content">
              <span class="option-title">Cloudflare quick tunnel</span>
              <p class="option-desc">Instant trycloudflare.com URL via cloudflared — no Cloudflare account.</p>
            </div>
          </div>
        </div>

        <div id="ngrok-section" class="ngrok-fields" style="display: ${isPublic && isNgrok ? "block" : "none"};">
          <div class="form-group">
            <div class="label-row">
              <label for="ngrokAuthtoken">ngrok Authtoken</label>
              ${
                data.hasNgrokToken
                  ? `<span class="saved-badge">✓ Saved${data.ngrokTokenPreview ? ` (${escapeHtml(data.ngrokTokenPreview)})` : ""} <button type="button" class="link-btn" data-action="clearNgrokToken">Clear</button></span>`
                  : ""
              }
            </div>
            <input
              type="password"
              id="ngrokAuthtoken"
              placeholder="${escapeHtml(tokenPlaceholder)}"
              value="${data.hasNgrokToken ? "••••••••••••••••" : ""}"
              data-saved="${data.hasNgrokToken ? "1" : "0"}"
              onfocus="if(this.dataset.saved==='1'){this.value='';this.dataset.saved='0';}"
              data-oninput="clearSaved"
              autocomplete="off"
              spellcheck="false"
            />
          </div>
          <div class="form-group">
            <label for="ngrokDomain">Static Domain (optional)</label>
            <input
              type="text"
              id="ngrokDomain"
              placeholder="e.g. your-name.ngrok-free.app"
              value="${escapeHtml(data.ngrokDomain)}"
              autocomplete="off"
              spellcheck="false"
            />
          </div>
          <div class="guide-box">
            <div class="guide-title">How to get &amp; add your ngrok config</div>
            <ol class="guide-steps">
              <li>Open <a href="https://dashboard.ngrok.com/get-started/your-authtoken" target="_blank" rel="noopener noreferrer">dashboard.ngrok.com</a> → <strong>Your Authtoken</strong> → copy and paste it above (persisted securely in VS Code SecretStorage).</li>
              <li><strong>Keep your URL permanent:</strong> Claim 1 free static domain at <a href="https://dashboard.ngrok.com/domains" target="_blank" rel="noopener noreferrer">dashboard.ngrok.com/domains</a> (e.g. <code>your-name.ngrok-free.app</code>) and paste it above so you never have to re-add connectors after restarting VS Code.</li>
            </ol>
          </div>
        </div>

        <div id="cloudflare-section" class="ngrok-fields" style="display: ${isPublic && !isNgrok ? "block" : "none"};">
          <div class="guide-box" style="margin-top: 0;">
            <div class="guide-title">Cloudflare Quick Tunnel setup</div>
            <ol class="guide-steps">
              <li>Install <strong>cloudflared</strong>: <code>winget install --id Cloudflare.cloudflared</code> (Windows) or <code>brew install cloudflared</code> (macOS).</li>
              <li>Restart VS Code so <code>cloudflared</code> is on PATH (or set <strong>workspacemcp.cloudflared.path</strong> in Settings).</li>
              <li>Click <strong>Continue</strong> to get a temporary <code>trycloudflare.com</code> HTTPS URL (no account needed).</li>
            </ol>
          </div>
        </div>
      </div>

      <div class="nav-actions">
        ${
          data.hasCompletedSetup
            ? `<button class="secondary" data-action="goToStep" data-step="running">Cancel</button>`
            : `<button class="secondary" data-action="goToStep" data-step="welcome">Back</button>`
        }
        <button class="primary" data-action="submitConnection">Continue</button>
      </div>
    `;
  }

  private renderRunningView(data: {
    logoUri: string;
    workspaceName: string;
    mcpRunning: boolean;
    endpointUrl?: string;
    lockedProjectUrl?: string;
    localPort?: number;
    connectionMode: "public" | "local";
    publicProvider?: PublicTunnelProvider;
    projectSlug?: string;
    projectExposed?: boolean;
    hasProjectToken?: boolean;
    hubEnabled?: boolean;
    routeRootToFocusedWindow?: boolean;
    openProjects?: RegisteredWindowEntry[];
    ngrokDomain?: string;
    turboMode: boolean;
    lastEditedFile?: string;
    undoableEditCount: number;
    lastRedoableFile?: string;
    redoableEditCount: number;
    friendlyError?: FriendlyError;
    warning?: string;
    projectContext: ProjectContext;
    recentActivity: ActivityEvent[];
    connectedSessions: McpSessionSummary[];
  }): string {
    const {
      mcpRunning,
      endpointUrl,
      lockedProjectUrl,
      connectionMode,
      publicProvider,
      projectSlug,
      projectExposed = true,
      hasProjectToken,
      hubEnabled,
      openProjects = [],
      ngrokDomain,
      turboMode,
      lastEditedFile,
      undoableEditCount,
      lastRedoableFile,
      redoableEditCount,
      workspaceName,
      friendlyError,
      warning,
      projectContext,
      recentActivity,
      connectedSessions,
    } = data;
    const undoLabel = lastEditedFile
      ? `↩ Undo: ${lastEditedFile.split("/").pop() ?? lastEditedFile}${undoableEditCount > 1 ? ` (${undoableEditCount})` : ""}`
      : "↩ Undo Last Edit";
    const undoTitle = lastEditedFile
      ? `Revert last AI edit to ${lastEditedFile}`
      : "No recent AI edits to undo";
    const redoLabel = lastRedoableFile
      ? `↪ Redo: ${lastRedoableFile.split("/").pop() ?? lastRedoableFile}${redoableEditCount > 1 ? ` (${redoableEditCount})` : ""}`
      : "↪ Redo";
    const redoTitle = lastRedoableFile
      ? `Re-apply undone edit to ${lastRedoableFile}`
      : "No undone AI edits to redo";

    let statusClass = "stopped";
    let statusText = "Stopped";
    if (friendlyError) {
      statusClass = "error";
      statusText = "Error";
    } else if (mcpRunning) {
      statusClass = "running";
      statusText = "Running";
    }

    const modeLabel =
      connectionMode === "public"
        ? publicProvider === "cloudflare"
          ? "Public (Cloudflare)"
          : publicProvider === "ngrok"
            ? "Public (ngrok)"
            : "Public"
        : "Localhost";
    const displayEndpoint = endpointUrl ?? "(not running)";
    const endpointMuted = !endpointUrl;
    const pillClass =
      statusClass === "running"
        ? "status-pill--running"
        : statusClass === "error"
          ? "status-pill--error"
          : "status-pill--stopped";

    const pendingApprovals = PermissionManager.listPendingApprovals();
    const projectCount = hubEnabled ? openProjects.length : 0;

    return `
      <div class="sticky-top">
        <div class="header-row with-status">
          <div class="brand-title">
            ${brandLogoImgMarkup(data.logoUri)}
            <h1>WorkspaceMCP</h1>
          </div>
          <div class="header-actions">
            <span class="status-pill ${pillClass}" aria-live="polite" aria-label="Status: ${statusText}"><span class="status-dot ${statusClass}"></span><span class="status-text">${statusText}</span></span>
            ${
              mcpRunning
                ? `<button class="icon-btn" data-action="restart" title="Restart">↻</button>
                   <button class="icon-btn" data-action="stop" title="Stop">■</button>`
                : `<button class="primary" style="width:auto;padding:4px 10px;font-size:11px;" data-action="start">Start</button>`
            }
          </div>
        </div>
        <div class="tab-bar" role="tablist" aria-label="WorkspaceMCP sections">
          <button class="tab-btn active" role="tab" aria-selected="true" data-action="switchTab" data-tab="connect">Connect</button>
          <button class="tab-btn" role="tab" aria-selected="false" data-action="switchTab" data-tab="projects">Projects${projectCount > 0 ? `<span class="tab-badge">${projectCount}</span>` : ""}</button>
          <button class="tab-btn" role="tab" aria-selected="false" data-action="switchTab" data-tab="security">Security${pendingApprovals.length > 0 ? `<span class="tab-badge tab-badge--warn">${pendingApprovals.length}</span>` : ""}</button>
        </div>
      </div>

      ${(() => {
        if (pendingApprovals.length === 0) {
          return "";
        }
        return `
        <div class="alert alert-warn" aria-live="polite" style="margin-bottom: 10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <strong>Approvals Waiting (${pendingApprovals.length})</strong>
            <button class="primary" data-action="approveAllPending">Approve all safe edits</button>
          </div>
          ${pendingApprovals
            .map((p) => {
              const summary = formatApprovalSummary({
                who: p.client,
                operation: p.operation,
                target: p.target,
                risk: p.risk === "high" ? "High" : "Low",
              });
              return `
            <div style="padding:6px 0;border-top:1px solid rgba(255,255,255,0.1);">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <div style="min-width:0;flex:1;">
                  <div style="font-weight:600;">${escapeHtml(summary.headline)}</div>
                  <div style="font-size:11px;opacity:0.8;">If denied: ${escapeHtml(summary.ifDenied)}</div>
                  <details style="margin-top:4px;">
                    <summary style="font-size:11px;cursor:pointer;">Full target</summary>
                    <div class="mono" style="font-size:11px;word-break:break-all;margin-top:2px;">${escapeHtml(p.target)}</div>
                  </details>
                </div>
                <div style="display:flex;gap:6px;flex-shrink:0;">
                  <button class="primary" data-action="resolveApproval" data-id="${escapeHtml(p.id)}" data-decision="allow">Allow once</button>
                  <button class="secondary" data-action="resolveApproval" data-id="${escapeHtml(p.id)}" data-decision="deny">Deny</button>
                </div>
              </div>
            </div>
          `;
            })
            .join("")}
        </div>
      `;
      })()}

      ${
        friendlyError
          ? `
        <div class="alert alert-error">
          <div>${escapeHtml(friendlyError.message)}</div>
          <div class="alert-actions">
            ${
              friendlyError.type === "port"
                ? `<button class="secondary" data-action="changePort">Change Port</button>`
                : ""
            }
            ${
              friendlyError.type === "ngrok" || friendlyError.type === "cloudflare"
                ? `<button class="secondary" data-action="openSettings">Check Settings</button>`
                : ""
            }
            <button class="primary" data-action="restart">Try Again</button>
          </div>
        </div>
      `
          : ""
      }

      ${
        warning && !friendlyError
          ? `
        <div class="alert alert-warn">
          ${escapeHtml(warning)}
        </div>
      `
          : ""
      }

      <div class="tab-panel active" data-tab-panel="connect">
        <div class="mode-bar">
          <div>
            <span class="info-label">Mode:</span>
            <strong>${escapeHtml(modeLabel)}</strong>
            <span class="helper-text" style="margin:0 0 0 6px;">· ${connectedSessions.length} session${connectedSessions.length === 1 ? "" : "s"}</span>
          </div>
          <button class="secondary" style="width:auto;padding:4px 8px;font-size:11px;" data-action="goToStep" data-step="setup">Switch Mode</button>
        </div>

        <div class="endpoint-card">
          <div class="section-title">Connector URL</div>
          <div class="endpoint-box${endpointMuted ? " muted" : ""}">${escapeHtml(displayEndpoint)}</div>
          ${
            connectionMode === "public" && publicProvider === "ngrok" && !ngrokDomain?.trim()
              ? `<p class="helper-text" style="margin: -4px 0 8px 0;">💡 Want a permanent URL? Claim a free domain at <a href="https://dashboard.ngrok.com/domains" target="_blank" rel="noopener noreferrer" style="color: var(--vscode-textLink-foreground, #60a5fa);">dashboard.ngrok.com/domains</a> and set it in <strong>Switch Mode → Static Domain</strong>.</p>`
              : ""
          }
          <div class="btn-grid-2x2">
            <button class="primary" data-action="copyEndpoint" title="Copy MCP Endpoint (Gemini Web / OAuth)" ${!endpointUrl ? "disabled" : ""}>
              <span class="btn-icon" aria-hidden="true">⎘</span> Copy Endpoint
            </button>
            <button class="primary" data-action="copyAuthenticatedEndpoint" title="Required for ChatGPT &amp; Claude (includes ?access_token=...)" ${!endpointUrl ? "disabled" : ""}>
              Copy URL + Token (ChatGPT / Claude)
            </button>
            <button class="secondary" data-action="copyAuthToken" title="Copy Auth Token only (local_...)" ${!endpointUrl ? "disabled" : ""}>
              Copy Auth Token
            </button>
            <button class="secondary" data-action="copySetupPrompt" title="Copy starter prompt (contains no token)" ${!endpointUrl ? "disabled" : ""}>
              Starter Prompt
            </button>
          </div>
          <p class="helper-text" style="margin: 8px 0 0 0;"><strong>ChatGPT &amp; Claude:</strong> must use <strong>Copy URL + Token</strong>; if prompted again for a token, paste <strong>Copy Auth Token</strong>.</p>
        </div>

        <div class="endpoint-card">
          <div class="section-title">Connect AI Client</div>
          <button class="primary" style="width:100%;margin-bottom:8px;" data-action="setupWizard">
            Connect an AI client… (guided)
          </button>
          <select id="clientSelect" class="client-select" aria-label="Select AI client">
            <option value="gemini-web">Auth Token</option>
            <option value="claude-web">Claude / ChatGPT / Grok (Web)</option>
            <option value="gemini-cli">Gemini</option>
            <option value="claude-code">Claude Code (.mcp.json)</option>
            <option value="cursor">Cursor (.cursor/mcp.json)</option>
            <option value="vscode">VS Code (.vscode/mcp.json)</option>
            <option value="codex">Codex (~/.codex/config.toml)</option>
            <option value="kimi">Kimi (Web &amp; CLI)</option>
          </select>

          <div class="client-pane active" data-client-pane="gemini-web">
            <button class="primary" style="width:100%;margin-bottom:8px;" data-action="copyAuthToken" ${!endpointUrl ? "disabled" : ""}>Copy Auth Token</button>
            <p class="helper-text" style="margin:0;">Requires <strong>Public</strong> mode. In Gemini: <em>Connectors → + Custom</em> → paste <strong>Copy Endpoint</strong>, leave Client ID &amp; Secret empty → <strong>Next</strong> → paste <strong>Auth Token</strong>.</p>
          </div>

          <div class="client-pane" data-client-pane="claude-web">
            <button class="primary" style="width:100%;margin-bottom:8px;" data-action="copyAuthenticatedEndpoint" ${!endpointUrl ? "disabled" : ""}>Copy URL + Token (Required)</button>
            <p class="helper-text" style="margin:0;">Requires <strong>Public</strong> mode. ChatGPT &amp; Claude must use <strong>Copy URL + Token</strong> (with <code>?access_token=local_…</code>). If ChatGPT asks for the token again, paste <strong>Copy Auth Token</strong>.</p>
          </div>

          <div class="client-pane" data-client-pane="gemini-cli">
            <button class="primary" style="width:100%;margin-bottom:8px;" data-action="copyGeminiConfig" ${!endpointUrl ? "disabled" : ""}>Copy Gemini CLI Config</button>
            <p class="helper-text" style="margin:0;">Paste into <code>~/.gemini/settings.json</code> (works with Localhost or Public).</p>
          </div>

          <div class="client-pane" data-client-pane="claude-code">
            <button class="primary" style="width:100%;margin-bottom:8px;" data-action="copyClaudeCodeConfig" ${!endpointUrl ? "disabled" : ""}>Copy .mcp.json</button>
            <p class="helper-text" style="margin:0;">Paste into <code>.mcp.json</code> in your workspace root.</p>
          </div>

          <div class="client-pane" data-client-pane="cursor">
            <button class="primary" style="width:100%;margin-bottom:8px;" data-action="copyCursorConfig" ${!endpointUrl ? "disabled" : ""}>Copy .cursor/mcp.json</button>
            <p class="helper-text" style="margin:0;">Paste into <code>.cursor/mcp.json</code> in your workspace.</p>
          </div>

          <div class="client-pane" data-client-pane="vscode">
            <button class="primary" style="width:100%;margin-bottom:8px;" data-action="copyVsCodeConfig" ${!endpointUrl ? "disabled" : ""}>Copy .vscode/mcp.json</button>
            <p class="helper-text" style="margin:0;">Paste into <code>.vscode/mcp.json</code> in your workspace.</p>
          </div>

          <div class="client-pane" data-client-pane="codex">
            <button class="primary" style="width:100%;margin-bottom:8px;" data-action="copyCodexConfig" ${!endpointUrl ? "disabled" : ""}>Copy config.toml</button>
            <p class="helper-text" style="margin:0;">Paste into <code>~/.codex/config.toml</code>.</p>
          </div>

          <div class="client-pane" data-client-pane="kimi">
            <div class="btn-grid-2x2" style="margin-bottom:8px;">
              <button class="primary" data-action="exportKimiPlugin" ${!endpointUrl ? "disabled" : ""}>Kimi Plugin (.kplugin)</button>
              <button class="secondary" data-action="copyKimiConfig" ${!endpointUrl ? "disabled" : ""}>Kimi CLI (mcp.json)</button>
            </div>
            <p class="helper-text" style="margin:0;">Upload <code>.kplugin</code> to Kimi Web, or paste <code>mcp.json</code> into <code>~/.kimi/mcp.json</code>.</p>
          </div>
        </div>

        <details class="compact-details">
          <summary>AI Handoff &amp; Shared Context</summary>
          <p class="helper-text" style="margin: 6px 0 8px 0;">
            ${escapeHtml(projectContext.activeTask?.trim() || projectContext.currentObjective?.trim() || "No active task set")} · ${projectContext.recentFiles?.length ?? 0} file(s) · ${projectContext.todos.length} TODO(s)
          </p>
          <div class="btn-grid-2x2">
            <button class="primary" data-action="copyHandoffPrompt">Copy Handoff</button>
            <button class="secondary" data-action="openContext">Edit Context</button>
          </div>
        </details>
      </div>

      <div class="tab-panel" data-tab-panel="projects">
        <div class="info-list">
          <div class="info-item">
            <span class="info-label">Workspace</span>
            <span class="info-value mono">${escapeHtml(workspaceName)}</span>
          </div>
          ${
            hubEnabled && projectSlug
              ? `<div class="info-item">
            <span class="info-label">Project Route</span>
            <span class="info-value mono">/p/${escapeHtml(projectSlug)}/mcp</span>
          </div>`
              : ""
          }
          <div class="info-item">
            <span class="info-label">Sessions</span>
            <span class="info-value">${connectedSessions.length} active</span>
          </div>
        </div>

        ${
          hubEnabled && projectSlug
            ? `<div class="endpoint-card">
                <div class="section-title">Hub Controls</div>
                <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
                  <span class="helper-text" style="margin:0;"><code>${escapeHtml(projectSlug)}</code> (${projectExposed ? "exposed" : "hidden"})</span>
                  <button class="secondary" style="width:auto;padding:4px 8px;font-size:11px;" data-action="toggleProjectExposure">${projectExposed ? "Hide from Hub" : "Expose to Hub"}</button>
                  <button class="secondary" style="width:auto;padding:4px 8px;font-size:11px;" data-action="openWorktree">+ Worktree</button>
                </div>
              </div>`
            : ""
        }

        ${
          hubEnabled && openProjects.length > 0
            ? `<div class="endpoint-card">
                <div class="section-title">Open Projects (${openProjects.length})</div>
                ${openProjects
                  .map(
                    (p) =>
                      `<div style="display:flex; justify-content:space-between; align-items:center; font-size:12px; padding:3px 0;">
                        <span>${p.exposed ? "🟢" : "⚪"} <strong>${escapeHtml(p.name)}</strong> <code style="opacity:0.8;">${escapeHtml(p.slug)}</code>${p.branch ? ` <span style="opacity:0.7;">(${escapeHtml(p.branch)}${p.dirty ? "*" : ""})</span>` : ""}</span>
                      </div>`,
                  )
                  .join("")}
              </div>`
            : ""
        }

        ${
          lockedProjectUrl
            ? `<details class="compact-details">
                <summary>Locked Project URL</summary>
                <div class="endpoint-box muted" style="margin-top:8px; font-size:11px; margin-bottom:0;">${escapeHtml(lockedProjectUrl)}</div>
              </details>`
            : ""
        }

        <div class="btn-grid-2x2">
          <button class="secondary" data-action="copyAgentInstructions">Agent Instructions</button>
          <button class="secondary" data-action="continueInAnotherChat">Continue in Chat</button>
        </div>
      </div>

      <div class="tab-panel" data-tab-panel="security">
        <div class="endpoint-card">
          <div class="header-row" style="margin-bottom:8px;">
            <div class="section-title" style="margin:0;">Approvals &amp; Autonomy</div>
            <span class="info-value">${turboMode ? `<span class="turbo-pill-on">Turbo ON</span>` : `<span class="turbo-pill-off">Prompts Active</span>`}</span>
          </div>
          <div class="btn-grid-2x2">
            <button class="${turboMode ? "primary" : "secondary"}" data-action="toggleTurboMode">Turbo Mode: ${turboMode ? "ON" : "OFF"}</button>
            <button class="secondary" data-action="openPermissions">Permissions</button>
            <button class="secondary" data-action="viewAuditLog">Audit Log</button>
            <button class="secondary" data-action="openSettings">Settings</button>
          </div>
        </div>

        <div class="endpoint-card">
          <div class="section-title">Safety Net</div>
          <div class="btn-grid-2x2">
            <button class="secondary" data-action="undoLastEdit" title="${escapeHtml(undoTitle)}" ${!lastEditedFile ? "disabled" : ""}>${escapeHtml(undoLabel)}</button>
            <button class="secondary" data-action="redoLastEdit" title="${escapeHtml(redoTitle)}" ${!lastRedoableFile ? "disabled" : ""}>${escapeHtml(redoLabel)}</button>
            <button class="secondary" data-action="showFileHistory">File History</button>
            <button class="secondary" data-action="createCheckpointUi">Create Checkpoint</button>
            <button class="secondary" data-action="restoreCheckpointUi">Restore Checkpoint</button>
            <button class="secondary" data-action="testConnection">Test Connection</button>
          </div>
        </div>

        <div class="endpoint-card">
          <div class="section-title">Client &amp; Project Tokens</div>
          <button class="primary" style="width:100%;margin-bottom:8px;" data-action="manageTokens">
            Manage client tokens…
          </button>
          <div class="btn-grid-2x2">
            <button class="secondary" data-action="rotateProjectToken" ${!endpointUrl ? "disabled" : ""}>${hasProjectToken ? "Rotate Project Token" : "Project Token"}</button>
          </div>
        </div>

        <div class="endpoint-card">
          <div class="header-row" style="margin-bottom: 6px;">
            <div class="section-title" style="margin: 0;">Live Activity (${recentActivity.length})</div>
            ${
              recentActivity.length > 0
                ? `<button class="secondary" style="width:auto; padding: 3px 8px; font-size: 11px;" data-action="clearActivity">Clear</button>`
                : ""
            }
          </div>
          ${
            recentActivity.length === 0
              ? `<p class="helper-text" style="margin: 0;">No tool calls yet in this session.</p>`
              : `<ul class="guide-steps" style="margin: 0; padding-left: 16px;">
                  ${recentActivity
                    .slice(0, 6)
                    .map(
                      (ev) =>
                        `<li><code>${escapeHtml(ev.tool)}</code> · <strong>${escapeHtml(ev.status)}</strong> <span class="helper-text">(${escapeHtml(ev.client)}, ${ev.durationMs}ms${ev.path ? `, ${escapeHtml(ev.path)}` : ""})</span></li>`,
                    )
                    .join("")}
                </ul>`
          }
        </div>
      </div>
    `;
  }

  private renderContextView(projectContext: ProjectContext): string {
    const status = projectContext.taskStatus ?? "in_progress";
    const todosText = projectContext.todos.join("\n");
    const recentFiles = projectContext.recentFiles ?? [];

    return `
      <div class="header-row">
        <button class="secondary" style="padding: 6px 10px; font-size: 12px;" data-action="goToStep" data-step="running">← Back</button>
        <h1 style="font-size: 16px; margin: 0;">Shared Project Context</h1>
      </div>
      <p class="helper-text" style="margin: 8px 0 12px 0;">
        Persisted per workspace across Claude, Grok, Gemini, and ChatGPT. Agents read this via <code>get_project_context</code> or you can copy a handoff prompt in 1 click.
      </p>

      <div class="endpoint-card">
        <label class="field-label" for="ctxSummary">Project Summary</label>
        <textarea id="ctxSummary" rows="2" style="width: 100%; box-sizing: border-box; margin-bottom: 10px;" placeholder="Brief overview of what this project is...">${escapeHtml(projectContext.projectSummary ?? "")}</textarea>

        <label class="field-label" for="ctxObjective">Current Objective</label>
        <input id="ctxObjective" type="text" style="width: 100%; box-sizing: border-box; margin-bottom: 10px;" value="${escapeHtml(projectContext.currentObjective ?? "")}" placeholder="e.g. Implement OAuth + refresh flow" />

        <label class="field-label" for="ctxActiveTask">Active Task</label>
        <input id="ctxActiveTask" type="text" style="width: 100%; box-sizing: border-box; margin-bottom: 10px;" value="${escapeHtml(projectContext.activeTask ?? "")}" placeholder="e.g. Wire token refresh in auth middleware" />

        <label class="field-label" for="ctxStatus">Task Status</label>
        <select id="ctxStatus" style="width: 100%; box-sizing: border-box; margin-bottom: 10px;">
          <option value="pending" ${status === "pending" ? "selected" : ""}>pending</option>
          <option value="in_progress" ${status === "in_progress" ? "selected" : ""}>in_progress</option>
          <option value="done" ${status === "done" ? "selected" : ""}>done</option>
        </select>

        <label class="field-label" for="ctxTodos">Remaining TODOs (one per line)</label>
        <textarea id="ctxTodos" rows="3" style="width: 100%; box-sizing: border-box; margin-bottom: 10px;" placeholder="Add unit tests&#10;Update README">${escapeHtml(todosText)}</textarea>

        <label class="field-label" for="ctxConventions">Conventions / Notes</label>
        <textarea id="ctxConventions" rows="2" style="width: 100%; box-sizing: border-box; margin-bottom: 12px;" placeholder="Code style, test commands, architectural rules...">${escapeHtml(projectContext.conventions ?? "")}</textarea>

        <div class="btn-grid-2x2">
          <button class="primary" data-action="saveProjectContext">
            Save Context
          </button>
          <button class="secondary" data-action="copyHandoffPrompt">
             Copy Handoff Prompt
          </button>
        </div>
        <div style="margin-top: 8px;">
          <button class="secondary" style="width: 100%;" data-action="clearProjectContext">Clear Context</button>
        </div>
      </div>

      ${
        recentFiles.length > 0
          ? `
        <div class="endpoint-card">
          <div class="section-title">Recently Touched Files (${recentFiles.length})</div>
          <ul class="guide-steps" style="margin-top: 4px;">
            ${recentFiles
              .slice(0, 8)
              .map(
                (f) =>
                  `<li><code>${escapeHtml(f.path)}</code> <span class="helper-text">(${escapeHtml(f.tool)}${f.updatedBy ? ` · ${escapeHtml(f.updatedBy)}` : ""})</span></li>`,
              )
              .join("")}
          </ul>
        </div>
      `
          : ""
      }
    `;
  }

  dispose(): void {
    if (this.renderDebounceTimer) {
      clearTimeout(this.renderDebounceTimer);
      this.renderDebounceTimer = undefined;
    }
    this.permissionStoreSub?.dispose();
    this.editHistorySub?.dispose();
    this.activitySub?.dispose();
    this.panel?.dispose();
    this.panel = undefined;
  }
}

function maskSecretPreview(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 8) {
    return "••••";
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
