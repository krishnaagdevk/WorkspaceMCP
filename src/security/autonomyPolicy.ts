import { isSensitivePath } from "./sensitivePathDetector.js";
import type { ToolPermissionLevel } from "./toolPermissions.js";

export type AutonomyLevel = "ask" | "workspace-auto" | "full";

const WORKSPACE_AUTO_SAFE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "apply_and_verify",
  "create_file",
  "create_directory",
  "insert_lines",
  "replace_range",
  "replace_symbol",
  "move_file",
  "copy_file",
  "lsp_rename",
  "format_file",
]);

export function isNeverAutoTool(toolName: string): boolean {
  return (
    toolName === "delete_file" ||
    toolName === "delete_directory" ||
    toolName === "restore_checkpoint" ||
    toolName === "restore_file_version"
  );
}

export function isProtectedConfigTarget(target: string): boolean {
  const norm = target
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .toLowerCase();
  if (!norm) {
    return false;
  }
  const base = norm.split("/").pop() ?? norm;
  return (
    norm === ".vscode" ||
    norm.startsWith(".vscode/") ||
    norm.includes("/.vscode/") ||
    norm === ".github" ||
    norm.startsWith(".github/") ||
    norm.includes("/.github/") ||
    norm === ".husky" ||
    norm.startsWith(".husky/") ||
    norm.includes("/.husky/") ||
    base.startsWith(".git") ||
    base === "package.json" ||
    base.endsWith("mcp.json")
  );
}

/**
 * Pure policy decision for PermissionManager.checkPolicy, combining per-tool policy,
 * autonomy level ("ask" | "workspace-auto" | "full"), and sensitive/destructive guards.
 */
export function evaluateAutonomyPolicy(
  toolPolicy: ToolPermissionLevel,
  autonomy: AutonomyLevel,
  toolName: string,
  target: string,
  sensitiveOverride?: boolean,
): "allow" | "deny" | "prompt" {
  if (toolPolicy === "blocked") {
    return "deny";
  }

  const neverAuto =
    toolName === "delete_file" ||
    toolName === "delete_directory" ||
    toolName === "restore_checkpoint" ||
    toolName === "restore_file_version" ||
    Boolean(sensitiveOverride) ||
    isSensitivePath(target) ||
    (WORKSPACE_AUTO_SAFE_TOOLS.has(toolName) && isProtectedConfigTarget(target));

  if (neverAuto) {
    return "prompt";
  }

  if (toolPolicy === "always_allow") {
    return "allow";
  }

  if (autonomy === "full") {
    return "allow";
  }

  if (autonomy === "workspace-auto" && WORKSPACE_AUTO_SAFE_TOOLS.has(toolName)) {
    return "allow";
  }

  return "prompt";
}
