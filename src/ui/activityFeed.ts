import * as vscode from "vscode";
import type { ActivityBus, ActivityEvent, InFlightCall } from "../audit/activityBus.js";

const MAX_ROWS = 50;

interface Frame {
  running: InFlightCall[];
  recent: ActivityEvent[];
}

function ago(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) {
    return `${s}s ago`;
  }
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

function statusIcon(status: ActivityEvent["status"]): vscode.ThemeIcon {
  switch (status) {
    case "ALLOWED":
      return new vscode.ThemeIcon("check", new vscode.ThemeColor("testing.iconPassed"));
    case "DENIED":
      return new vscode.ThemeIcon(
        "circle-slash",
        new vscode.ThemeColor("editorWarning.foreground"),
      );
    default:
      return new vscode.ThemeIcon("error", new vscode.ThemeColor("testing.iconFailed"));
  }
}

/**
 * "Live Activity" tree view: calls running right now (with elapsed time) on top,
 * recent finished calls below. Pause freezes the list so you can read it.
 */
export class ActivityFeed implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private view: vscode.TreeView<vscode.TreeItem> | undefined;
  private sub: { dispose(): void } | undefined;
  private bus: ActivityBus | undefined;
  private frozen: Frame | undefined;
  private tick: ReturnType<typeof setInterval> | undefined;

  attachView(view: vscode.TreeView<vscode.TreeItem>): void {
    this.view = view;
  }

  bind(bus: ActivityBus): void {
    this.sub?.dispose();
    this.bus = bus;
    this.sub = bus.onDidChange(() => this.onBusChange());
    this.emitter.fire();
  }

  get paused(): boolean {
    return this.frozen !== undefined;
  }

  pause(): void {
    this.frozen = this.frame();
    this.stopTick();
    this.sync();
  }

  resume(): void {
    this.frozen = undefined;
    this.onBusChange();
    this.sync();
  }

  clear(): void {
    this.bus?.clear();
    if (this.frozen) {
      this.frozen = { running: this.frozen.running, recent: [] };
      this.emitter.fire();
    }
  }

  private sync(): void {
    void vscode.commands.executeCommand("setContext", "workspacemcp.activityPaused", this.paused);
    if (this.view) {
      this.view.description = this.paused ? "paused" : undefined;
    }
    this.emitter.fire();
  }

  private onBusChange(): void {
    if (this.paused) {
      return;
    }
    // Re-render every second while something is running so elapsed times stay live.
    if (this.bus?.inFlight().length) {
      this.tick ??= setInterval(() => this.emitter.fire(), 1000);
    } else {
      this.stopTick();
    }
    this.emitter.fire();
    if (this.view) {
      const n = this.bus?.inFlight().length ?? 0;
      this.view.badge = n > 0 ? { value: n, tooltip: `${n} tool call(s) running` } : undefined;
    }
  }

  private stopTick(): void {
    if (this.tick) {
      clearInterval(this.tick);
      this.tick = undefined;
    }
  }

  private frame(): Frame {
    return {
      running: this.bus?.inFlight() ?? [],
      recent: this.bus?.recent(MAX_ROWS) ?? [],
    };
  }

  getTreeItem(item: vscode.TreeItem): vscode.TreeItem {
    return item;
  }

  getChildren(): vscode.TreeItem[] {
    const { running, recent } = this.frozen ?? this.frame();
    const items: vscode.TreeItem[] = [];
    for (const c of running) {
      const item = new vscode.TreeItem(c.tool);
      item.description = `${c.client} · running ${Math.max(0, Math.floor((Date.now() - c.startedAt) / 1000))}s`;
      item.iconPath = new vscode.ThemeIcon("sync~spin");
      item.tooltip = c.path ? `${c.tool}\n${c.path}` : c.tool;
      items.push(item);
    }
    for (const e of recent) {
      const item = new vscode.TreeItem(e.tool);
      item.description = `${e.client} · ${ago(e.timestamp)} · ${e.durationMs}ms`;
      item.iconPath = statusIcon(e.status);
      const lines = [`${e.tool} — ${e.status}`, `Client: ${e.client}`];
      if (e.path) {
        lines.push(`Path: ${e.path}`);
      }
      if (e.detail) {
        lines.push(`Detail: ${e.detail}`);
      }
      item.tooltip = lines.join("\n");
      items.push(item);
    }
    if (items.length === 0) {
      const empty = new vscode.TreeItem("No tool calls yet");
      empty.description = "Calls from connected AI clients appear here live";
      items.push(empty);
    }
    return items;
  }

  dispose(): void {
    this.sub?.dispose();
    this.stopTick();
    this.emitter.dispose();
  }
}
