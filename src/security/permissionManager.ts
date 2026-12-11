import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { createTwoFilesPatch } from "diff";
import * as vscode from "vscode";
import { WorkspaceMCPError } from "../core/errors.js";
import { runWithDeadlinePause } from "../core/deadline.js";
import {
  evaluateAutonomyPolicy,
  isProtectedConfigTarget,
  type AutonomyLevel,
} from "./autonomyPolicy.js";
import { evaluateSensitivePath, type SensitiveEvaluationResult } from "./sensitivePathDetector.js";
import { getConfiguredSensitiveRules } from "./securityEngine.js";
import type { AuditEngine } from "../audit/auditEngine.js";
import { ApprovalQueue, type ApprovalRisk, type PendingApprovalInfo } from "./approvalQueue.js";
import type { DirectoryDeletePreview } from "../workspace/directories.js";
import { isLargeDirectoryTree } from "../workspace/directories.js";
import type { Logger } from "../logger.js";
import type { ToolPermissionStore } from "./toolPermissions.js";
import {
  deriveCommandGrantPrefix,
  derivePathGrantPrefix,
  SessionApprovalStore,
} from "./sessionApprovals.js";
import {
  isProjectCheckCommand,
  resolveCheckScript,
  ScriptApprovalStore,
} from "./scriptApprovals.js";

export type PermissionDecision = "allow" | "deny";
export type ReadPermissionDecision = "allow-once" | "deny";

const DEFAULT_APPROVAL_TIMEOUT_MS = 45_000;
const APPROVAL_HEARTBEAT_INTERVAL_MS = 5_000;
const approvalHeartbeatStorage = new AsyncLocalStorage<() => void>();
const approvalIdStorage = new AsyncLocalStorage<string>();

export function runWithApprovalHeartbeat<T>(
  heartbeat: (() => void) | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!heartbeat) {
    return fn();
  }
  return approvalHeartbeatStorage.run(heartbeat, fn);
}

export class PermissionManager {
  private static readonly approvalQueue = new ApprovalQueue();

  static getPendingApprovalCount(): number {
    return PermissionManager.approvalQueue.pendingCount;
  }

  static onPendingApprovalCountChange(listener: (count: number) => void): () => void {
    return PermissionManager.approvalQueue.onPendingCountChange(listener);
  }

  static listPendingApprovals(): PendingApprovalInfo[] {
    return PermissionManager.approvalQueue.listPending();
  }

  static isPendingApprovalId(id: string): boolean {
    return PermissionManager.approvalQueue.isPendingId(id);
  }

  static resolvePendingApproval(id: string, decision: "allow" | "deny"): boolean {
    return PermissionManager.approvalQueue.resolvePending(id, decision);
  }

  static approveAllSafePending(): { approved: number; remainingHighRisk: number } {
    return PermissionManager.approvalQueue.resolveAllSafePending();
  }

  static approveAllPending(): number {
    return PermissionManager.approvalQueue.resolveAllSafePending().approved;
  }

  static resetForTests(): void {
    PermissionManager.approvalQueue.reset();
  }

  private readonly trustedProcessInputIds = new Set<string>();
  private readonly allowedLocalPorts = new Set<string>();

  constructor(
    private readonly log: Logger,
    private readonly getClientLabel: () => string,
    private readonly toolPermissions: ToolPermissionStore,
    private readonly sessionApprovals: SessionApprovalStore = new SessionApprovalStore(),
    private readonly scriptApprovals: ScriptApprovalStore = new ScriptApprovalStore(),
    private readonly audit?: AuditEngine,
    private readonly getPrincipalKey?: () => string,
  ) {}

  private principalKey(): string {
    return this.getPrincipalKey?.() ?? this.clientLabel();
  }

  private evaluateSensitivity(
    relativePath: string,
    realRelativePath?: string,
  ): SensitiveEvaluationResult {
    const rules = getConfiguredSensitiveRules();
    return evaluateSensitivePath(relativePath, {
      ...rules,
      realRelativePath,
    });
  }

  private recordSensitiveAudit(
    operation: string,
    relativePath: string,
    result: "APPROVED" | "DENIED",
    matchedRule?: string,
  ): void {
    void this.audit
      ?.record({
        operation,
        path: relativePath,
        client: this.clientLabel(),
        result,
        detail: `sensitive:${matchedRule ?? "built-in"}`,
      })
      .catch(() => undefined);
  }

  isToolBlocked(toolName: string): boolean {
    return this.toolPermissions.isBlocked(toolName);
  }

  /** Turbo = legacy flag OR autonomy full/unrestricted. Must match ConnectionService.isTurboMode. */
  isTurboMode(): boolean {
    const cfg = vscode.workspace.getConfiguration("workspacemcp");
    const autonomy = cfg.get<AutonomyLevel>("autonomy", "ask");
    return (
      autonomy === "full" || autonomy === "unrestricted" || cfg.get<boolean>("turboMode", false)
    );
  }

  private getAutonomyLevel(): AutonomyLevel {
    // Turbo ON = never prompt. Turbo OFF = honor the configured level (ask/workspace-auto).
    if (this.isTurboMode()) {
      return "unrestricted";
    }
    return vscode.workspace.getConfiguration("workspacemcp").get<AutonomyLevel>("autonomy", "ask");
  }

