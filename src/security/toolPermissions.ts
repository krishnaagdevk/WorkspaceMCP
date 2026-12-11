import * as vscode from "vscode";
import {
  MCP_TOOL_DEFINITIONS,
  type McpToolDefinition,
} from "../mcp/toolDefinitions.js";

export { MCP_TOOL_DEFINITIONS, type McpToolDefinition };

export type ToolPermissionLevel = "always_allow" | "needs_approval" | "blocked";

const STORAGE_KEY = "workspacemcp.toolPermissions.v1";
const DEFAULT_LEVEL: ToolPermissionLevel = "needs_approval";

export class ToolPermissionStore {
  private readonly onChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onChangeEmitter.event;

  private overrides = new Map<string, ToolPermissionLevel>();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.load();
  }

  getLevel(toolName: string): ToolPermissionLevel {
    return this.overrides.get(toolName) ?? DEFAULT_LEVEL;
  }

  setLevel(toolName: string, level: ToolPermissionLevel): void {
    if (!MCP_TOOL_DEFINITIONS.some((t) => t.name === toolName)) {
      return;
    }
    if (level === DEFAULT_LEVEL) {
      this.overrides.delete(toolName);
    } else {
      this.overrides.set(toolName, level);
    }
    void this.persist();
    this.onChangeEmitter.fire();
  }

  resetAll(): void {
    this.overrides.clear();
    void this.persist();
    this.onChangeEmitter.fire();
  }

  snapshot(): Record<string, ToolPermissionLevel> {
    const out: Record<string, ToolPermissionLevel> = {};
    for (const tool of MCP_TOOL_DEFINITIONS) {
      out[tool.name] = this.getLevel(tool.name);
    }
    return out;
  }

  isBlocked(toolName: string): boolean {
    return this.getLevel(toolName) === "blocked";
  }

  isAlwaysAllow(toolName: string): boolean {
    return this.getLevel(toolName) === "always_allow";
  }

  private load(): void {
    const raw = this.context.globalState.get<Record<string, ToolPermissionLevel>>(STORAGE_KEY);
    this.overrides = new Map();
    if (!raw || typeof raw !== "object") {
      return;
    }
    for (const [name, level] of Object.entries(raw)) {
      if (
        MCP_TOOL_DEFINITIONS.some((t) => t.name === name) &&
        (level === "always_allow" || level === "needs_approval" || level === "blocked")
      ) {
        this.overrides.set(name, level);
      }
    }
  }

  private async persist(): Promise<void> {
    const obj: Record<string, ToolPermissionLevel> = {};
    for (const [name, level] of this.overrides) {
      obj[name] = level;
    }
    await this.context.globalState.update(STORAGE_KEY, obj);
  }
}
