import * as path from "node:path";
import * as vscode from "vscode";
import {
  formatProblemsForChat,
  formatTerminalForChat,
  type ShareDiagnostic,
} from "./shareFormat.js";

const CHATS: Array<{ label: string; url: string }> = [
  { label: "Open ChatGPT", url: "https://chatgpt.com/" },
  { label: "Open Gemini", url: "https://gemini.google.com/app" },
  { label: "Open Claude", url: "https://claude.ai/new" },
];

async function copyAndOffer(text: string, what: string): Promise<void> {
  await vscode.env.clipboard.writeText(text);
  const pick = await vscode.window.showInformationMessage(
    `${what} copied. Paste it into your Gemini / ChatGPT chat.`,
    ...CHATS.map((c) => c.label),
  );
  const chat = CHATS.find((c) => c.label === pick);
  if (chat) {
    await vscode.env.openExternal(vscode.Uri.parse(chat.url));
  }
}

function severityOf(s: vscode.DiagnosticSeverity): ShareDiagnostic["severity"] {
  switch (s) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "info";
    default:
      return "hint";
  }
}

async function snippetFor(uri: vscode.Uri, line: number): Promise<string | undefined> {
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    return doc.lineAt(Math.min(line, doc.lineCount - 1)).text;
  } catch {
    return undefined;
  }
}

/** Send VS Code Problems panel entries to the clipboard, formatted for a chat. */
export async function sendProblemsToChat(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  const scopePick = await vscode.window.showQuickPick(
    [
      { label: "Errors only (whole workspace)", errorsOnly: true, activeOnly: false },
      { label: "Errors + warnings (whole workspace)", errorsOnly: false, activeOnly: false },
      ...(activeUri ? [{ label: "Current file only", errorsOnly: false, activeOnly: true }] : []),
    ],
    { placeHolder: "Which problems should I send?" },
  );
  if (!scopePick) {
    return;
  }

  const items: ShareDiagnostic[] = [];
  for (const [uri, diags] of vscode.languages.getDiagnostics()) {
    if (uri.scheme !== "file") continue;
    if (scopePick.activeOnly && uri.toString() !== activeUri?.toString()) continue;
    const folder = folders.find((f) => uri.fsPath.startsWith(f.uri.fsPath));
    if (!scopePick.activeOnly && folders.length > 0 && !folder) continue;
    const rel = folder ? path.relative(folder.uri.fsPath, uri.fsPath) : uri.fsPath;
    for (const d of diags) {
      const sev = severityOf(d.severity);
      if (sev === "info" || sev === "hint") continue;
      if (scopePick.errorsOnly && sev !== "error") continue;
      const code =
        typeof d.code === "object" && d.code !== null ? String(d.code.value) : d.code?.toString();
      items.push({
        file: rel.replace(/\\/g, "/"),
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        severity: sev,
        message: d.message,
        source: d.source,
        code,
        snippet: items.length < 100 ? await snippetFor(uri, d.range.start.line) : undefined,
      });
    }
  }

  if (items.length === 0) {
    vscode.window.showInformationMessage("No problems found. Nothing to send.");
    return;
  }
  await copyAndOffer(formatProblemsForChat(items), `${items.length} problem(s)`);
}

/** Copy the active terminal's visible+scrollback text, cleaned, formatted for a chat. */
export async function sendTerminalToChat(): Promise<void> {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showWarningMessage("No active terminal. Open a terminal first.");
    return;
  }
  const previousClipboard = await vscode.env.clipboard.readText();
  let raw = "";
  try {
    terminal.show(false);
    await vscode.commands.executeCommand("workbench.action.terminal.selectAll");
    await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
    await vscode.commands.executeCommand("workbench.action.terminal.clearSelection");
    raw = await vscode.env.clipboard.readText();
  } finally {
    if (!raw || raw === previousClipboard) {
      await vscode.env.clipboard.writeText(previousClipboard);
    }
  }
  if (!raw.trim() || raw === previousClipboard) {
    vscode.window.showWarningMessage("Could not read terminal output (terminal looks empty).");
    return;
  }
  const cwd = terminal.shellIntegration?.cwd?.fsPath;
  await copyAndOffer(
    formatTerminalForChat(raw, { terminalName: terminal.name, cwd }),
    "Terminal output",
  );
}