  private checkPolicy(
    toolName: string,
    target: string,
    realRelativePath?: string,
  ): "allow" | "deny" | "prompt" {
    const sens = this.evaluateSensitivity(target, realRelativePath);
    if (sens.hardDenied) {
      this.logPermissionResult(toolName, target, "denied");
      this.recordSensitiveAudit(toolName, target, "DENIED", sens.matchedRule);
      throw new WorkspaceMCPError(
        "SENSITIVE_ACCESS_DENIED",
        "This file is blocked by your WorkspaceMCP deny rules. Do not try other tools to read it.",
      );
    }
    const policy = this.toolPermissions.getLevel(toolName);
    const decision = evaluateAutonomyPolicy(
      policy,
      this.getAutonomyLevel(),
      toolName,
      realRelativePath && sens.sensitive ? realRelativePath : target,
      sens.sensitive,
    );
    if (decision === "deny") {
      this.logPermissionResult(toolName, target, "denied");
    } else if (decision === "allow") {
      this.logPermissionResult(toolName, target, "granted");
    }
    return decision;
  }

  requestReadPermission(
    relativePath: string,
    owningTool: string = "read_file",
    realRelativePath?: string,
  ): Promise<ReadPermissionDecision> {
    return this.runExclusively(
      {
        operation: owningTool,
        target: relativePath,
        payload: realRelativePath,
        risk: "high",
        isMutating: false,
      },
      async (remainingMs) => {
        this.log.info(`Permission requested: operation=${owningTool} path=${relativePath}`);
        const sens = this.evaluateSensitivity(relativePath, realRelativePath);
        const fast = this.checkPolicy(owningTool, relativePath, realRelativePath);
        if (fast !== "prompt") {
          if (sens.sensitive) {
            this.recordSensitiveAudit(
              owningTool,
              relativePath,
              fast === "allow" ? "APPROVED" : "DENIED",
              sens.matchedRule,
            );
          }
          return fast === "allow" ? "allow-once" : "deny";
        }
        const client = this.clientLabel();
        const choice = await this.showModalWithTimeout(
          owningTool,
          relativePath,
          [
            "WorkspaceMCP — Sensitive File Access",
            "",
            `${client} is requesting access to:`,
            "",
            relativePath,
            "",
            "This file may contain:",
            "• API keys",
            "• passwords",
            "• database credentials",
            "• secrets",
          ].join("\n"),
          remainingMs,
          "Allow Once",
          "Deny",
        );
        const decision = choice === "Allow Once" ? "allow-once" : "deny";
        this.logPermissionResult(
          owningTool,
          relativePath,
          decision === "allow-once" ? "granted" : "denied",
        );
        if (sens.sensitive) {
          this.recordSensitiveAudit(
            owningTool,
            relativePath,
            decision === "allow-once" ? "APPROVED" : "DENIED",
            sens.matchedRule,
          );
        }
        return decision;
      },
    );
  }

  requestWritePermission(
    relativePath: string,
    currentContent: string,
    newContent: string,
    owningTool: string = "write_file",
  ): Promise<PermissionDecision> {
    const sens = this.evaluateSensitivity(relativePath);
    const risk: ApprovalRisk =
      sens.sensitive || isProtectedConfigTarget(relativePath) ? "high" : "normal";
    return this.runExclusively(
      {
        operation: owningTool,
        target: relativePath,
        payload: `${currentContent.length}:${createHash("sha256").update(newContent).digest("hex")}`,
        risk,
        isMutating: true,
      },
      async (remainingMs) => {
        this.log.info(`Permission requested: operation=${owningTool} path=${relativePath}`);
        const fast = this.checkPolicy(owningTool, relativePath);
        if (fast !== "prompt") {
          return fast;
        }
        const client = this.clientLabel();
        const sens = this.evaluateSensitivity(relativePath);
        const sensitive = sens.sensitive;

        if (
          !sensitive &&
          this.sessionApprovals.isPathGranted("write", relativePath, this.principalKey())
        ) {
          this.logPermissionResult(owningTool, relativePath, "granted");
          return "allow";
        }

        if (sensitive) {
          const choice = await this.showModalWithTimeout(
            owningTool,
            relativePath,
            [
              "WorkspaceMCP — HIGH RISK FILE MODIFICATION",
              "",
              `${client} wants to modify:`,
              "",
              relativePath,
              "",
              "This file may contain:",
              "• API keys",
              "• passwords",
              "• database credentials",
              "• secrets",
              "",
              "The file has NOT been modified yet.",
            ].join("\n"),
            remainingMs,
            "Allow",
            "Cancel",
          );
          const decision = choice === "Allow" ? "allow" : "deny";
          this.logPermissionResult(
            owningTool,
            relativePath,
            decision === "allow" ? "granted" : "denied",
          );
          return decision;
        }

        const diffKeys = this.isShowDiffOnPrompt()
          ? await showWriteDiffPreview(relativePath, currentContent, newContent)
          : [];
        try {
          const preview = formatChangePreview(currentContent, newContent);
          const pathPrefix = derivePathGrantPrefix(relativePath);
          const sessionLabel = pathPrefix ? `Allow ${pathPrefix} (Session)` : undefined;
          const buttons = sessionLabel ? ["Allow", sessionLabel, "Deny"] : ["Allow", "Deny"];

          const choice = await this.showPromptWithTimeout(
            owningTool,
            relativePath,
            [
              "WorkspaceMCP — File Modification",
              "",
              `${client} wants to modify:`,
              "",
              relativePath,
              "",
              "Changes:",
              "",
              preview,
              "",
              "The file has NOT been modified yet.",
            ].join("\n"),
            !this.isNonBlockingApprovals(),
            remainingMs,
            ...buttons,
          );
          if (sessionLabel && choice === sessionLabel && pathPrefix) {
            this.sessionApprovals.grantPathPrefix("write", pathPrefix, this.principalKey());
            this.logPermissionResult(owningTool, relativePath, "granted");
            return "allow";
          }
          const decision = choice === "Allow" ? "allow" : "deny";
          this.logPermissionResult(
            owningTool,
            relativePath,
            decision === "allow" ? "granted" : "denied",
          );
          return decision;
        } finally {
          for (const key of diffKeys) {
            diffContent.delete(key);
          }
          await closeDiffPreviewTabs(diffKeys);
        }
      },
    );
  }

