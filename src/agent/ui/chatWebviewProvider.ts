import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { AppServices } from "../../core/appServices.js";
import type { Logger } from "../../logger.js";
import type { AgentProviderId } from "../createProvider.js";
import { ChatViewStateController } from "./chatViewController.js";

export class AgentChatWebviewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private readonly controller = new ChatViewStateController();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly services: AppServices,
    private readonly log: Logger,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.buildHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg: { type: string; text?: string }) => {
      if (msg.type === "send" && msg.text?.trim()) {
        void this.handleUserPrompt(msg.text.trim());
      } else if (msg.type === "stop") {
        this.controller.cancelRun();
        this.postState();
      } else if (msg.type === "restoreCheckpoint") {
        void this.handleRestoreCheckpoint();
      } else if (msg.type === "setKey") {
        void vscode.commands.executeCommand("workspacemcp.setAgentApiKey");
      }
    });
    this.postState();
  }

  private postState(): void {
    void this.view?.webview.postMessage({ type: "state", state: this.controller.state });
  }

  private async handleRestoreCheckpoint(): Promise<void> {
    const id = this.controller.state.checkpointId;
    if (!id || !this.services.workspace) {
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Restore workspace to checkpoint ${id}?`,
      { modal: true },
      "Restore",
    );
    if (confirm !== "Restore") {
      return;
    }
    const { restoreCheckpoint } = await import("../../git/checkpoint.js");
    await restoreCheckpoint(this.services.workspace.primary.root, id);
    vscode.window.showInformationMessage(`Restored checkpoint ${id}.`);
  }

  private async handleUserPrompt(task: string): Promise<void> {
    if (!this.services.workspace) {
      this.controller.failRun("Open a workspace folder first.");
      this.postState();
      return;
    }

    const cfg = vscode.workspace.getConfiguration("workspacemcp");
    const providerId = cfg.get<AgentProviderId>("agent.provider", "gemini");
    const model = cfg.get<string>("agent.model", "");
    const baseUrl = cfg.get<string>("agent.baseUrl", "");
    const maxIterations = cfg.get<number>("agent.maxIterations", 40);
    const contextWindowTokens = cfg.get<number>("agent.contextWindow", 128_000);
    const toolProfile = cfg.get<"lite" | "core" | "full">("toolProfile", "core");

    const [
      { AGENT_SECRET_KEYS, createAgentProvider },
      { createCheckpoint },
      { PermissionManager },
      { McpToolBridge },
      { buildAgentSystemPrompt, loadProjectInstructions },
      { runAgent },
    ] = await Promise.all([
      import("../createProvider.js"),
      import("../../git/checkpoint.js"),
      import("../../security/permissionManager.js"),
      import("../toolBridge.js"),
      import("../systemPrompt.js"),
      import("../agentLoop.js"),
    ]);

    const apiKey = (await this.context.secrets.get(AGENT_SECRET_KEYS[providerId])) ?? "";
    if (!apiKey && providerId !== "openai-compatible") {
      this.controller.failRun(
        `No API key set for ${providerId}. Run "WorkspaceMCP: Set Agent API Key".`,
      );
      this.postState();
      return;
    }

    let checkpointId: string | undefined;
    try {
      const ckpt = await createCheckpoint(this.services.workspace.primary.root, "agent-run");
      checkpointId = ckpt.id;
    } catch {
      // non-git workspace or no commits yet
    }

    const signal = this.controller.startRun(task, checkpointId);
    this.postState();

    const permissions = new PermissionManager(
      this.log,
      () => "WorkspaceMCP Agent",
      this.services.toolPermissions,
      this.services.sessionApprovals,
    );
    const bridge = new McpToolBridge(
      {
        services: this.services,
        workspace: this.services.workspace,
        log: this.log,
        permissions,
      },
      toolProfile,
    );

    try {
      const [instructions, gitBranch, gitStatus] = await Promise.all([
        loadProjectInstructions(this.services.workspace.primary.root),
        this.services.git?.branch().catch(() => undefined),
        this.services.git?.status().catch(() => undefined),
      ]);
      const systemPrompt = buildAgentSystemPrompt({
        projectInstructions: instructions,
        gitBranch,
        gitStatus,
      });

      const provider = createAgentProvider({
        provider: providerId,
        apiKey,
        model: model || undefined,
        baseUrl: baseUrl || undefined,
      });

      await runAgent({
        provider,
        tools: bridge,
        task,
        systemPrompt,
        signal,
        limits: { maxIterations, contextWindowTokens },
        onEvent: (ev) => {
          this.controller.applyEvent(ev);
          this.postState();
        },
      });
    } catch (err) {
      this.controller.failRun(err instanceof Error ? err.message : String(err));
      this.postState();
    } finally {
      await bridge.close();
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("hex");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 8px; margin: 0; display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; }
    .bar { display: flex; justify-content: space-between; align-items: center; font-size: 11px; padding-bottom: 6px; border-bottom: 1px solid var(--vscode-panel-border); gap: 6px; }
    .messages { flex: 1; overflow-y: auto; padding: 8px 0; display: flex; flex-direction: column; gap: 8px; }
    .turn { padding: 8px; border-radius: 6px; background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); white-space: pre-wrap; font-size: 12px; }
    .turn.user { border-left: 3px solid var(--vscode-button-background); }
    details.tool { margin-top: 6px; font-size: 11px; opacity: 0.9; }
    .banner { padding: 6px 8px; margin: 4px 0; border-radius: 4px; background: var(--vscode-inputValidation-warningBackground); font-size: 11px; }
    .err { padding: 6px 8px; margin: 4px 0; border-radius: 4px; background: var(--vscode-inputValidation-errorBackground); font-size: 11px; }
    .composer { display: flex; gap: 6px; padding-top: 6px; border-top: 1px solid var(--vscode-panel-border); }
    textarea { flex: 1; resize: none; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 6px; font-family: inherit; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 10px; cursor: pointer; border-radius: 3px; }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  </style>
</head>
<body>
  <div class="bar">
    <span id="tokens">Tokens: 0 in / 0 out</span>
    <div style="display:flex;gap:4px;">
      <button id="ckptBtn" class="secondary" style="display:none;">Restore Checkpoint</button>
      <button id="keyBtn" class="secondary">API Key</button>
      <button id="stopBtn" class="secondary" style="display:none;">Stop</button>
    </div>
  </div>
  <div id="rateLimit" class="banner" style="display:none;"></div>
  <div id="errorBox" class="err" style="display:none;"></div>
  <div id="messages" class="messages"></div>
  <div class="composer">
    <textarea id="input" rows="2" placeholder="Ask WorkspaceMCP Agent..."></textarea>
    <button id="sendBtn">Send</button>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const msgsEl = document.getElementById('messages');
    const tokensEl = document.getElementById('tokens');
    const rateEl = document.getElementById('rateLimit');
    const errEl = document.getElementById('errorBox');
    const stopBtn = document.getElementById('stopBtn');
    const ckptBtn = document.getElementById('ckptBtn');
    const inputEl = document.getElementById('input');

    document.getElementById('sendBtn').addEventListener('click', () => {
      const text = inputEl.value.trim();
      if (!text) return;
      inputEl.value = '';
      vscode.postMessage({ type: 'send', text });
    });
    stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
    ckptBtn.addEventListener('click', () => vscode.postMessage({ type: 'restoreCheckpoint' }));
    document.getElementById('keyBtn').addEventListener('click', () => vscode.postMessage({ type: 'setKey' }));

    window.addEventListener('message', (event) => {
      if (event.data?.type !== 'state') return;
      const s = event.data.state;
      tokensEl.textContent = 'Tokens: ' + s.totalUsage.inputTokens + ' in / ' + s.totalUsage.outputTokens + ' out';
      stopBtn.style.display = s.running ? 'inline-block' : 'none';
      ckptBtn.style.display = s.checkpointId ? 'inline-block' : 'none';
      rateEl.style.display = s.rateLimitMessage ? 'block' : 'none';
      rateEl.textContent = s.rateLimitMessage || '';
      errEl.style.display = s.error ? 'block' : 'none';
      errEl.textContent = s.error || '';

      msgsEl.textContent = '';
      for (const t of s.turns) {
        const div = document.createElement('div');
        div.className = 'turn ' + t.role;
        div.textContent = t.text || (t.role === 'assistant' ? '...' : '');
        for (const tc of t.toolCalls) {
          const det = document.createElement('details');
          det.className = 'tool';
          const sum = document.createElement('summary');
          sum.textContent = tc.name + (tc.durationMs !== undefined ? ' (' + tc.durationMs + 'ms)' : ' (running...)');
          det.appendChild(sum);
          const pre = document.createElement('div');
          pre.textContent = 'Args: ' + tc.argsSummary + (tc.resultSummary ? '\\nResult: ' + tc.resultSummary : '');
          det.appendChild(pre);
          div.appendChild(det);
        }
        msgsEl.appendChild(div);
      }
      msgsEl.scrollTop = msgsEl.scrollHeight;
    });
  </script>
</body>
</html>`;
  }
}
