import * as path from "node:path";
import * as vscode from "vscode";
import type { AppServices } from "../../core/appServices.js";
import { contentSha256 } from "../../filesystem/contentHash.js";
import { computeNetChanges, type NetFileChange } from "../sessionReview.js";
import {
  buildRevisionUriString,
  computeAiEditedLineRanges,
  computeLineDiffStatsAndHunks,
  formatUnifiedPatch,
  revertHunkThreeWay,
  type FileHunk,
  type FileRevision,
} from "../fileHistory.js";

const REVIEW_BASELINE_KEY = "workspacemcp.review.baselineSeq";

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) {
    return `${diffSec}s ago`;
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return `${mins}m ago`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  return `${Math.floor(hours / 24)}d ago`;
}

type HistoryTreeNode =
  | { kind: "file"; path: string; count: number }
  | { kind: "revision"; revision: FileRevision }
  | { kind: "hunk"; revision: FileRevision; hunk: FileHunk; hunkIndex: number };

export class FileHistoryController implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly treeEmitter = new vscode.EventEmitter<HistoryTreeNode | undefined>();
  private readonly codeLensEmitter = new vscode.EventEmitter<void>();
  private readonly statusItem: vscode.StatusBarItem;
  private readonly decorationType: vscode.TextEditorDecorationType;
  private readonly userSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private decorationTimer: ReturnType<typeof setTimeout> | undefined;
  private allFilesMode = false;
  private storeSubscription: { dispose(): void } | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly services: AppServices,
  ) {
    this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
    this.statusItem.command = "workspacemcp.history.showForFile";

    this.decorationType = vscode.window.createTextEditorDecorationType({
      isWholeLine: false,
      gutterIconSize: "contain",
      overviewRulerColor: new vscode.ThemeColor("workspacemcp.aiEditedLine"),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      borderWidth: "0 0 0 3px",
      borderStyle: "solid",
      borderColor: new vscode.ThemeColor("workspacemcp.aiEditedLine"),
    });

    this.registerContentProvider();
    this.registerTreeView();
    this.registerCodeLens();
    this.registerEditorListeners();
    this.disposables.push(
      this.statusItem,
      this.decorationType,
      this.treeEmitter,
      this.codeLensEmitter,
    );
    this.bindStore();
    void this.refreshActiveEditorUi();
  }

  bindStore(): void {
    this.storeSubscription?.dispose();
    if (this.services.fileHistory) {
      this.storeSubscription = this.services.fileHistory.onDidChange(() => {
        this.treeEmitter.fire(undefined);
        this.codeLensEmitter.fire();
        void this.refreshActiveEditorUi();
      });
    }
  }

  private registerContentProvider(): void {
    const provider: vscode.TextDocumentContentProvider = {
      provideTextDocumentContent: async (uri: vscode.Uri): Promise<string> => {
        const params = new URLSearchParams(uri.query);
        const hash = params.get("hash");
        const store = this.services.fileHistory;
        if (!store || !hash || hash === "empty") {
          return "";
        }
        return (await store.readBlob(hash)) ?? "";
      },
    };
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider("workspacemcp-rev", provider),
    );
  }

  private registerTreeView(): void {
    const treeProvider: vscode.TreeDataProvider<HistoryTreeNode> = {
      onDidChangeTreeData: this.treeEmitter.event,
      getTreeItem: (node): vscode.TreeItem => {
        if (node.kind === "file") {
          const item = new vscode.TreeItem(
            path.basename(node.path),
            vscode.TreeItemCollapsibleState.Collapsed,
          );
          item.description = `${path.dirname(node.path)} (${node.count})`;
          item.iconPath = new vscode.ThemeIcon("file");
          item.contextValue = "historyFile";
          return item;
        }
        if (node.kind === "revision") {
          const r = node.revision;
          const item = new vscode.TreeItem(
            `${r.tool} +${r.stats.added} -${r.stats.removed}`,
            r.hunks.length > 0
              ? vscode.TreeItemCollapsibleState.Collapsed
              : vscode.TreeItemCollapsibleState.None,
          );
          item.description = `${r.client}, ${formatRelativeTime(r.timestamp)}`;
          item.tooltip = `${r.path}\n${r.tool} by ${r.client}\n${new Date(r.timestamp).toLocaleString()}${r.note ? `\n${r.note}` : ""}`;
          item.iconPath = new vscode.ThemeIcon(
            r.tool === "user" ? "account" : r.tool === "history-revert" ? "discard" : "sparkle",
          );
          item.contextValue =
            r.tool === "history-revert" ? "historyRevertRevision" : "historyRevision";
          item.command = {
            command: "workspacemcp.history.diffWithPrevious",
            title: "View Revision Diff",
            arguments: [node],
          };
          return item;
        }
        const h = node.hunk;
        const item = new vscode.TreeItem(
          `Hunk #${node.hunkIndex + 1} (L${h.newStart}–${h.newStart + Math.max(1, h.newLines) - 1})`,
          vscode.TreeItemCollapsibleState.None,
        );
        item.contextValue = "historyHunk";
        item.iconPath = new vscode.ThemeIcon("diff");
        item.command = {
          command: "workspacemcp.history.diffWithPrevious",
          title: "View Hunk Diff",
          arguments: [node],
        };
        return item;
      },
      getChildren: (node): HistoryTreeNode[] => {
        const store = this.services.fileHistory;
        if (!store) {
          return [];
        }
        if (!node) {
          if (this.allFilesMode) {
            return store.listTrackedFiles().map((p) => ({
              kind: "file" as const,
              path: p,
              count: store.getRevisions(p, 50).length,
            }));
          }
          const activeRel = this.getActiveRelativePath();
          if (!activeRel) {
            return [];
          }
          return store.getRevisions(activeRel, 50).map((revision) => ({
            kind: "revision" as const,
            revision,
          }));
        }
        if (node.kind === "file") {
          return store.getRevisions(node.path, 50).map((revision) => ({
            kind: "revision" as const,
            revision,
          }));
        }
        if (node.kind === "revision") {
          return node.revision.hunks.map((hunk, hunkIndex) => ({
            kind: "hunk" as const,
            revision: node.revision,
            hunk,
            hunkIndex,
          }));
        }
        return [];
      },
    };

    const view = vscode.window.createTreeView("workspacemcp.fileHistory", {
      treeDataProvider: treeProvider,
      showCollapseAll: true,
    });
    this.disposables.push(view);
  }

  private registerCodeLens(): void {
    const provider: vscode.CodeLensProvider = {
      onDidChangeCodeLenses: this.codeLensEmitter.event,
      provideCodeLenses: (document): vscode.CodeLens[] => {
        if (vscode.window.visibleTextEditors.length === 0) {
          return [];
        }
        const cfg = vscode.workspace.getConfiguration("workspacemcp");
        if (
          !cfg.get<boolean>("history.enabled", true) ||
          !cfg.get<boolean>("history.codeLens", true)
        ) {
          return [];
        }
        const rel = this.toWorkspaceRelative(document.uri);
        const store = this.services.fileHistory;
        if (!rel || !store) {
          return [];
        }
        const revs = store.getRevisions(rel, 20);
        const latestAi = revs.find((r) => r.tool !== "user");
        if (!latestAi || latestAi.hunks.length === 0) {
          return [];
        }
        const age = formatRelativeTime(latestAi.timestamp);
        const lenses: vscode.CodeLens[] = [];
        const totalEdits = revs.filter((r) => r.tool !== "user").length;

        latestAi.hunks.forEach((hunk, idx) => {
          const line = Math.min(
            Math.max(0, hunk.newStart - 1),
            Math.max(0, document.lineCount - 1),
          );
          const range = new vscode.Range(line, 0, line, 0);
          lenses.push(
            new vscode.CodeLens(range, {
              title: `AI edit (${latestAi.client}, ${age}) · View diff`,
              command: "workspacemcp.history.diffWithWorkingCopy",
              arguments: [{ kind: "revision", revision: latestAi }],
            }),
            new vscode.CodeLens(range, {
              title: "Revert hunk",
              command: "workspacemcp.history.revertHunk",
              arguments: [{ kind: "hunk", revision: latestAi, hunk, hunkIndex: idx }],
            }),
            new vscode.CodeLens(range, {
              title: `All edits (${totalEdits})`,
              command: "workspacemcp.history.showForFile",
            }),
          );
        });
        return lenses;
      },
    };
    this.disposables.push(vscode.languages.registerCodeLensProvider({ scheme: "file" }, provider));
  }

  private registerEditorListeners(): void {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.treeEmitter.fire(undefined);
        void this.refreshActiveEditorUi();
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        const active = vscode.window.activeTextEditor;
        if (active && e.document === active.document) {
          this.scheduleDecorationRefresh();
        }
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        this.handleUserSave(doc);
      }),
    );
  }

  private handleUserSave(doc: vscode.TextDocument): void {
    if (doc.uri.scheme !== "file") {
      return;
    }
    const cfg = vscode.workspace.getConfiguration("workspacemcp");
    if (
      !cfg.get<boolean>("history.enabled", true) ||
      !cfg.get<boolean>("history.trackUserSaves", true)
    ) {
      return;
    }
    const rel = this.toWorkspaceRelative(doc.uri);
    const store = this.services.fileHistory;
    if (!rel || !store || !store.hasHistory(rel)) {
      return;
    }

    const existing = this.userSaveTimers.get(rel);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.userSaveTimers.delete(rel);
      void (async () => {
        const latest = store.getRevisions(rel, 1)[0];
        const prevText = latest ? ((await store.readBlob(latest.afterHash)) ?? null) : null;
        store.recordChange({
          path: rel,
          before: prevText,
          after: doc.getText(),
          tool: "user",
          client: "VS Code",
        });
      })();
    }, 10_000);
    timer.unref?.();
    this.userSaveTimers.set(rel, timer);
  }

  private scheduleDecorationRefresh(): void {
    if (this.decorationTimer) {
      clearTimeout(this.decorationTimer);
    }
    this.decorationTimer = setTimeout(() => {
      this.decorationTimer = undefined;
      void this.refreshActiveEditorUi();
    }, 300);
  }

  async refreshActiveEditorUi(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const rel = editor ? this.toWorkspaceRelative(editor.document.uri) : undefined;
    const store = this.services.fileHistory;
    const revs = rel && store ? store.getRevisions(rel, 50) : [];
    const hasHist = revs.length > 0;

    await vscode.commands.executeCommand(
      "setContext",
      "workspacemcp.activeFileHasHistory",
      hasHist,
    );

    if (!hasHist || !rel) {
      this.statusItem.hide();
      editor?.setDecorations(this.decorationType, []);
      return;
    }

    const aiCount = revs.filter((r) => r.tool !== "user").length;
    this.statusItem.text = `$(history) ${aiCount || revs.length} AI edit${(aiCount || revs.length) === 1 ? "" : "s"}`;
    this.statusItem.tooltip = `WorkspaceMCP AI Edit History for ${rel} (${revs.length} total revisions)`;
    this.statusItem.show();

    if (!editor || vscode.window.visibleTextEditors.length === 0) {
      return;
    }
    const cfg = vscode.workspace.getConfiguration("workspacemcp");
    if (
      !cfg.get<boolean>("history.enabled", true) ||
      !cfg.get<boolean>("history.gutter", true) ||
      editor.document.lineCount > 5000
    ) {
      editor.setDecorations(this.decorationType, []);
      return;
    }

    const latestAi = revs.find((r) => r.tool !== "user");
    if (!latestAi || !latestAi.afterHash || latestAi.hunks.length === 0 || !store) {
      editor.setDecorations(this.decorationType, []);
      return;
    }

    const afterText = await store.readBlob(latestAi.afterHash);
    if (afterText === undefined) {
      editor.setDecorations(this.decorationType, []);
      return;
    }

    const ranges = computeAiEditedLineRanges(afterText, editor.document.getText(), latestAi.hunks);
    const age = formatRelativeTime(latestAi.timestamp);
    const decorations: vscode.DecorationOptions[] = ranges.map((r) => {
      const hover = new vscode.MarkdownString(
        `**${latestAi.client}** edited (\`${latestAi.tool}\`, ${age}, +${latestAi.stats.added} -${latestAi.stats.removed})\n\n` +
          `[View Diff](command:workspacemcp.history.showForFile) · ` +
          `[Revert Hunk](command:workspacemcp.history.revertLatestHunk?${encodeURIComponent(JSON.stringify([rel, r.hunkIndex]))})`,
      );
      hover.isTrusted = true;
      return {
        range: new vscode.Range(r.startLine, 0, r.endLine, 0),
        hoverMessage: hover,
      };
    });
    editor.setDecorations(this.decorationType, decorations);
  }

  toggleScope(): void {
    this.allFilesMode = !this.allFilesMode;
    this.treeEmitter.fire(undefined);
  }

  /**
   * Session-wide review: net AI change per file since the last "Accept all",
   * with per-file diff, accept-all, and revert-selected.
   */
  async reviewChanges(): Promise<void> {
    const store = this.services.fileHistory;
    if (!store) {
      vscode.window.showInformationMessage("AI edit history is not available.");
      return;
    }
    const all = store.getRevisions(undefined, Number.MAX_SAFE_INTEGER);
    const baseline = this.context.workspaceState.get<number>(REVIEW_BASELINE_KEY, 0);
    const changes = computeNetChanges(all, baseline);
    if (changes.length === 0) {
      vscode.window.showInformationMessage("No unreviewed AI changes.");
      return;
    }

    type Item = vscode.QuickPickItem & { change: NetFileChange };
    const items: Item[] = [];
    for (const c of changes) {
      let description = "binary";
      if (!c.binary) {
        const [before, after] = await Promise.all([
          store.readBlob(c.beforeHash),
          store.readBlob(c.afterHash),
        ]);
        const { stats } = computeLineDiffStatsAndHunks(before ?? "", after ?? "");
        description = `+${stats.added} \u2212${stats.removed}`;
      }
      const icon =
        c.kind === "added" ? "diff-added" : c.kind === "deleted" ? "diff-removed" : "diff-modified";
      items.push({
        label: `$(${icon}) ${c.path}`,
        description,
        detail: `${c.kind} \u00b7 ${c.revisions} edit(s) \u00b7 ${c.tools.join(", ")} \u00b7 ${c.clients.join(", ")} \u00b7 ${formatRelativeTime(c.lastTimestamp)}`,
        buttons: [{ iconPath: new vscode.ThemeIcon("diff"), tooltip: "Open diff" }],
        change: c,
      });
    }

    const acceptButton: vscode.QuickInputButton = {
      iconPath: new vscode.ThemeIcon("check-all"),
      tooltip: "Accept all (mark everything as reviewed)",
    };
    const revertButton: vscode.QuickInputButton = {
      iconPath: new vscode.ThemeIcon("discard"),
      tooltip: "Revert ticked files",
    };
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = `Review AI changes (${items.length} file${items.length === 1 ? "" : "s"})`;
    qp.placeholder = "Tick files and press the revert button, or accept all";
    qp.canSelectMany = true;
    qp.matchOnDetail = true;
    qp.items = items;
    qp.buttons = [acceptButton, revertButton];
    qp.onDidTriggerItemButton((e) => void this.diffNetChange(e.item.change));
    qp.onDidAccept(() => {
      const first = qp.activeItems[0];
      if (first && qp.selectedItems.length === 0) {
        void this.diffNetChange(first.change);
      }
    });
    qp.onDidTriggerButton(async (button) => {
      if (button === acceptButton) {
        const latest = all.reduce((m, r) => Math.max(m, r.seq), 0);
        await this.context.workspaceState.update(REVIEW_BASELINE_KEY, latest);
        qp.hide();
        vscode.window.showInformationMessage(`Marked ${changes.length} file(s) as reviewed.`);
        return;
      }
      const picked = qp.selectedItems.map((i) => i.change);
      if (picked.length === 0) {
        vscode.window.showInformationMessage("Tick at least one file to revert.");
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        `Revert ${picked.length} file(s) to their state before the AI edits? Files you changed afterwards are skipped.`,
        { modal: true },
        "Revert",
      );
      if (confirm !== "Revert") {
        return;
      }
      qp.hide();
      const result = await this.revertNetChanges(picked);
      const skippedNote = result.skipped.length
        ? ` Skipped: ${result.skipped.map((s) => `${s.path} (${s.reason})`).join("; ")}`
        : "";
      vscode.window.showInformationMessage(`Reverted ${result.reverted} file(s).${skippedNote}`);
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  private async diffNetChange(c: NetFileChange): Promise<void> {
    const store = this.services.fileHistory;
    if (!store) {
      return;
    }
    const beforeUri = vscode.Uri.parse(
      buildRevisionUriString(store.projectId, c.beforeHash, `${c.path} (before AI)`),
    );
    const abs = this.toWorkspaceAbsolute(c.path);
    const rightUri =
      c.afterHash !== null && abs
        ? vscode.Uri.file(abs)
        : vscode.Uri.parse(buildRevisionUriString(store.projectId, null, `${c.path} (deleted)`));
    await vscode.commands.executeCommand(
      "vscode.diff",
      beforeUri,
      rightUri,
      `${path.basename(c.path)}: before AI \u2194 now`,
    );
  }

  private async revertNetChanges(
    changes: NetFileChange[],
  ): Promise<{ reverted: number; skipped: Array<{ path: string; reason: string }> }> {
    const store = this.services.fileHistory;
    const skipped: Array<{ path: string; reason: string }> = [];
    let reverted = 0;
    if (!store) {
      return { reverted, skipped };
    }
    for (const c of changes) {
      const abs = this.toWorkspaceAbsolute(c.path);
      if (!abs || c.binary) {
        skipped.push({ path: c.path, reason: c.binary ? "binary file" : "outside workspace" });
        continue;
      }
      const uri = vscode.Uri.file(abs);
      let current: string | undefined;
      try {
        current = (await vscode.workspace.openTextDocument(uri)).getText();
      } catch {
        current = undefined;
      }
      const currentHash = current === undefined ? null : contentSha256(current);
      if (currentHash !== c.afterHash) {
        skipped.push({ path: c.path, reason: "changed since the AI edit" });
        continue;
      }
      let target: string | null = null;
      if (c.beforeHash !== null) {
        const blob = await store.readBlob(c.beforeHash);
        if (blob === undefined) {
          skipped.push({ path: c.path, reason: "original content no longer stored" });
          continue;
        }
        target = blob;
      }
      try {
        if (target === null) {
          await vscode.workspace.fs.delete(uri, { useTrash: true });
        } else if (current === undefined) {
          await vscode.workspace.fs.writeFile(uri, Buffer.from(target, "utf8"));
        } else {
          const doc = await vscode.workspace.openTextDocument(uri);
          const lastLine = Math.max(0, doc.lineCount - 1);
          const edit = new vscode.WorkspaceEdit();
          edit.replace(
            uri,
            new vscode.Range(0, 0, lastLine, doc.lineAt(lastLine).text.length),
            target,
          );
          if (!(await vscode.workspace.applyEdit(edit))) {
            skipped.push({ path: c.path, reason: "editor rejected the edit" });
            continue;
          }
          await doc.save();
        }
      } catch (err) {
        skipped.push({ path: c.path, reason: err instanceof Error ? err.message : "write failed" });
        continue;
      }
      store.recordChange({
        path: c.path,
        before: current ?? null,
        after: target,
        tool: "review-revert",
        client: "VS Code",
        note: "Reverted via Review AI Changes",
      });
      reverted++;
    }
    this.treeEmitter.fire(undefined);
    void this.refreshActiveEditorUi();
    return { reverted, skipped };
  }

  async showForFile(uri?: vscode.Uri): Promise<void> {
    if (uri) {
      await vscode.window.showTextDocument(uri, { preview: false });
    }
    await vscode.commands.executeCommand("workspacemcp.fileHistory.focus");
  }

  private buildDiffSelection(
    node: Exclude<HistoryTreeNode, { kind: "file" }>,
  ): vscode.Range | undefined {
    const hunk = node.kind === "hunk" ? node.hunk : node.revision.hunks[0];
    if (!hunk) {
      return undefined;
    }
    const startLine = Math.max(0, hunk.newStart - 1);
    const endLine = Math.max(startLine, startLine + Math.max(1, hunk.newLines) - 1);
    return new vscode.Range(startLine, 0, endLine, 0);
  }

  async diffWithPrevious(node?: HistoryTreeNode): Promise<void> {
    if (!node || node.kind === "file" || !this.services.fileHistory) {
      return;
    }
    const r = node.revision;
    const beforeUri = vscode.Uri.parse(
      buildRevisionUriString(
        this.services.fileHistory.projectId,
        r.beforeHash,
        `${r.path} (before)`,
      ),
    );
    const afterUri = vscode.Uri.parse(
      buildRevisionUriString(this.services.fileHistory.projectId, r.afterHash, `${r.path} (after)`),
    );
    const selection = this.buildDiffSelection(node);
    await vscode.commands.executeCommand(
      "vscode.diff",
      beforeUri,
      afterUri,
      `${path.basename(r.path)} (${r.tool}, ${formatRelativeTime(r.timestamp)})`,
      selection ? { selection, preserveFocus: false } : { preserveFocus: false },
    );
  }

  async diffWithWorkingCopy(node?: HistoryTreeNode): Promise<void> {
    if (!node || node.kind === "file" || !this.services.fileHistory) {
      return;
    }
    const r = node.revision;
    const abs = this.toWorkspaceAbsolute(r.path);
    if (!abs) {
      return;
    }
    const beforeUri = vscode.Uri.parse(
      buildRevisionUriString(
        this.services.fileHistory.projectId,
        r.beforeHash,
        `${r.path} (before)`,
      ),
    );
    const realUri = vscode.Uri.file(abs);
    const selection = this.buildDiffSelection(node);
    await vscode.commands.executeCommand(
      "vscode.diff",
      beforeUri,
      realUri,
      `${path.basename(r.path)}: Before ${r.tool} ↔ Working Copy`,
      selection ? { selection, preserveFocus: false } : { preserveFocus: false },
    );
  }

  async restoreVersion(node?: HistoryTreeNode): Promise<void> {
    if (!node || node.kind === "file" || !this.services.fileHistory) {
      return;
    }
    const r = node.revision;
    const abs = this.toWorkspaceAbsolute(r.path);
    if (!abs) {
      return;
    }
    const target = await this.services.fileHistory.readBlob(r.afterHash);
    if (target === undefined) {
      vscode.window.showWarningMessage("Revision content is no longer available.");
      return;
    }
    const uri = vscode.Uri.file(abs);
    const doc = await vscode.workspace.openTextDocument(uri);
    const current = doc.getText();
    const lastLine = Math.max(0, doc.lineCount - 1);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, lastLine, doc.lineAt(lastLine).text.length), target);
    const ok = await vscode.workspace.applyEdit(edit);
    if (ok) {
      await doc.save();
      this.services.fileHistory.recordChange({
        path: r.path,
        before: current,
        after: target,
        tool: "history-restore",
        client: "VS Code",
        note: `Restored ${r.id}`,
      });
      await vscode.window.showTextDocument(doc, { preserveFocus: false });
      this.treeEmitter.fire(undefined);
      void this.refreshActiveEditorUi();
      vscode.window.showInformationMessage(`Restored ${r.path} to revision ${r.id}.`);
    }
  }

  async revertHunk(node?: HistoryTreeNode): Promise<void> {
    if (!node || node.kind !== "hunk" || !this.services.fileHistory) {
      return;
    }
    await this.revertSpecificHunk(node.revision, node.hunkIndex);
  }

  async redoRevision(node?: HistoryTreeNode): Promise<void> {
    if (!node || node.kind === "file" || !this.services.fileHistory) {
      return;
    }
    const store = this.services.fileHistory;
    const r = node.revision;
    const abs = this.toWorkspaceAbsolute(r.path);
    if (!abs) {
      return;
    }
    const [preRevertText, postRevertText] = await Promise.all([
      store.readBlob(r.beforeHash),
      store.readBlob(r.afterHash),
    ]);
    if (preRevertText === undefined || postRevertText === undefined) {
      vscode.window.showWarningMessage("Revision blobs are not available to redo.");
      return;
    }
    const uri = vscode.Uri.file(abs);
    const doc = await vscode.workspace.openTextDocument(uri);
    const currentText = doc.getText();
    // Re-apply by 3-way merging from postRevertText -> preRevertText onto currentText
    const res =
      r.hunks.length > 0
        ? revertHunkThreeWay(currentText, preRevertText, postRevertText, 0)
        : { ok: true as const, content: preRevertText };
    if (!res.ok) {
      vscode.window.showWarningMessage(
        `Cannot cleanly redo change in ${r.path}: ${res.reason} Opening diff instead.`,
      );
      await this.diffWithWorkingCopy({ kind: "revision", revision: r });
      return;
    }
    const lastLine = Math.max(0, doc.lineCount - 1);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      uri,
      new vscode.Range(0, 0, lastLine, doc.lineAt(lastLine).text.length),
      res.content,
    );
    const ok = await vscode.workspace.applyEdit(edit);
    if (ok) {
      await doc.save();
      const redoRev = store.recordChange({
        path: r.path,
        before: currentText,
        after: res.content,
        tool: "history-redo",
        client: "VS Code",
        note: `Redid ${r.id}`,
      });
      const hunk = redoRev?.hunks[0] ?? r.hunks[0];
      const selection = hunk
        ? new vscode.Range(
            Math.max(0, hunk.newStart - 1),
            0,
            Math.max(0, hunk.newStart - 1 + Math.max(1, hunk.newLines) - 1),
            0,
          )
        : undefined;
      await vscode.window.showTextDocument(
        doc,
        selection ? { selection, preserveFocus: false } : { preserveFocus: false },
      );
      this.treeEmitter.fire(undefined);
      void this.refreshActiveEditorUi();
      void vscode.window
        .showInformationMessage(`Redid change in ${r.path}.`, "View Diff")
        .then((choice) => {
          if (choice === "View Diff" && redoRev) {
            void this.diffWithPrevious({ kind: "revision", revision: redoRev });
          }
        });
    }
  }

  async revertLatestHunkByPath(relPath: string, hunkIndex: number): Promise<void> {
    const store = this.services.fileHistory;
    if (!store) {
      return;
    }
    const latestAi = store.getRevisions(relPath, 20).find((r) => r.tool !== "user");
    if (!latestAi) {
      return;
    }
    await this.revertSpecificHunk(latestAi, hunkIndex);
  }

  private async revertSpecificHunk(r: FileRevision, hunkIndex: number): Promise<void> {
    const store = this.services.fileHistory;
    const abs = this.toWorkspaceAbsolute(r.path);
    if (!store || !abs) {
      return;
    }
    const [beforeText, afterText] = await Promise.all([
      store.readBlob(r.beforeHash),
      store.readBlob(r.afterHash),
    ]);
    if (beforeText === undefined || afterText === undefined) {
      vscode.window.showWarningMessage("Revision blobs are not available for 3-way revert.");
      return;
    }
    const uri = vscode.Uri.file(abs);
    const doc = await vscode.workspace.openTextDocument(uri);
    const currentText = doc.getText();
    const res = revertHunkThreeWay(currentText, beforeText, afterText, hunkIndex);
    if (!res.ok) {
      vscode.window.showWarningMessage(
        `Cannot cleanly revert hunk #${hunkIndex + 1}: ${res.reason} Opening diff instead.`,
      );
      await this.diffWithWorkingCopy({ kind: "revision", revision: r });
      return;
    }
    const lastLine = Math.max(0, doc.lineCount - 1);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      uri,
      new vscode.Range(0, 0, lastLine, doc.lineAt(lastLine).text.length),
      res.content,
    );
    const ok = await vscode.workspace.applyEdit(edit);
    if (ok) {
      await doc.save();
      const revertRev = store.recordChange({
        path: r.path,
        before: currentText,
        after: res.content,
        tool: "history-revert",
        client: "VS Code",
        note: `Reverted hunk #${hunkIndex + 1} of ${r.id}`,
      });
      const hunk = r.hunks[hunkIndex];
      const revealLine = Math.max(0, (hunk?.oldStart ?? hunk?.newStart ?? 1) - 1);
      const selection = new vscode.Range(revealLine, 0, revealLine, 0);
      await vscode.window.showTextDocument(doc, { selection, preserveFocus: false });
      this.treeEmitter.fire(undefined);
      void this.refreshActiveEditorUi();
      void vscode.window
        .showInformationMessage(
          `Reverted hunk #${hunkIndex + 1} in ${r.path}.`,
          "Redo",
          "View Diff",
        )
        .then((choice) => {
          if (choice === "Redo" && revertRev) {
            void this.redoRevision({ kind: "revision", revision: revertRev });
          } else if (choice === "View Diff" && revertRev) {
            void this.diffWithPrevious({ kind: "revision", revision: revertRev });
          }
        });
    }
  }

  async copyPatch(node?: HistoryTreeNode): Promise<void> {
    if (!node || node.kind === "file" || !this.services.fileHistory) {
      return;
    }
    const r = node.revision;
    const [beforeText, afterText] = await Promise.all([
      this.services.fileHistory.readBlob(r.beforeHash),
      this.services.fileHistory.readBlob(r.afterHash),
    ]);
    const patch = formatUnifiedPatch(r.path, beforeText ?? "", afterText ?? "");
    await vscode.env.clipboard.writeText(patch);
    vscode.window.showInformationMessage(`Copied patch for ${r.path} (${r.id}).`);
  }

  private getActiveRelativePath(): string | undefined {
    const editor = vscode.window.activeTextEditor;
    return editor ? this.toWorkspaceRelative(editor.document.uri) : undefined;
  }

  private toWorkspaceRelative(uri: vscode.Uri): string | undefined {
    if (uri.scheme !== "file" || !this.services.workspace) {
      return undefined;
    }
    const target = path.resolve(uri.fsPath);
    for (const root of this.services.workspace.roots) {
      const rootAbs = path.resolve(root.path);
      const rel = path.relative(rootAbs, target);
      if (rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
        const norm = rel.replace(/\\/g, "/");
        return this.services.workspace.roots.length > 1 ? `${root.name}/${norm}` : norm;
      }
    }
    return undefined;
  }

  private toWorkspaceAbsolute(displayPath: string): string | undefined {
    if (!this.services.workspace) {
      return undefined;
    }
    const roots = this.services.workspace.roots;
    if (roots.length > 1) {
      const slash = displayPath.indexOf("/");
      if (slash > 0) {
        const rootName = displayPath.slice(0, slash);
        const rel = displayPath.slice(slash + 1);
        const matched = roots.find((r) => r.name === rootName);
        if (matched) {
          return path.resolve(matched.path, rel);
        }
      }
    }
    return path.resolve(this.services.workspace.primary.root, displayPath);
  }

  dispose(): void {
    this.storeSubscription?.dispose();
    if (this.decorationTimer) {
      clearTimeout(this.decorationTimer);
    }
    for (const t of this.userSaveTimers.values()) {
      clearTimeout(t);
    }
    this.userSaveTimers.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