  requestPatchBatchPermission(
    operations: Array<{
      path: string;
      action: "edit" | "create" | "delete" | "move";
      sensitive: boolean;
      currentContent?: string;
      newContent?: string;
    }>,
    patchHash: string,
  ): Promise<PermissionDecision> {
    const client = this.clientLabel();
    const hasDelete = operations.some((o) => o.action === "delete");
    const hasSensitive = operations.some((o) => o.sensitive);
    const highRisk = hasDelete || hasSensitive;

    return this.runExclusively(
      {
        operation: "apply_patch",
        target: `${operations.length} files`,
        risk: highRisk ? "high" : "normal",
        isMutating: true,
        payload: patchHash,
      },
      async (remainingMs) => {
        if (!highRisk || this.isTurboMode()) {
          const fast = this.checkPolicy("apply_patch", operations[0]?.path ?? "(patch)");
          if (fast !== "prompt") {
            return fast;
          }
        }

        const editedCount = operations.filter(
          (o) => o.action === "edit" || o.action === "move",
        ).length;
        const createdCount = operations.filter((o) => o.action === "create").length;
        const deletedCount = operations.filter((o) => o.action === "delete").length;

        const sorted = [...operations].sort((a, b) => {
          const score = (x: typeof a) => (x.action === "delete" ? 0 : x.sensitive ? 1 : 2);
          return score(a) - score(b);
        });
        const listLines = sorted.slice(0, 15).map((op) => {
          const tags: string[] = [];
          if (op.action === "delete") tags.push("DELETE");
          if (op.sensitive) tags.push("SENSITIVE");
          const prefix = tags.length > 0 ? `[${tags.join(", ")}] ` : "";
          return `• ${prefix}${op.action.toUpperCase()}: ${op.path}`;
        });
        if (sorted.length > 15) {
          listLines.push(`• …and ${sorted.length - 15} more files`);
        }

        const header = `${client} wants to change ${operations.length} files: ${editedCount} edited, ${createdCount} created, ${deletedCount} DELETED.`;
        const body = [
          highRisk ? "WorkspaceMCP — HIGH RISK PATCH" : "WorkspaceMCP — Multi-File Patch",
          "",
          header,
          "",
          ...listLines,
          "",
          "No files have been modified yet.",
        ].join("\n");

        const choice = await this.showPromptWithTimeout(
          "apply_patch",
          `${operations.length} files`,
          body,
          highRisk || !this.isNonBlockingApprovals(),
          remainingMs,
          "Apply all",
          "Show diffs",
          "Deny",
        );

        if (choice === "Show diffs") {
          const diffKeys: string[] = [];
          try {
            for (const op of sorted.slice(0, 5)) {
              if (op.currentContent !== undefined && op.newContent !== undefined) {
                diffKeys.push(
                  ...(await showWriteDiffPreview(op.path, op.currentContent, op.newContent)),
                );
              }
            }
            const confirm = await this.showPromptWithTimeout(
              "apply_patch",
              `${operations.length} files`,
              body,
              true,
              remainingMs,
              "Apply all",
              "Deny",
            );
            const decision = confirm === "Apply all" ? "allow" : "deny";
            this.logPermissionResult(
              "apply_patch",
              `${operations.length} files`,
              decision === "allow" ? "granted" : "denied",
            );
            return decision;
          } finally {
            for (const k of diffKeys) {
              diffContent.delete(k);
            }
            await closeDiffPreviewTabs(diffKeys);
          }
        }

        const decision = choice === "Apply all" ? "allow" : "deny";
        this.logPermissionResult(
          "apply_patch",
          `${operations.length} files`,
          decision === "allow" ? "granted" : "denied",
        );
        return decision;
      },
    );
  }

  requestDeleteDirectoryPermission(preview: DirectoryDeletePreview): Promise<PermissionDecision> {
    return this.runExclusively(
      {
        operation: "delete_directory",
        target: preview.relativePath,
        risk: "high",
        isMutating: true,
      },
      async (remainingMs) => {
        this.log.info(
          `Permission requested: operation=delete_directory path=${preview.relativePath}`,
        );
        const fast = this.checkPolicy("delete_directory", preview.relativePath);
        if (fast !== "prompt") {
          return fast;
        }
        const client = this.clientLabel();
        let body = formatDeleteDirectoryBody(preview, client);
        if (preview.fileCount > 200) {
          body +=
            "\n\nWARNING: Directory exceeds undo snapshot limit (200 files / 5 MB) and CANNOT be undone with undo_edit.";
        }

        const approveLabel = preview.isEmpty ? "Delete Folder" : "DELETE EVERYTHING";
        const choice = await this.showModalWithTimeout(
          "delete_directory",
          preview.relativePath,
          body,
          remainingMs,
          approveLabel,
          "Cancel",
        );
        const decision = choice === approveLabel ? "allow" : "deny";
        this.logPermissionResult(
          "delete_directory",
          preview.relativePath,
          decision === "allow" ? "granted" : "denied",
        );
        return decision;
      },
    );
  }

