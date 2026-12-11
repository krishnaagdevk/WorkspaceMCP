import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { WorkspaceMCPError } from "../core/errors.js";
import { WorkspacePathError } from "../workspace/filesystem.js";
import type { WorkspaceManager, ResolvedWorkspacePath } from "./workspaceManager.js";
import {
  evaluateSensitivePath,
  isSensitiveDirectoryPath,
  requiresReadPermission,
  normalizeRelativePath,
} from "./sensitivePathDetector.js";
import { isProtectedPath, protectedPathMessage } from "./protectedPaths.js";
import type { WorkspaceMCPLimits } from "../config/limits.js";
import { isLikelyBinaryBuffer, detectMimeHint } from "../filesystem/binary.js";

export type FileOperation =
  "read" | "search" | "write" | "create" | "delete" | "create_directory" | "delete_directory";

export interface PathClassification {
  sensitive: boolean;
  hardDenied: boolean;
  matchedRule?: string;
  protected: boolean;
  requiresReadPrompt: boolean;
}

export function getConfiguredSensitiveRules(): { askPatterns: string[]; denyPatterns: string[] } {
  try {
    const cfg = vscode.workspace.getConfiguration("workspacemcp");
    const ask = cfg.get<string[]>("sensitive.askPatterns", []);
    const deny = cfg.get<string[]>("sensitive.denyPatterns", []);
    return {
      askPatterns: Array.isArray(ask) ? ask : [],
      denyPatterns: Array.isArray(deny) ? deny : [],
    };
  } catch {
    return { askPatterns: [], denyPatterns: [] };
  }
}

export class SecurityEngine {
  constructor(
    private readonly workspace: WorkspaceManager,
    readonly limits: WorkspaceMCPLimits,
  ) {}

