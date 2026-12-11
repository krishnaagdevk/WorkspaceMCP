import * as vscode from "vscode";
import { usageLevel, type ClientUsage, type UsageMeter } from "../audit/usageMeter.js";

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

function budgets(): { context: number; calls: number } {
  const cfg = vscode.workspace.getConfiguration("workspacemcp");
  return {
    context: cfg.get<number>("usage.contextTokenBudget", 0),
    calls: cfg.get<number>("usage.dailyCallBudget", 0),
  };
}

/** Status bar quota meter + quick pick, fed by UsageMeter. */
export class UsageStatus implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly sub: { dispose(): void };
  private readonly warned = new Set<string>();

  constructor(private readonly meter: UsageMeter) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 97);
    this.item.command = "workspacemcp.showUsage";
    this.sub = meter.onDidChange(() => this.render());
    this.render();
  }

  private render(): void {
    const rows = this.meter.snapshot();
    if (rows.length === 0) {
      this.item.hide();
      return;
    }
    const b = budgets();
    const calls = rows.reduce((n, r) => n + r.callsToday, 0);
    const tokens = rows.reduce((n, r) => n + r.tokensToday, 0);
    let worst: "ok" | "warn" | "over" = "ok";
    for (const r of rows) {
      const levels = [usageLevel(r.sessionTokens, b.context), usageLevel(r.callsToday, b.calls)];
      if (levels.includes("over")) {
        worst = "over";
      } else if (levels.includes("warn") && worst === "ok") {
        worst = "warn";
      }
      this.maybeWarn(r, b);
    }
    this.item.text = `$(pulse) ${calls} calls · ~${fmtTokens(tokens)} tok`;
    this.item.backgroundColor =
      worst === "ok"
        ? undefined
        : new vscode.ThemeColor(
            worst === "over" ? "statusBarItem.errorBackground" : "statusBarItem.warningBackground",
          );
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown("**WorkspaceMCP usage today**\n\n");
    for (const r of rows) {
      md.appendMarkdown(
        `- ${r.client}: ${r.callsToday} calls, ~${fmtTokens(r.tokensToday)} tok (this chat: ${r.sessionCalls} calls, ~${fmtTokens(r.sessionTokens)} tok)\n`,
      );
    }
    md.appendMarkdown("\nClick for details. Token counts are estimates of tool output only.");
    this.item.tooltip = md;
    this.item.show();
  }

  private maybeWarn(r: ClientUsage, b: { context: number; calls: number }): void {
    const ctxLevel = usageLevel(r.sessionTokens, b.context);
    if (ctxLevel !== "ok") {
      const key = `${r.client}|${r.sessionId}|ctx|${ctxLevel}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        void vscode.window
          .showWarningMessage(
            `${r.client}: this chat has received ~${fmtTokens(r.sessionTokens)} tokens of tool output (budget ${fmtTokens(b.context)}). Long chats hit free-tier limits; save progress and continue in a fresh chat.`,
            "Copy handoff prompt",
          )
          .then((choice) => {
            if (choice) {
              void vscode.commands.executeCommand("workspacemcp.copyHandoffPrompt");
            }
          });
      }
    }
    const callLevel = usageLevel(r.callsToday, b.calls);
    if (callLevel !== "ok") {
      const key = `${r.client}|${new Date().toDateString()}|calls|${callLevel}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        void vscode.window.showWarningMessage(
          `${r.client}: ${r.callsToday} tool calls today (daily budget ${b.calls}).`,
        );
      }
    }
  }

  async show(): Promise<void> {
    const rows = this.meter.snapshot();
    if (rows.length === 0) {
      vscode.window.showInformationMessage("No tool calls yet in this VS Code session.");
      return;
    }
    const b = budgets();
    const resetLabel = "$(trash) Reset counters";
    const picked = await vscode.window.showQuickPick(
      [
        ...rows.map((r) => ({
          label: r.client,
          description: `${r.callsToday} calls today · ~${fmtTokens(r.tokensToday)} tok`,
          detail: `This chat: ${r.sessionCalls} calls, ~${fmtTokens(r.sessionTokens)} tok${
            b.context > 0
              ? ` of ${fmtTokens(b.context)} budget (${Math.round((100 * r.sessionTokens) / b.context)}%)`
              : ""
          }`,
        })),
        { label: resetLabel, description: "", detail: "Clear all counters" },
      ],
      {
        title: "WorkspaceMCP usage (estimates of tool output sent to each client)",
        placeHolder:
          b.context > 0 || b.calls > 0
            ? "Budgets from workspacemcp.usage.*"
            : "Set workspacemcp.usage.contextTokenBudget to get warnings",
      },
    );
    if (picked?.label === resetLabel) {
      this.meter.reset();
      this.warned.clear();
    }
  }

  dispose(): void {
    this.sub.dispose();
    this.item.dispose();
  }
}