  requestCreatePermission(relativePath: string): Promise<PermissionDecision> {
    const sens = this.evaluateSensitivity(relativePath);
    const risk: ApprovalRisk =
      sens.sensitive || isProtectedConfigTarget(relativePath) ? "high" : "normal";
    return this.runExclusively(
      { operation: "create_file", target: relativePath, risk, isMutating: true },
      async (remainingMs) => {
        this.log.info(`Permission requested: operation=create_file path=${relativePath}`);
        const fast = this.checkPolicy("create_file", relativePath);
        if (fast !== "prompt") {
          return fast;
        }
        const client = this.clientLabel();
        const sens = this.evaluateSensitivity(relativePath);
        const sensitive = sens.sensitive;
        if (
          !sensitive &&
          this.sessionApprovals.isPathGranted("create", relativePath, this.principalKey())
        ) {
          this.logPermissionResult("create_file", relativePath, "granted");
          return "allow";
        }
        const lines = sensitive
          ? [
              "WorkspaceMCP — HIGH RISK CREATE FILE",
              "",
              `${client} wants to create:`,
              "",
              relativePath,
              "",
              "This path may hold secrets or credentials.",
              "",
              "The file has NOT been created yet.",
            ]
          : [
              "WorkspaceMCP — Create File",
              "",
              `${client} wants to create:`,
              "",
              relativePath,
              "",
              "The file has NOT been created yet.",
            ];
        const pathPrefix = !sensitive ? derivePathGrantPrefix(relativePath) : undefined;
        const sessionLabel = pathPrefix ? `Allow ${pathPrefix} (Session)` : undefined;
        const buttons = sessionLabel ? ["Allow", sessionLabel, "Deny"] : ["Allow", "Deny"];
        const choice = await this.showPromptWithTimeout(
          "create_file",
          relativePath,
          lines.join("\n"),
          sensitive,
          remainingMs,
          ...buttons,
        );
        if (sessionLabel && choice === sessionLabel && pathPrefix) {
          this.sessionApprovals.grantPathPrefix("create", pathPrefix, this.principalKey());
          this.logPermissionResult("create_file", relativePath, "granted");
          return "allow";
        }
        const decision = choice === "Allow" ? "allow" : "deny";
        this.logPermissionResult(
          "create_file",
          relativePath,
          decision === "allow" ? "granted" : "denied",
        );
        return decision;
      },
    );
  }

  requestCreateDirectoryPermission(relativePath: string): Promise<PermissionDecision> {
    const sens = this.evaluateSensitivity(relativePath);
    return this.runExclusively(
      {
        operation: "create_directory",
        target: relativePath,
        risk: sens.sensitive ? "high" : "normal",
        isMutating: true,
      },
      async (remainingMs) => {
        this.log.info(`Permission requested: operation=create_directory path=${relativePath}`);
        const fast = this.checkPolicy("create_directory", relativePath);
        if (fast !== "prompt") {
          return fast;
        }
        const client = this.clientLabel();
        const sens = this.evaluateSensitivity(relativePath);
        const sensitive = sens.sensitive;
        const lines = sensitive
          ? [
              "WorkspaceMCP — HIGH RISK CREATE DIRECTORY",
              "",
              `${client} wants to create directory:`,
              "",
              relativePath,
              "",
              "The directory has NOT been created yet.",
            ]
          : [
              "WorkspaceMCP — Create Directory",
              "",
              `${client} wants to create directory:`,
              "",
              relativePath,
              "",
              "The directory has NOT been created yet.",
            ];
        const choice = await this.showPromptWithTimeout(
          "create_directory",
          relativePath,
          lines.join("\n"),
          sensitive,
          remainingMs,
          "Allow",
          "Deny",
        );
        const decision = choice === "Allow" ? "allow" : "deny";
        this.logPermissionResult(
          "create_directory",
          relativePath,
          decision === "allow" ? "granted" : "denied",
        );
        return decision;
      },
    );
  }

  requestSensitiveSearchPermission(relativePath: string): Promise<ReadPermissionDecision> {
    return this.runExclusively(
      { operation: "search_file", target: relativePath, risk: "high", isMutating: false },
      async (remainingMs) => {
        this.log.info(`Permission requested: operation=search_file path=${relativePath}`);
        const fast = this.checkPolicy("search_file", relativePath);
        if (fast !== "prompt") {
          return fast === "allow" ? "allow-once" : "deny";
        }
        const client = this.clientLabel();
        const choice = await this.showModalWithTimeout(
          "search_file",
          relativePath,
          [
            "WorkspaceMCP — Sensitive Search",
            "",
            `${client} is requesting to search a sensitive path:`,
            "",
            relativePath,
            "",
            "Allow Once",
            "Deny",
          ].join("\n"),
          remainingMs,
          "Allow Once",
          "Deny",
        );
        const decision = choice === "Allow Once" ? "allow-once" : "deny";
        this.logPermissionResult(
          "search_file",
          relativePath,
          decision === "allow-once" ? "granted" : "denied",
        );
        return decision;
      },
    );
  }