  async resolveRealRelativePath(relativePath: string): Promise<string | undefined> {
    try {
      const resolved = await this.workspace.resolve(relativePath);
      const abs = await resolved.fs.resolveRelativePath(resolved.relativePath);
      const realAbs = await fs.realpath(abs).catch(() => abs);
      const rootReal = await fs.realpath(resolved.fs.root).catch(() => resolved.fs.root);
      const rel = path.relative(rootReal, realAbs);
      if (rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
        return normalizeRelativePath(rel);
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  classify(relativePath: string, realRelativePath?: string): PathClassification {
    const display = normalizeRelativePath(relativePath);
    const { askPatterns, denyPatterns } = getConfiguredSensitiveRules();
    const evalRes = evaluateSensitivePath(display, {
      askPatterns,
      denyPatterns,
      realRelativePath,
    });
    const dirSensitive = isSensitiveDirectoryPath(display, askPatterns, denyPatterns);
    const dirRealSensitive = realRelativePath
      ? isSensitiveDirectoryPath(realRelativePath, askPatterns, denyPatterns)
      : false;
    return {
      sensitive: evalRes.sensitive || dirSensitive || dirRealSensitive,
      hardDenied: evalRes.hardDenied,
      matchedRule: evalRes.matchedRule,
      protected: false,
      requiresReadPrompt:
        evalRes.sensitive ||
        requiresReadPermission(display, askPatterns) ||
        (realRelativePath ? requiresReadPermission(realRelativePath, askPatterns) : false),
    };
  }

  assertNotHardDenied(relativePath: string, realRelativePath?: string): PathClassification {
    const info = this.classify(relativePath, realRelativePath);
    if (info.hardDenied) {
      throw new WorkspaceMCPError(
        "SENSITIVE_ACCESS_DENIED",
        "This file is blocked by your WorkspaceMCP deny rules. Do not try other tools to read it.",
      );
    }
    return info;
  }

  assertNotProtected(relativePath: string, operation: FileOperation): void {
    const picked = this.workspace.pickRootForRelative(relativePath);
    const inner = picked.relativePath;

    if (
      (operation === "delete_directory" || operation === "delete") &&
      isProtectedPath(inner, "delete")
    ) {
      throw new WorkspaceMCPError("PROTECTED_PATH", protectedPathMessage(inner));
    }
    if ((operation === "write" || operation === "create") && isProtectedPath(inner, "write")) {
      throw new WorkspaceMCPError("PROTECTED_PATH", protectedPathMessage(inner));
    }
  }

  async resolvePath(relativePath: string): Promise<ResolvedWorkspacePath> {
    try {
      return await this.workspace.resolve(relativePath);
    } catch (err) {
      throw mapPathError(err);
    }
  }

  async validateRead(relativePath: string): Promise<ResolvedWorkspacePath & { size: number }> {
    const resolved = await this.resolvePath(relativePath);
    const stat = await resolved.fs.statRelative(resolved.relativePath);
    if (stat.isDirectory()) {
      throw new WorkspaceMCPError(
        "FILE_IS_DIRECTORY",
        `Path is a directory, not a file: ${resolved.displayPath}`,
      );
    }
    if (stat.size > this.limits.maxReadFileSize) {
      throw new WorkspaceMCPError(
        "FILE_TOO_LARGE",
        `File exceeds WorkspaceMCP's maximum readable size (${this.limits.maxReadFileSize} bytes).`,
      );
    }
    return { ...resolved, size: stat.size };
  }

  async readTextOrBinaryMetadata(
    relativePath: string,
  ): Promise<{ kind: "text"; content: string } | { kind: "binary"; meta: string }> {
    const validated = await this.validateRead(relativePath);
    const abs = await validated.fs.resolveRelativePath(validated.relativePath);
    const buf = await fs.readFile(abs);
    if (isLikelyBinaryBuffer(buf)) {
      const mime = detectMimeHint(validated.displayPath);
      return {
        kind: "binary",
        meta: [
          `Binary file. Text content is not available through read_file.`,
          `Path: ${validated.displayPath}`,
          `Size: ${validated.size} bytes`,
          mime ? `Type hint: ${mime}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }
    return { kind: "text", content: buf.toString("utf8") };
  }

  assertWriteSize(content: string): void {
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > this.limits.maxWriteFileSize) {
      throw new WorkspaceMCPError(
        "FILE_TOO_LARGE",
        `Content exceeds WorkspaceMCP's maximum writable size (${this.limits.maxWriteFileSize} bytes).`,
      );
    }
  }

  mapError(err: unknown): WorkspaceMCPError | Error {
    if (err instanceof WorkspaceMCPError) {
      return err;
    }
    return mapPathError(err);
  }
}

function mapPathError(err: unknown): WorkspaceMCPError {
  if (err instanceof WorkspacePathError) {
    const msg = err.message;
    if (msg.includes("File changed while")) {
      return new WorkspaceMCPError("FILE_CHANGED_DURING_APPROVAL", msg);
    }
    if (msg.includes("symlink")) {
      return new WorkspaceMCPError("SYMLINK_ESCAPE", msg);
    }
    if (msg.includes("outside") || msg.includes("traversal")) {
      return new WorkspaceMCPError("PATH_OUTSIDE_WORKSPACE", msg);
    }
    if (msg.includes("not found")) {
      return new WorkspaceMCPError("FILE_NOT_FOUND", msg);
    }
    if (msg.includes("already exists")) {
      return new WorkspaceMCPError("FILE_ALREADY_EXISTS", msg);
    }
    if (msg.includes("directory")) {
      return new WorkspaceMCPError("FILE_IS_DIRECTORY", msg);
    }
    return new WorkspaceMCPError("PATH_OUTSIDE_WORKSPACE", msg);
  }
  if (err instanceof Error) {
    return new WorkspaceMCPError("OPERATION_NOT_SUPPORTED", err.message);
  }
  return new WorkspaceMCPError("OPERATION_NOT_SUPPORTED", "Operation failed.");
}
