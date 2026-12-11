import { classifyCommand, type CommandClassification } from "./commandPolicy.js";
import type { PermissionManager } from "../security/permissionManager.js";
import { isProjectCheckCommand } from "../security/scriptApprovals.js";
import { WorkspaceMCPError } from "../core/errors.js";

export async function authorizeCommand(
  permissions: PermissionManager,
  command: string,
  toolName: string,
  shell?: string,
  scriptTrustContext?: { root: string; cwd: string },
): Promise<CommandClassification> {
  if (permissions.isToolBlocked(toolName)) {
    throw new WorkspaceMCPError(
      "USER_PERMISSION_DENIED",
      "Command execution denied by Configure Permissions.",
    );
  }
  const classification = classifyCommand(command);
  if (classification.risk === "block") {
    throw new WorkspaceMCPError(
      "COMMAND_BLOCKED",
      classification.reason ?? "Command is not allowed.",
    );
  }
  if (classification.risk === "approval" || Boolean(shell?.trim())) {
    if (!shell?.trim() && scriptTrustContext && isProjectCheckCommand(command)) {
      const decision = await permissions.authorizeCheckScripts(
        scriptTrustContext.root,
        scriptTrustContext.cwd,
        [{ name: "script", command }],
        toolName,
      );
      if (decision === "deny") {
        throw new WorkspaceMCPError(
          "USER_PERMISSION_DENIED",
          "Command execution denied by the user.",
        );
      }
      return classification;
    }

    const reason = shell?.trim()
      ? `${classification.reason ? `${classification.reason} ` : ""}(Custom shell: ${shell.trim()})`
      : classification.reason;
    const decision = await permissions.requestCommandPermission(command, toolName, reason, shell);
    if (decision === "deny") {
      throw new WorkspaceMCPError(
        "USER_PERMISSION_DENIED",
        "Command execution denied by the user.",
      );
    }
  }
  return classification;
}