  requestCommandPermission(
    command: string,
    toolName: string,
    reason?: string,
    shell?: string,
  ): Promise<PermissionDecision> {
    return this.runExclusively(
      {
        operation: toolName,
        target: command.slice(0, 120),
        payload: `${shell ?? ""}\0${command}`,
        risk: "high",
        isMutating: true,
      },
      async (remainingMs) => {
        this.log.info(
          `Permission requested: operation=${toolName} command=${command.slice(0, 120)}`,
        );
        const fast = this.checkPolicy(toolName, command.slice(0, 120));
        if (fast !== "prompt") {
          return fast;
        }
        const client = this.clientLabel();
        const preview = command.length > 400 ? `${command.slice(0, 400)}…` : command;
        if (
          !shell?.trim() &&
          this.sessionApprovals.isCommandGranted(command, this.principalKey())
        ) {
          this.logPermissionResult(toolName, preview, "granted");
          return "allow";
        }
        const cmdPrefix = !shell?.trim() ? deriveCommandGrantPrefix(command) : undefined;
        const sessionLabel = cmdPrefix ? `Allow "${cmdPrefix}" (Session)` : undefined;
        const buttons = sessionLabel ? ["Allow", sessionLabel, "Deny"] : ["Allow", "Deny"];
        const choice = await this.showPromptWithTimeout(
          toolName,
          preview,
          [
            "WorkspaceMCP — Shell Command",
            "",
            `${client} wants to run (${toolName}):`,
            "",
            preview,
            "",
            shell?.trim() ? `Shell: ${shell.trim()}` : "",
            reason ? `Reason: ${reason}` : "",
            "",
            "This executes on your machine inside the workspace.",
          ]
            .filter(Boolean)
            .join("\n"),
          false,
          remainingMs,
          ...buttons,
        );
        if (sessionLabel && choice === sessionLabel && cmdPrefix) {
          this.sessionApprovals.grantCommandPrefix(cmdPrefix, this.principalKey());
          this.logPermissionResult(toolName, preview, "granted");
          return "allow";
        }
        const decision = choice === "Allow" ? "allow" : "deny";
        this.logPermissionResult(toolName, preview, decision === "allow" ? "granted" : "denied");
        return decision;
      },
    );
  }

  isCommandScriptTrusted(root: string, cwd: string, command: string): boolean {
    if (!isProjectCheckCommand(command)) {
      return false;
    }
    const resolved = resolveCheckScript(root, cwd, command);
    return this.scriptApprovals.isTrusted(resolved.fingerprint);
  }

  authorizeCheckScripts(
    root: string,
    cwd: string,
    checks: Array<{ name: string; command: string }>,
    toolName: string,
  ): Promise<PermissionDecision> {
    if (checks.length === 0) {
      return Promise.resolve("allow");
    }
    const summaryTarget = checks
      .map((c) => c.command)
      .join("; ")
      .slice(0, 120);
    return this.runExclusively(
      {
        operation: toolName,
        target: summaryTarget,
        payload: checks.map((c) => c.command).join("\0"),
        risk: "high",
        isMutating: true,
      },
      async (remainingMs) => {
        const fast = this.checkPolicy(toolName, summaryTarget);
        if (fast !== "prompt") {
          return fast;
        }

        const resolved = checks.map((c) => ({
          checkName: c.name,
          ...resolveCheckScript(root, cwd, c.command),
        }));
        const untrusted = resolved.filter((r) => !this.scriptApprovals.isTrusted(r.fingerprint));
        if (untrusted.length === 0) {
          this.logPermissionResult(toolName, summaryTarget, "granted");
          return "allow";
        }

        const client = this.clientLabel();
        const files = [...new Set(untrusted.map((u) => u.sourceFile))].join(", ");
        const lines = untrusted.flatMap((u) =>
          u.scriptEntries.map((entry) => `- ${entry.name}: ${entry.text}`),
        );

        const choice = await this.showPromptWithTimeout(
          toolName,
          summaryTarget,
          [
            "WorkspaceMCP — Run project scripts?",
            "",
            `${client} wants to run these scripts from ${files}:`,
            "",
            ...lines,
          ].join("\n"),
          false,
          remainingMs,
          "Run once",
          "Trust until changed",
          "Deny",
        );

        if (choice === "Trust until changed") {
          await this.scriptApprovals.trust(untrusted.map((u) => u.fingerprint));
          this.logPermissionResult(toolName, summaryTarget, "granted");
          return "allow";
        }
        const decision = choice === "Run once" ? "allow" : "deny";
        this.logPermissionResult(
          toolName,
          summaryTarget,
          decision === "allow" ? "granted" : "denied",
        );
        return decision;
      },
    );
  }

  requestProcessInputPermission(
    processId: string,
    processCommand: string,
    input: string,
  ): Promise<PermissionDecision> {
    const previewInput = input.length > 200 ? `${input.slice(0, 200)}…` : input;
    return this.runExclusively(
      {
        operation: "send_process_input",
        target: processId,
        payload: input,
        risk: "high",
        isMutating: true,
      },
      async (remainingMs) => {
        const fast = this.checkPolicy("send_process_input", processId);
        if (fast !== "prompt") {
          return fast;
        }
        const client = this.clientLabel();
        const sessionKey = `${client}::${processId}`;
        if (this.trustedProcessInputIds.has(sessionKey)) {
          this.logPermissionResult("send_process_input", processId, "granted");
          return "allow";
        }

        const choice = await this.showPromptWithTimeout(
          "send_process_input",
          processId,
          [
            "WorkspaceMCP — Send Process Input",
            "",
            `${client} wants to send input to running process (${processCommand}):`,
            "",
            JSON.stringify(previewInput),
          ].join("\n"),
          false,
          remainingMs,
          "Send",
          "Allow input to this process (Session)",
          "Deny",
        );

        if (choice === "Allow input to this process (Session)") {
          this.trustedProcessInputIds.add(sessionKey);
          this.logPermissionResult("send_process_input", processId, "granted");
          return "allow";
        }
        const decision = choice === "Send" ? "allow" : "deny";
        this.logPermissionResult(
          "send_process_input",
          processId,
          decision === "allow" ? "granted" : "denied",
        );
        return decision;
      },
    );
  }

  requestHttpPermission(url: string, method: string): Promise<PermissionDecision> {
    return this.runExclusively(
      {
        operation: "http_request",
        target: url,
        payload: method,
        risk: "normal",
        isMutating: false,
      },
      async (remainingMs) => {
        this.log.info(`Permission requested: operation=http_request url=${url}`);
        const fast = this.checkPolicy("http_request", url);
        if (fast !== "prompt") {
          return fast;
        }
        const client = this.clientLabel();
        const choice = await this.showPromptWithTimeout(
          "http_request",
          url,
          [
            "WorkspaceMCP — Local HTTP Request",
            "",
            `${client} wants to send:`,
            "",
            `${method} ${url}`,
            "",
            "Only localhost targets are allowed.",
          ].join("\n"),
          false,
          remainingMs,
          "Allow",
          "Deny",
        );
        const decision = choice === "Allow" ? "allow" : "deny";
        this.logPermissionResult("http_request", url, decision === "allow" ? "granted" : "denied");
        return decision;
      },
    );
  }

  requestLocalPortPermission(port: number): Promise<PermissionDecision> {
    return this.runExclusively(
      { operation: "local_port", target: String(port), risk: "normal", isMutating: false },
      async (remainingMs) => {
        const client = this.clientLabel();
        const key = `${client}::${port}`;
        if (this.isTurboMode() || this.allowedLocalPorts.has(key)) {
          return "allow";
        }
        const choice = await this.showPromptWithTimeout(
          "local_port",
          String(port),
          [
            "WorkspaceMCP — Local Port Access",
            "",
            `${client} wants to contact local port ${port}, which is not on your allowed list.`,
          ].join("\n"),
          false,
          remainingMs,
          "Allow this port (Session)",
          "Deny",
        );
        if (choice === "Allow this port (Session)") {
          this.allowedLocalPorts.add(key);
          this.logPermissionResult("local_port", String(port), "granted");
          return "allow";
        }
        this.logPermissionResult("local_port", String(port), "denied");
        return "deny";
      },
    );
  }

  requestDeletePermission(relativePath: string): Promise<PermissionDecision> {
    return this.runExclusively(
      { operation: "delete_file", target: relativePath, risk: "high", isMutating: true },
      async (remainingMs) => {
        this.log.info(`Permission requested: operation=delete_file path=${relativePath}`);
        const fast = this.checkPolicy("delete_file", relativePath);
        if (fast !== "prompt") {
          return fast;
        }
        const client = this.clientLabel();
        const sens = this.evaluateSensitivity(relativePath);
        const sensitive = sens.sensitive;

        const lines = sensitive
          ? [
              "WorkspaceMCP — HIGH RISK DELETE FILE",
              "",
              `${client} wants to permanently delete:`,
              "",
              relativePath,
              "",
              "This file may contain secrets.",
              "",
              "This operation cannot be automatically approved.",
              "",
              "The file has NOT been deleted yet.",
            ]
          : [
              "WorkspaceMCP — DELETE FILE",
              "",
              `${client} wants to permanently delete:`,
              "",
              relativePath,
              "",
              "This operation cannot be automatically approved.",
              "",
              "The file will be removed from the workspace.",
              "",
              "The file has NOT been deleted yet.",
            ];

        const choice = await this.showModalWithTimeout(
          "delete_file",
          relativePath,
          lines.join("\n"),
          remainingMs,
          "DELETE FILE",
          "Cancel",
        );
        const decision = choice === "DELETE FILE" ? "allow" : "deny";
        this.logPermissionResult(
          "delete_file",
          relativePath,
          decision === "allow" ? "granted" : "denied",
        );
        return decision;
      },
    );
  }

  private approvalTimeoutMs(): number {
    const configured = vscode.workspace
      .getConfiguration("workspacemcp")
      .get<number>("approvalTimeoutMs", DEFAULT_APPROVAL_TIMEOUT_MS);
    return Number.isFinite(configured) && configured >= 0
      ? configured
      : DEFAULT_APPROVAL_TIMEOUT_MS;
  }

  private isNonBlockingApprovals(): boolean {
    return vscode.workspace
      .getConfiguration("workspacemcp")
      .get<boolean>("nonBlockingApprovals", true);
  }

  private isShowDiffOnPrompt(): boolean {
    return vscode.workspace.getConfiguration("workspacemcp").get<boolean>("showDiffOnPrompt", true);
  }

  private showModalWithTimeout(
    operation: string,
    target: string,
    message: string,
    timeoutOverrideMs: number,
    ...items: string[]
  ): Promise<string | undefined> {
    return this.showPromptWithTimeout(
      operation,
      target,
      message,
      true,
      timeoutOverrideMs,
      ...items,
    );
  }

  private async showPromptWithTimeout(
    operation: string,
    target: string,
    message: string,
    modal: boolean,
    timeoutOverrideMs?: number,
    ...items: string[]
  ): Promise<string | undefined> {
    const timeoutMs = timeoutOverrideMs ?? this.approvalTimeoutMs();
    const heartbeat = approvalHeartbeatStorage.getStore();
    const startedAt = Date.now();
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    if (heartbeat) {
      try {
        heartbeat();
      } catch {
        // ignore heartbeat errors
      }
      heartbeatTimer = setInterval(() => {
        if (timeoutMs > 0 && Date.now() - startedAt >= timeoutMs) {
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
          }
          return;
        }
        try {
          heartbeat();
        } catch {
          // ignore heartbeat errors
        }
      }, APPROVAL_HEARTBEAT_INTERVAL_MS);
    }

    const effectiveModal = modal || !this.isNonBlockingApprovals();
    const promptMessage = effectiveModal
      ? message
      : `${message}\n\n(You can also approve or deny in the WorkspaceMCP sidebar.)`;

    let settled = false;
    const promptPromise = vscode.window.showWarningMessage(
      promptMessage,
      { modal: effectiveModal },
      ...items,
    );
    void promptPromise.then(
      (lateChoice) => {
        if (settled && lateChoice !== undefined) {
          void vscode.window.showInformationMessage("This request already expired.");
        }
      },
      () => undefined,
    );

    const approvalId =
      approvalIdStorage.getStore() ?? `${operation}:${target}:${this.clientLabel()}`;
    let unregisterExternal: (() => void) | undefined;
    const externalPromise = new Promise<string | undefined>((resolve) => {
      unregisterExternal = PermissionManager.approvalQueue.registerExternalResolver(
        approvalId,
        (decision) => {
          resolve(decision === "allow" ? items[0] : items[items.length - 1]);
        },
      );
    });

    if (timeoutMs <= 0) {
      try {
        const res = await Promise.race([promptPromise, externalPromise]);
        settled = true;
        return res;
      } finally {
        settled = true;
        unregisterExternal?.();
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
        }
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeoutPromise = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        resolve(undefined);
        try {
          this.log.warn(
            `Permission prompt timed out after ${timeoutMs}ms (auto-denied): operation=${operation} path=${target}`,
          );
        } catch {
          // never let logging prevent timeout resolution
        }
      }, timeoutMs);
    });
    try {
      const choice = await Promise.race([promptPromise, externalPromise, timeoutPromise]);
      settled = true;
      if (timedOut) {
        throw new WorkspaceMCPError(
          "USER_PERMISSION_DENIED",
          `Approval timed out after ${Math.round(timeoutMs / 1000)}s in VS Code. Ask the user to approve it.`,
        );
      }
      return choice;
    } finally {
      settled = true;
      unregisterExternal?.();
      if (timer) {
        clearTimeout(timer);
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
    }
  }

  private clientLabel(): string {
    return this.getClientLabel();
  }

  private logPermissionResult(
    operation: string,
    relativePath: string,
    result: "granted" | "denied",
  ): void {
    this.log.info(`Permission ${result}: operation=${operation} path=${relativePath}`);
  }

  private async runExclusively<T>(
    meta: {
      operation: string;
      target: string;
      payload?: string;
      risk: ApprovalRisk;
      isMutating?: boolean;
    },
    fn: (remainingMs: number) => Promise<T>,
  ): Promise<T> {
    // Turbo never prompts, so there is nothing to serialize. Skipping the shared approval queue
    // lets several clients (Grok + Gemini + ...) work in parallel instead of waiting on each other
    // (or timing out behind another client's pending prompt).
    if (this.isTurboMode()) {
      return fn(this.approvalTimeoutMs());
    }

    const client = this.clientLabel();
    const dedupeKey = createHash("sha256")
      .update(
        JSON.stringify({
          operation: meta.operation,
          target: meta.target,
          payload: meta.payload ?? "",
          client,
        }),
      )
      .digest("hex");

    const cfg = vscode.workspace.getConfiguration("workspacemcp");
    const maxPending = cfg.get<number>("approvals.maxPending", 10);
    const denyCooldownMs = cfg.get<number>("approvals.denyCooldownMs", 30_000);

    const onClientPaused = (pausedClient: string, resume: () => void) => {
      void vscode.window
        .showWarningMessage(
          `WorkspaceMCP paused ${pausedClient} for 2 minutes after repeated denials.`,
          "Resume now",
        )
        .then((btn) => {
          if (btn === "Resume now") {
            resume();
          }
        });
    };

    const result = await runWithDeadlinePause(() =>
      PermissionManager.approvalQueue.enqueue(
        dedupeKey,
        this.approvalTimeoutMs(),
        (remainingMs, id) => approvalIdStorage.run(id, () => fn(remainingMs)),
        {
          operation: meta.operation,
          target: meta.target,
          client,
          risk: meta.risk,
          isMutating: meta.isMutating,
          maxPending,
          denyCooldownMs,
          onClientPaused,
        },
      ),
    );

    if (result === "deny") {
      PermissionManager.approvalQueue.recordDenial(dedupeKey, client, onClientPaused);
    }

    return result;
  }
}

const diffContent = new Map<string, string>();
let diffEmitter: vscode.EventEmitter<vscode.Uri> | undefined;

export function registerDiffContentProvider(context: vscode.ExtensionContext): void {
  diffEmitter = new vscode.EventEmitter<vscode.Uri>();
  const provider: vscode.TextDocumentContentProvider = {
    onDidChange: diffEmitter.event,
    provideTextDocumentContent(uri: vscode.Uri): string {
      return diffContent.get(uri.toString()) ?? "";
    },
  };
  context.subscriptions.push(
    diffEmitter,
    vscode.workspace.registerTextDocumentContentProvider("workspacemcp-diff", provider),
  );
}

async function showWriteDiffPreview(
  relativePath: string,
  currentContent: string,
  newContent: string,
): Promise<string[]> {
  const nonce = randomUUID().slice(0, 8);
  const originalUri = vscode.Uri.parse(
    `workspacemcp-diff:original/${nonce}/${encodeURIComponent(relativePath)}`,
  );
  const modifiedUri = vscode.Uri.parse(
    `workspacemcp-diff:modified/${nonce}/${encodeURIComponent(relativePath)}`,
  );

  const keys = [originalUri.toString(), modifiedUri.toString()];
  diffContent.set(keys[0], currentContent);
  diffContent.set(keys[1], newContent);
  diffEmitter?.fire(originalUri);
  diffEmitter?.fire(modifiedUri);

  try {
    await vscode.commands.executeCommand(
      "vscode.diff",
      originalUri,
      modifiedUri,
      `WorkspaceMCP: ${relativePath}`,
      { preserveFocus: true },
    );
  } catch {
    // Best-effort diff editor
  }
  return keys;
}

async function closeDiffPreviewTabs(keys: string[]): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  const keySet = new Set(keys);
  try {
    const toClose: vscode.Tab[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input as
          { original?: vscode.Uri; modified?: vscode.Uri; uri?: vscode.Uri } | undefined;
        const uris = [
          input?.original?.toString(),
          input?.modified?.toString(),
          input?.uri?.toString(),
        ];
        if (uris.some((u) => u && keySet.has(u))) {
          toClose.push(tab);
        }
      }
    }
    if (toClose.length > 0) {
      await vscode.window.tabGroups.close(toClose, true);
    }
  } catch {
    // ignore tab close errors
  }
}

export function formatChangePreview(before: string, after: string): string {
  if (before === after) {
    return "(No line changes detected.)";
  }
  const patch = createTwoFilesPatch("before", "after", before, after, "", "", { context: 2 });
  const rawLines = patch.split(/\r?\n/).slice(4); // skip --- / +++ / === headers
  let added = 0;
  let removed = 0;
  for (const line of rawLines) {
    if (line.startsWith("+")) {
      added++;
    } else if (line.startsWith("-")) {
      removed++;
    }
  }

  const maxShow = 40;
  const shownLines = rawLines.slice(0, maxShow);
  if (rawLines.length > maxShow) {
    shownLines.push("…");
  }
  const summary = `(${removed} line(s) removed, ${added} line(s) added)`;
  return `${summary}\n${shownLines.join("\n")}`;
}

function formatDeleteDirectoryBody(preview: DirectoryDeletePreview, clientLabel: string): string {
  const header = preview.isEmpty
    ? "WorkspaceMCP — Delete Folder"
    : "WorkspaceMCP — HIGH RISK: DELETE FOLDER";

  if (preview.isEmpty) {
    return [
      header,
      "",
      `${clientLabel} wants to delete:`,
      "",
      preview.relativePath,
      "",
      "The folder is empty.",
      "",
      "The folder has NOT been deleted yet.",
    ].join("\n");
  }

  if (isLargeDirectoryTree(preview)) {
    return [
      header,
      "",
      "Folder:",
      "",
      preview.relativePath,
      "",
      "Contents:",
      "",
      `${preview.fileCount} files`,
      `${preview.directoryCount} directories`,
      "",
      `Estimated deletion: ${preview.totalEntries} filesystem entries`,
      "",
      "Deleting this folder will remove all of its contents.",
      "",
      "This operation cannot be undone by WorkspaceMCP.",
      "",
      "The folder has NOT been deleted yet.",
    ].join("\n");
  }

  const listing = preview.samplePaths.map((p) => p).join("\n");
  const more =
    preview.totalEntries > preview.samplePaths.length
      ? `\n… and ${preview.totalEntries - preview.samplePaths.length} more`
      : "";

  return [
    header,
    "",
    `${clientLabel} wants to delete:`,
    "",
    preview.relativePath,
    "",
    "This folder contains:",
    "",
    listing + more,
    "",
    "Total:",
    `${preview.fileCount} files`,
    `${preview.directoryCount} directories`,
    "",
    "Deleting this folder will remove all of its contents.",
    "",
    "This operation cannot be undone by WorkspaceMCP.",
    "",
    "The folder has NOT been deleted yet.",
  ].join("\n");
}
