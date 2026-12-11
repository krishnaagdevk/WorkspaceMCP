import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import * as vscode from "vscode";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  WorkspaceMCPError,
  toWorkspaceMCPError,
  toolErrorFromWorkspaceMCP,
  toolErrorMessage,
} from "../core/errors.js";
import { withDeadline } from "../core/deadline.js";
import {
  buildBudgetInfo,
  clampMaxChars,
  DEFAULT_DIFF_MAX_CHARS,
  DEFAULT_SEARCH_MAX_CHARS,
  sliceGitDiffByFiles,
  slicePagedChars,
} from "../core/budget.js";
import type { AppServices } from "../core/appServices.js";
import { contentSha256, fileStatFingerprint } from "../filesystem/contentHash.js";
import {
  buildDirectoryDeletePreview,
  directoryExists,
  missingDirectoryChain,
  pathIsExistingFile,
} from "../workspace/directories.js";
import { searchInWorkspace } from "../workspace/search.js";
import { globWorkspaceFiles } from "../workspace/glob.js";
import {
  applyInsertLines,
  applyPatchHunks,
  applyReplaceRange,
  applySurgicalEdit,
  parseBeginPatch,
  type EditSnapshot,
} from "../workspace/editing.js";
import { applyContentThroughEditorIfOpen } from "../workspace/editorBridge.js";
import { buildReadRequiredError } from "../workspace/readTracker.js";
import { extractFallbackSymbols } from "../workspace/symbolFallback.js";
import { executeChecks } from "../execution/checksRunner.js";
import { detectChecks } from "../execution/checkDetector.js";
import { detectProject } from "../execution/testRunner.js";
import { listCheckpoints } from "../git/checkpoint.js";
import { resolveSessionId, type AuditDecisionSource } from "../audit/auditEngine.js";
import { runShellCommand } from "../execution/commandRunner.js";
import { captureDirectorySnapshot, revertEditBatch } from "../workspace/undoExecutor.js";
import {
  isSensitiveDirectoryPath,
  isSensitivePath,
  normalizeRelativePath,
} from "../security/sensitivePathDetector.js";
import { PermissionManager, runWithApprovalHeartbeat } from "../security/permissionManager.js";
import type { WorkspaceManager } from "../security/workspaceManager.js";
import type { Logger } from "../logger.js";
import { registerExecutionTools } from "./executionTools.js";
import { registerLspTools } from "./lspTools.js";
import { getToolAnnotations } from "./toolDefinitions.js";
import { gitProviderForRoot, type GitContextProvider } from "../git/gitContextProvider.js";
import { readHubRegistry } from "../hub/registry.js";

export interface ToolHandlersContext {
  services: AppServices;
  workspace: WorkspaceManager;
  log: Logger;
  permissions: PermissionManager;
  getClientLabel: () => string;
  onToolCall?: (name: string) => void;
  getProjectHeaderName?: () => string | undefined;
  hubBaseDir?: string;
  projectIdentity?: { slug: string; name: string };
  getSessionId?: () => string | undefined;
  getTokenId?: () => string | undefined;
  getTokenName?: () => string | undefined;
}

export async function buildSessionBootstrapPayload(
  ctx: ToolHandlersContext,
): Promise<Record<string, unknown>> {
  const root = ctx.workspace.primary.root;
  const project = await detectProject(root).catch(() => ({ kind: "unknown" }));
  const branch = await ctx.services.git.branch().catch(() => "");
  const shortStatusRaw = await ctx.services.git.status().catch(() => "");
  const isRepo = Boolean(branch || shortStatusRaw);
  const shortStatus = shortStatusRaw.split(/\r?\n/).slice(0, 15).join("\n").slice(0, 600);
  const mem = await ctx.services.context.getContext();
  const detectedChecks = await detectChecks(root).catch(() => ({ checks: [] }));
  const checkpoints = await listCheckpoints(root, 1).catch(() => []);

  const latestCheckpoint = checkpoints[0] ?? null;
  const handoff = mem.handoff
    ? { ...mem.handoff, automatic: false }
    : {
        done: (mem.recentFiles ?? []).slice(-3).map((f) => `${f.tool} ${f.path}`),
        next_step: mem.activeTask
          ? `Continue ${mem.activeTask}`
          : "Review git status and todos, then state a short plan.",
        open_questions: mem.knownIssues.slice(0, 3),
        checkpoint_id: latestCheckpoint?.id,
        verified: Boolean(mem.lastCheck?.success),
        updatedAt: mem.lastUpdated,
        automatic: true,
      };

  const payload = {
    handoff,
    session: ctx.getSessionId?.() ?? resolveSessionId({ tokenId: ctx.getTokenId?.() }),
    project: {
      name: ctx.projectIdentity?.name ?? ctx.workspace.roots.map((r) => r.name).join(", "),
      kind: project.kind,
    },
    git: {
      isRepo,
      branch: branch || null,
      shortStatus: shortStatus || null,
    },
    context: {
      revision: mem.revision,
      lastUpdated: mem.lastUpdated,
      currentObjective: mem.currentObjective ?? null,
      activeTask: mem.activeTask ?? null,
      taskStatus: mem.taskStatus ?? null,
      todos: mem.todos.slice(0, 5),
      decisions: mem.decisions
        .filter((d) => d.status === "accepted")
        .slice(-5)
        .map((d) => ({ id: d.id, title: d.title, date: d.date })),
    },
    checks: {
      available: detectedChecks.checks.map((c) => c.name),
      lastStatus: mem.lastCheck ?? null,
    },
    latestCheckpoint: checkpoints[0] ?? null,
    rules:
      "Verify stale context with git before acting. Create a checkpoint before multi-file edits. Read before edit; prefer small diffs. Run run_checks after edits. Never retry denied prompts. Update project context before finishing.",
    next_step:
      "Review context/git state, state a short plan, create_checkpoint if editing, and proceed.",
  };

  if (JSON.stringify(payload).length > 4800) {
    payload.git.shortStatus = payload.git.shortStatus
      ? payload.git.shortStatus.slice(0, 200)
      : null;
    payload.context.decisions = payload.context.decisions.slice(-3);
  }
  return payload;
}

export function registerMcpTools(server: McpServer, ctx: ToolHandlersContext): void {
  const security = () => ctx.services.security;
  const editHistory = ctx.services.editHistory;

  server.registerTool(
    "start_session",
    {
      annotations: getToolAnnotations("start_session"),
      description: "Bootstrap session: handoff, project, git, context, checks, rules.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "start_session", undefined, async () => {
        const payload = await buildSessionBootstrapPayload(ctx);
        return okJson(payload);
      }),
  );

  server.registerTool(
    "list_projects",
    {
      annotations: getToolAnnotations("list_projects"),
      description: "List exposed VS Code projects.",
      inputSchema: {},
    },
    async () => {
      return runTool(ctx, "list_projects", undefined, async () => {
        const reg = await readHubRegistry(ctx.hubBaseDir);
        const exposed = Object.values(reg.windows)
          .filter((w) => w.exposed)
          .map((w) => ({
            slug: w.slug,
            name: w.name,
            folder: w.folder,
            branch: w.branch ?? null,
            dirty: w.dirty ?? false,
            exposed: w.exposed,
          }));
        if (exposed.length === 0 && ctx.projectIdentity) {
          exposed.push({
            slug: ctx.projectIdentity.slug,
            name: ctx.projectIdentity.name,
            folder: ctx.workspace.roots[0]?.name ?? ctx.projectIdentity.name,
            branch: null,
            dirty: false,
            exposed: true,
          });
        }
        return okJson({ projects: exposed });
      });
    },
  );

  server.registerTool(
    "read_file",
    {
      annotations: getToolAnnotations("read_file"),
      description:
        "Read a workspace file with line numbers, optional offset/limit, and sha256 caching.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        offset: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional 1-based start line number"),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional maximum number of lines to return (default 400)"),
        if_none_match: z
          .string()
          .optional()
          .describe("Optional sha256 hash; returns 'Unchanged' if file matches"),
        outline: z
          .boolean()
          .optional()
          .describe(
            "When true, return only symbol outline with line numbers instead of full file contents",
          ),
      },
    },
    async ({ path: filePath, offset, limit, if_none_match, outline }) => {
      return runTool(ctx, "read_file", filePath, async () => {
        const resolved = await ctx.services.security.validateRead(filePath);
        const realRel = await ctx.services.security.resolveRealRelativePath(resolved.displayPath);
        const classification = ctx.services.security.assertNotHardDenied(
          resolved.displayPath,
          realRel,
        );
        if (classification.requiresReadPrompt) {
          const decision = await ctx.permissions.requestReadPermission(
            resolved.displayPath,
            "read_file",
            realRel,
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Access denied by the user.");
          }
        }
        const payload = await security().readTextOrBinaryMetadata(resolved.displayPath);
        if (payload.kind === "binary") {
          return ok(payload.meta);
        }
        if (outline) {
          const symbols = extractFallbackSymbols(resolved.displayPath, payload.content);
          return okJson({ path: resolved.displayPath, outline: symbols });
        }
        const formatted = formatReadSlice(resolved.displayPath, payload.content, {
          offset,
          limit,
          ifNoneMatch: if_none_match,
        });
        ctx.services.readTracker.recordRead(resolved.displayPath, formatted.sha256);
        return ok(formatted.text);
      });
    },
  );

  server.registerTool(
    "read_files",
    {
      annotations: getToolAnnotations("read_files"),
      description:
        "Batch-read multiple workspace files in one round-trip within a total character budget.",
      inputSchema: {
        paths: z
          .array(
            z.object({
              path: z.string().describe("Workspace-relative file path"),
              offset: z.number().int().positive().optional(),
              limit: z.number().int().positive().optional(),
              if_none_match: z.string().optional(),
            }),
          )
          .min(1)
          .max(20)
          .describe("List of files to read"),
        max_total_chars: z
          .number()
          .int()
          .positive()
          .max(64000)
          .optional()
          .describe("Total character budget across all files (default 32000)"),
      },
    },
    async ({ paths, max_total_chars }) => {
      return runTool(ctx, "read_files", `${paths.length} file(s)`, async () => {
        const budget = max_total_chars ?? 32000;
        let used = 0;
        const results: Array<{
          path: string;
          text?: string;
          sha256?: string;
          unchanged?: boolean;
          error?: string;
        }> = [];
        const remainingPaths: string[] = [];

        for (const entry of paths) {
          if (used >= budget) {
            remainingPaths.push(entry.path);
            continue;
          }
          try {
            const resolved = await security().validateRead(entry.path);
            const classification = security().classify(resolved.displayPath);
            if (classification.requiresReadPrompt) {
              const decision = await ctx.permissions.requestReadPermission(
                resolved.displayPath,
                "read_files",
              );
              if (decision === "deny") {
                results.push({ path: resolved.displayPath, error: "Access denied by the user." });
                continue;
              }
            }
            const payload = await security().readTextOrBinaryMetadata(resolved.displayPath);
            if (payload.kind === "binary") {
              results.push({ path: resolved.displayPath, text: payload.meta });
              used += payload.meta.length;
              continue;
            }
            const formatted = formatReadSlice(resolved.displayPath, payload.content, {
              offset: entry.offset,
              limit: entry.limit,
              ifNoneMatch: entry.if_none_match,
              maxBytes: Math.min(24000, Math.max(1024, budget - used)),
            });
            ctx.services.readTracker.recordRead(resolved.displayPath, formatted.sha256);
            results.push({
              path: resolved.displayPath,
              sha256: formatted.sha256,
              ...(formatted.unchanged ? { unchanged: true } : { text: formatted.text }),
            });
            used += formatted.text.length;
          } catch (err) {
            results.push({ path: entry.path, error: toolErrorMessage(err) });
          }
        }
        return okJson({
          files: results,
          ...(remainingPaths.length > 0 ? { remaining_paths: remainingPaths } : {}),
          budget: buildBudgetInfo({
            usedChars: used,
            limitChars: budget,
            truncated: remainingPaths.length > 0,
            ...(remainingPaths.length > 0
              ? {
                  next: {
                    paths: remainingPaths.map((p) => ({ path: p })),
                    max_total_chars: budget,
                  },
                }
              : {}),
          }),
        });
      });
    },
  );

  server.registerTool(
    "glob_files",
    {
      annotations: getToolAnnotations("glob_files"),
      description: "Find workspace files matching a glob pattern.",
      inputSchema: {
        pattern: z.string().describe("Glob pattern (e.g. 'src/**/*.ts')"),
        path: z.string().optional().describe("Optional directory scope"),
        maxResults: z.number().int().positive().optional().describe("Max files (default 200)"),
        max_results: z.number().int().positive().optional().describe("Alias of maxResults"),
      },
    },
    async ({ pattern, path: scopePath, maxResults, max_results }) => {
      const effectiveMaxResults = maxResults ?? max_results;
      return runTool(ctx, "glob_files", scopePath ?? pattern, async () => {
        const results: string[] = [];
        let truncated = false;
        if (scopePath) {
          const picked = ctx.workspace.pickRootForRelative(scopePath);
          const res = await globWorkspaceFiles(picked.fs, pattern, {
            scopePath: picked.relativePath,
            maxResults: effectiveMaxResults,
          });
          results.push(...res.files);
          truncated = res.truncated;
        } else {
          for (const fsApi of ctx.workspace.allFilesystems()) {
            const res = await globWorkspaceFiles(fsApi, pattern, {
              maxResults: effectiveMaxResults,
            });
            results.push(...res.files);
            truncated = truncated || res.truncated;
          }
        }
        if (results.length === 0) {
          return ok("No matching files found.");
        }
        return ok(
          `${results.join("\n")}${truncated ? "\n\n(Results truncated. Narrow your pattern or scope.)" : ""}`,
        );
      });
    },
  );

  server.registerTool(
    "search_file",
    {
      annotations: getToolAnnotations("search_file"),
      description: "Search workspace files by text or regex.",
      inputSchema: {
        query: z.string().describe("Text or regex to search for"),
        path: z.string().optional().describe("Optional file or directory scope"),
        isRegex: z.boolean().optional().describe("Treat query as regex"),
        caseSensitive: z.boolean().optional().describe("Case-sensitive match (default true)"),
        include: z.string().optional().describe("Glob filter (e.g. '*.ts')"),
        maxResults: z.number().int().positive().optional().describe("Max matches (default 200)"),
        max_results: z.number().int().positive().optional().describe("Alias of maxResults"),
        context_lines: z.number().int().min(0).max(5).optional().describe("Context lines (0-5)"),
        output_mode: z.enum(["content", "files", "count"]).optional().describe("Output mode"),
        max_chars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Max output chars (default 8000, cap 64000)"),
        offset: z.number().int().min(0).optional().describe("Character offset for paging"),
      },
    },
    async ({
      query,
      path: scopePath,
      isRegex,
      caseSensitive,
      include,
      maxResults,
      max_results,
      context_lines,
      output_mode,
      max_chars,
      offset,
    }) => {
      const effectiveMaxResults = maxResults ?? max_results;
      return runTool(ctx, "search_file", scopePath ?? "(workspace)", async () => {
        let allowSensitive = false;
        if (scopePath) {
          const displayScope = normalizeRelativePath(scopePath);
          await security().resolvePath(displayScope);
          if (isSensitivePath(displayScope) || isSensitiveDirectoryPath(displayScope)) {
            const decision = await ctx.permissions.requestSensitiveSearchPermission(displayScope);
            if (decision === "deny") {
              throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Search denied by the user.");
            }
            allowSensitive = true;
          }
        }

        const respectGitignore = vscode.workspace
          .getConfiguration("workspacemcp")
          .get<boolean>("searchRespectGitignore", true);

        const searchOpts = {
          allowSensitiveTargets: allowSensitive,
          maxFileBytes: ctx.services.security.limits.maxSearchFileSize,
          isRegex,
          caseSensitive,
          include,
          maxResults: effectiveMaxResults,
          contextLines: output_mode === "content" || !output_mode ? context_lines : 0,
          respectGitignore,
        };

        const matches: Awaited<ReturnType<typeof searchInWorkspace>> = [];
        if (scopePath) {
          const picked = ctx.workspace.pickRootForRelative(scopePath);
          matches.push(
            ...(await searchInWorkspace(picked.fs, query, picked.relativePath, searchOpts)),
          );
        } else {
          for (const fsApi of ctx.workspace.allFilesystems()) {
            matches.push(
              ...(await searchInWorkspace(fsApi, query, undefined, {
                ...searchOpts,
                allowSensitiveTargets: false,
              })),
            );
          }
        }

        if (matches.length === 0) {
          return ok("No matches found.");
        }
        if (output_mode === "files") {
          const uniqueFiles = [...new Set(matches.map((m) => m.file))];
          return ok(uniqueFiles.join("\n"));
        }
        if (output_mode === "count") {
          const counts = new Map<string, number>();
          for (const m of matches) {
            counts.set(m.file, (counts.get(m.file) ?? 0) + 1);
          }
          return okJson({
            totalMatches: matches.length,
            files: [...counts.entries()].map(([file, count]) => ({ file, count })),
          });
        }
        const lines = matches.map((m) =>
          m.context && m.context.length > 0
            ? `${m.file}:${m.line}\n${m.context.join("\n")}`
            : `${m.file}:${m.line}\n${m.text}`,
        );
        const fullText = lines.join("\n\n");
        const limitChars = clampMaxChars(max_chars, DEFAULT_SEARCH_MAX_CHARS);
        const paged = slicePagedChars(fullText, offset ?? 0, limitChars);
        if (!paged.truncated) {
          return ok(paged.text);
        }
        const budgetInfo = buildBudgetInfo({
          usedChars: paged.text.length,
          limitChars,
          truncated: true,
          ...(paged.nextOffset !== undefined
            ? {
                next: {
                  query,
                  ...(scopePath ? { path: scopePath } : {}),
                  offset: paged.nextOffset,
                  max_chars: limitChars,
                },
              }
            : {}),
        });
        return ok(`${paged.text}\n\n${JSON.stringify({ budget: budgetInfo })}`);
      });
    },
  );

  server.registerTool(
    "list_directory",
    {
      annotations: getToolAnnotations("list_directory"),
      description: "List files and subdirectories in a workspace folder.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe("Workspace-relative directory path (defaults to workspace root '.')"),
        max_entries: z
          .number()
          .int()
          .positive()
          .max(1000)
          .optional()
          .describe("Maximum entries to return (default 500, max 1000)"),
      },
    },
    async ({ path: dirPath, max_entries }) => {
      const requested = dirPath?.trim() || ".";
      return runTool(ctx, "list_directory", requested, async () => {
        const resolved = await security().resolvePath(requested);
        if (isSensitiveDirectoryPath(resolved.displayPath)) {
          const decision = await ctx.permissions.requestReadPermission(
            resolved.displayPath,
            "list_directory",
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError(
              "USER_PERMISSION_DENIED",
              "Directory listing denied by the user.",
            );
          }
        }
        const { entries, truncated } = await resolved.fs.listDirectory(
          resolved.relativePath,
          max_entries ?? 500,
        );
        return okJson({
          path: resolved.displayPath,
          count: entries.length,
          truncated,
          entries,
        });
      });
    },
  );

  server.registerTool(
    "write_file",
    {
      annotations: getToolAnnotations("write_file"),
      description: "Overwrite an existing file (prefer edit_file for targeted changes).",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        content: z.string().describe("Full new file content"),
        create_if_missing: z
          .boolean()
          .optional()
          .describe(
            "When true and the file does not exist, create it (including parent directories)",
          ),
        include_diagnostics: z
          .boolean()
          .optional()
          .describe("Include VS Code diagnostics for the edited file after writing (default true)"),
      },
    },
    async ({ path: filePath, content, create_if_missing, include_diagnostics }, extra) => {
      return runTool(
        ctx,
        "write_file",
        filePath,
        async () => {
          security().assertWriteSize(content);
          const resolved = await security().resolvePath(filePath);
          const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
          if (snapshot === undefined) {
            if (!create_if_missing) {
              throw new WorkspaceMCPError(
                "FILE_NOT_FOUND",
                "File not found. Pass create_if_missing: true or use create_file.",
              );
            }
            const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
            if (decision === "deny") {
              throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Create denied by the user.");
            }
            const parentDir = parentDirectoryOf(resolved.relativePath);
            const parentDirsToCreate =
              parentDir && parentDir !== "."
                ? await missingDirectoryChain(resolved.fs, parentDir)
                : [];
            await resolved.fs.createFileWithParentsAtomic(
              resolved.relativePath,
              content,
              parentDirsToCreate,
            );
            recordFileChange(ctx, {
              path: resolved.displayPath,
              before: null,
              after: content,
              tool: "write_file",
              existed: false,
              expectedHashAfter: contentSha256(content),
            });
            return ok(`Successfully created ${resolved.displayPath}`);
          }
          assertFileReadIfRequired(ctx, resolved.displayPath, snapshot);
          const contentHashBefore = contentSha256(snapshot);
          const decision = await ctx.permissions.requestWritePermission(
            resolved.displayPath,
            snapshot,
            content,
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Write denied by the user.");
          }
          await resolved.fs.writeFileAtomic(resolved.relativePath, content, {
            expectedContentHash: contentHashBefore,
          });
          recordFileChange(ctx, {
            path: resolved.displayPath,
            before: snapshot,
            after: content,
            tool: "write_file",
            existed: true,
            expectedHashAfter: contentSha256(content),
          });
          const base = `Successfully wrote ${resolved.displayPath}`;
          if (include_diagnostics === false) {
            return ok(base);
          }
          const diags = await collectPostEditDiagnostics([
            {
              absolutePath: resolved.fs.absolutePathForRelative(resolved.relativePath),
              displayPath: resolved.displayPath,
            },
          ]);
          return ok(`${base}\n\n${formatPostEditDiagnostics(diags)}`);
        },
        extra,
      );
    },
  );

  server.registerTool(
    "edit_file",
    {
      annotations: getToolAnnotations("edit_file"),
      description:
        "Edit one file by replacing exact old_string blocks (prefer apply_patch for multiple files).",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        old_string: z
          .string()
          .optional()
          .describe("Exact text block to replace (when not using edits[])"),
        new_string: z.string().optional().describe("Replacement text (when not using edits[])"),
        replace_all: z.boolean().optional().describe("Replace all occurrences (default false)"),
        edits: z
          .array(
            z.object({
              old_string: z.string().describe("Exact text block to replace"),
              new_string: z.string().describe("Replacement text"),
              replace_all: z.boolean().optional(),
            }),
          )
          .min(1)
          .optional()
          .describe("Optional list of sequential replacements to apply atomically in one call"),
        include_diagnostics: z
          .boolean()
          .optional()
          .describe("Include VS Code diagnostics for the edited file after editing (default true)"),
      },
    },
    async (
      { path: filePath, old_string, new_string, replace_all, edits, include_diagnostics },
      extra,
    ) => {
      return runTool(
        ctx,
        "edit_file",
        filePath,
        async () => {
          const editList =
            edits && edits.length > 0
              ? edits
              : old_string !== undefined && new_string !== undefined
                ? [{ old_string, new_string, replace_all }]
                : undefined;
          if (!editList) {
            throw new WorkspaceMCPError(
              "INVALID_ARGUMENT",
              "Provide either (old_string, new_string) or a non-empty edits[] array.",
            );
          }

          const resolved = await security().resolvePath(filePath);
          const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
          if (snapshot === undefined) {
            throw new WorkspaceMCPError(
              "FILE_NOT_FOUND",
              "File not found. Use create_file to create new files.",
            );
          }
          assertFileReadIfRequired(ctx, resolved.displayPath, snapshot);

          let currentContent = snapshot;
          let totalReplacements = 0;
          let totalAdditions = 0;
          let totalRemovals = 0;
          let anyPrefixesStripped = false;
          for (const item of editList) {
            const step = applySurgicalEdit(
              currentContent,
              item.old_string,
              item.new_string,
              item.replace_all ?? false,
            );
            currentContent = step.newContent;
            totalReplacements += step.replacements;
            totalAdditions += step.additions;
            totalRemovals += step.removals;
            if (step.prefixesStripped) {
              anyPrefixesStripped = true;
            }
          }
          security().assertWriteSize(currentContent);

          const decision = await ctx.permissions.requestWritePermission(
            resolved.displayPath,
            snapshot,
            currentContent,
            "edit_file",
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Edit denied by the user.");
          }

          const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
          const writeOrApplyOpen = async (expectedPrev: string, next: string) => {
            const usedEditor = await applyContentThroughEditorIfOpen(absPath, next, expectedPrev);
            if (!usedEditor) {
              await resolved.fs.writeFileAtomic(resolved.relativePath, next, {
                expectedContentHash: contentSha256(expectedPrev),
              });
            }
          };

          await writeOrApplyOpen(snapshot, currentContent);

          recordFileChange(ctx, {
            path: resolved.displayPath,
            before: snapshot,
            after: currentContent,
            tool: "edit_file",
            existed: true,
            expectedHashAfter: contentSha256(currentContent),
          });
          const base = `Edited ${resolved.displayPath} (${totalReplacements} replacement(s), +${totalAdditions}/-${totalRemovals} lines)${
            anyPrefixesStripped ? " [line-number prefixes stripped]" : ""
          }`;
          if (include_diagnostics === false) {
            return ok(base);
          }
          const diags = await collectPostEditDiagnostics([
            {
              absolutePath: resolved.fs.absolutePathForRelative(resolved.relativePath),
              displayPath: resolved.displayPath,
            },
          ]);
          return ok(`${base}\n\n${formatPostEditDiagnostics(diags)}`);
        },
        extra,
      );
    },
  );

  server.registerTool(
    "insert_lines",
    {
      annotations: getToolAnnotations("insert_lines"),
      description:
        "Insert lines after a 0-based line number (0 = top of file) in an existing file.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        after_line: z
          .number()
          .int()
          .min(0)
          .describe("0-based line number after which to insert (0 = start)"),
        text: z.string().describe("Text to insert"),
        include_diagnostics: z.boolean().optional(),
      },
    },
    async ({ path: filePath, after_line, text, include_diagnostics }, extra) => {
      return runTool(
        ctx,
        "insert_lines",
        filePath,
        async () => {
          const resolved = await security().resolvePath(filePath);
          const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
          if (snapshot === undefined) {
            throw new WorkspaceMCPError("FILE_NOT_FOUND", "File not found.");
          }
          assertFileReadIfRequired(ctx, resolved.displayPath, snapshot);
          const { newContent, addedLines } = applyInsertLines(snapshot, after_line, text);
          security().assertWriteSize(newContent);
          const decision = await ctx.permissions.requestWritePermission(
            resolved.displayPath,
            snapshot,
            newContent,
            "insert_lines",
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Insert denied by the user.");
          }
          const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
          const usedEditor = await applyContentThroughEditorIfOpen(absPath, newContent, snapshot);
          if (!usedEditor) {
            await resolved.fs.writeFileAtomic(resolved.relativePath, newContent, {
              expectedContentHash: contentSha256(snapshot),
            });
          }
          recordFileChange(ctx, {
            path: resolved.displayPath,
            before: snapshot,
            after: newContent,
            tool: "insert_lines",
            existed: true,
            expectedHashAfter: contentSha256(newContent),
          });
          const base = `Inserted ${addedLines} line(s) after line ${after_line} in ${resolved.displayPath}`;
          if (include_diagnostics === false) {
            return ok(base);
          }
          const diags = await collectPostEditDiagnostics([
            { absolutePath: absPath, displayPath: resolved.displayPath },
          ]);
          return ok(`${base}\n\n${formatPostEditDiagnostics(diags)}`);
        },
        extra,
      );
    },
  );

  server.registerTool(
    "replace_range",
    {
      annotations: getToolAnnotations("replace_range"),
      description: "Replace an inclusive 1-based line range in an existing file.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        start_line: z.number().int().min(1).describe("1-based start line (inclusive)"),
        end_line: z.number().int().min(1).describe("1-based end line (inclusive)"),
        new_text: z.string().describe("Replacement text"),
        expected_old_text: z
          .string()
          .optional()
          .describe("Optional exact text expected in the range"),
        include_diagnostics: z.boolean().optional(),
      },
    },
    async (
      { path: filePath, start_line, end_line, new_text, expected_old_text, include_diagnostics },
      extra,
    ) => {
      return runTool(
        ctx,
        "replace_range",
        filePath,
        async () => {
          const resolved = await security().resolvePath(filePath);
          const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
          if (snapshot === undefined) {
            throw new WorkspaceMCPError("FILE_NOT_FOUND", "File not found.");
          }
          assertFileReadIfRequired(ctx, resolved.displayPath, snapshot);
          const { newContent, replacedLines, newLines } = applyReplaceRange(
            snapshot,
            start_line,
            end_line,
            new_text,
            expected_old_text,
          );
          security().assertWriteSize(newContent);
          const decision = await ctx.permissions.requestWritePermission(
            resolved.displayPath,
            snapshot,
            newContent,
            "replace_range",
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Replace denied by the user.");
          }
          const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
          const usedEditor = await applyContentThroughEditorIfOpen(absPath, newContent, snapshot);
          if (!usedEditor) {
            await resolved.fs.writeFileAtomic(resolved.relativePath, newContent, {
              expectedContentHash: contentSha256(snapshot),
            });
          }
          recordFileChange(ctx, {
            path: resolved.displayPath,
            before: snapshot,
            after: newContent,
            tool: "replace_range",
            existed: true,
            expectedHashAfter: contentSha256(newContent),
          });
          const base = `Replaced lines ${start_line}-${end_line} (${replacedLines} -> ${newLines} lines) in ${resolved.displayPath}`;
          if (include_diagnostics === false) {
            return ok(base);
          }
          const diags = await collectPostEditDiagnostics([
            { absolutePath: absPath, displayPath: resolved.displayPath },
          ]);
          return ok(`${base}\n\n${formatPostEditDiagnostics(diags)}`);
        },
        extra,
      );
    },
  );

  server.registerTool(
    "apply_and_verify",
    {
      annotations: getToolAnnotations("apply_and_verify"),
      description: "Apply surgical edits[] to a file and immediately run selected project checks.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        edits: z
          .array(
            z.object({
              old_string: z.string(),
              new_string: z.string(),
              replace_all: z.boolean().optional(),
            }),
          )
          .min(1),
        checks: z
          .array(z.enum(["typecheck", "lint", "build", "test"]))
          .optional()
          .describe("Checks to run after editing (default: ['typecheck', 'test'])"),
      },
    },
    async ({ path: filePath, edits, checks }, extra) => {
      return runTool(
        ctx,
        "apply_and_verify",
        filePath,
        async () => {
          const resolved = await security().resolvePath(filePath);
          const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
          if (snapshot === undefined) {
            throw new WorkspaceMCPError("FILE_NOT_FOUND", "File not found.");
          }
          assertFileReadIfRequired(ctx, resolved.displayPath, snapshot);

          let currentContent = snapshot;
          let totalReplacements = 0;
          let totalAdditions = 0;
          let totalRemovals = 0;
          for (const item of edits) {
            const step = applySurgicalEdit(
              currentContent,
              item.old_string,
              item.new_string,
              item.replace_all ?? false,
            );
            currentContent = step.newContent;
            totalReplacements += step.replacements;
            totalAdditions += step.additions;
            totalRemovals += step.removals;
          }
          security().assertWriteSize(currentContent);

          const decision = await ctx.permissions.requestWritePermission(
            resolved.displayPath,
            snapshot,
            currentContent,
            "apply_and_verify",
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Edit denied by the user.");
          }

          const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
          const usedEditor = await applyContentThroughEditorIfOpen(
            absPath,
            currentContent,
            snapshot,
          );
          if (!usedEditor) {
            await resolved.fs.writeFileAtomic(resolved.relativePath, currentContent, {
              expectedContentHash: contentSha256(snapshot),
            });
          }
          recordFileChange(ctx, {
            path: resolved.displayPath,
            before: snapshot,
            after: currentContent,
            tool: "apply_and_verify",
            existed: true,
            expectedHashAfter: contentSha256(currentContent),
          });

          const diags = await collectPostEditDiagnostics([
            { absolutePath: absPath, displayPath: resolved.displayPath },
          ]);
          const limits = ctx.services.executionLimits;
          const cfg = vscode.workspace.getConfiguration("workspacemcp");
          const effectiveShell =
            process.platform === "win32"
              ? cfg.get<string>("execution.defaultShell", "cmd")
              : undefined;
          const verifyRes = await executeChecks({
            root: ctx.workspace.primary.root,
            cwd: ctx.workspace.primary.root,
            which: checks ?? ["typecheck", "test"],
            beforeRun: async (selected) => {
              const decision = await ctx.permissions.authorizeCheckScripts(
                ctx.workspace.primary.root,
                ctx.workspace.primary.root,
                selected,
                "apply_and_verify",
              );
              if (decision === "deny") {
                throw new WorkspaceMCPError(
                  "USER_PERMISSION_DENIED",
                  "Verification script execution denied by the user.",
                );
              }
            },
            runner: (cmd, runCwd, stageTimeout) =>
              runShellCommand({
                command: cmd,
                cwd: runCwd,
                timeoutMs: stageTimeout,
                shell: effectiveShell,
                limits,
                signal: extra?.signal,
              }),
          });
          if (verifyRes.status === "passed" || verifyRes.status === "failed") {
            ctx.services.context.recordCheckResult(verifyRes.status === "passed");
          }
          return okJson({
            edited: resolved.displayPath,
            replacements: totalReplacements,
            additions: totalAdditions,
            removals: totalRemovals,
            diagnostics: formatPostEditDiagnostics(diags),
            verification: verifyRes,
          });
        },
        extra,
      );
    },
  );

  server.registerTool(
    "apply_patch",
    {
      annotations: getToolAnnotations("apply_patch"),
      description: "Apply multi-file patch.",
      inputSchema: {
        patch_text: z.string(),
        dry_run: z.boolean().optional(),
        include_diagnostics: z.boolean().optional(),
      },
    },
    async ({ patch_text, dry_run, include_diagnostics }, extra) => {
      return runTool(
        ctx,
        "apply_patch",
        "(patch)",
        async () => {
          const ops = parseBeginPatch(patch_text);
          if (ops.length === 0) {
            return ok("Patch contained no operations.");
          }

          // Phase 1: Validate all paths, reject duplicates, compute new contents
          const seenTargets = new Set<string>();
          const warnings: string[] = [];
          const dryOperations: Array<{
            path: string;
            action: "edit" | "create" | "delete" | "move";
            added: number;
            removed: number;
            sensitive: boolean;
            move_to?: string;
          }> = [];
          const planned: Array<
            | {
                kind: "update";
                displayPath: string;
                resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
                moveToResolved?: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
                snapshot: string;
                newContent: string;
                hash: string;
                sensitive: boolean;
              }
            | {
                kind: "add";
                displayPath: string;
                resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
                content: string;
                sensitive: boolean;
              }
            | {
                kind: "delete";
                displayPath: string;
                resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
                snapshot: string;
                hash: string;
                sensitive: boolean;
              }
          > = [];

          const registerTarget = (targetPath: string) => {
            const key = targetPath.toLowerCase();
            if (seenTargets.has(key)) {
              throw new WorkspaceMCPError(
                "INVALID_ARGUMENT",
                `Duplicate patch target: ${targetPath}`,
              );
            }
            seenTargets.add(key);
          };

          for (const op of ops) {
            if (op.type === "update") {
              const resolved = await security().resolvePath(op.path);
              registerTarget(resolved.displayPath);
              const sensitive = isSensitivePath(resolved.displayPath);
              if (sensitive) {
                warnings.push(`Sensitive file: ${resolved.displayPath}`);
              }
              const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
              if (snapshot === undefined) {
                throw new WorkspaceMCPError("FILE_NOT_FOUND", `Patch target not found: ${op.path}`);
              }
              assertFileReadIfRequired(ctx, resolved.displayPath, snapshot);
              const newContent = applyPatchHunks(snapshot, op.hunks);
              security().assertWriteSize(newContent);

              let moveToResolved:
                Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>> | undefined;
              let moveSensitive = false;
              if (op.moveTo) {
                const candidate = await security().resolvePath(op.moveTo);
                if (candidate.displayPath !== resolved.displayPath) {
                  registerTarget(candidate.displayPath);
                  security().assertNotProtected(op.path, "delete");
                  security().assertNotProtected(op.moveTo, "write");
                  if (await candidate.fs.fileExists(candidate.relativePath)) {
                    throw new WorkspaceMCPError(
                      "FILE_ALREADY_EXISTS",
                      `Patch move target already exists: ${op.moveTo}`,
                    );
                  }
                  moveToResolved = candidate;
                  moveSensitive = isSensitivePath(candidate.displayPath);
                  if (moveSensitive) {
                    warnings.push(`Sensitive move target: ${candidate.displayPath}`);
                  }
                }
              }

              const oldLines = snapshot.split(/\r?\n/).length;
              const newLines = newContent.split(/\r?\n/).length;
              dryOperations.push({
                path: resolved.displayPath,
                action: moveToResolved ? "move" : "edit",
                added: Math.max(0, newLines - oldLines),
                removed: Math.max(0, oldLines - newLines),
                sensitive: sensitive || moveSensitive,
                ...(moveToResolved ? { move_to: moveToResolved.displayPath } : {}),
              });
              planned.push({
                kind: "update",
                displayPath: resolved.displayPath,
                resolved,
                moveToResolved,
                snapshot,
                newContent,
                hash: contentSha256(snapshot),
                sensitive: sensitive || moveSensitive,
              });
            } else if (op.type === "add") {
              security().assertWriteSize(op.content);
              const resolved = await security().resolvePath(op.path);
              registerTarget(resolved.displayPath);
              const sensitive = isSensitivePath(resolved.displayPath);
              if (sensitive) {
                warnings.push(`Sensitive file creation: ${resolved.displayPath}`);
              }
              if (await resolved.fs.fileExists(resolved.relativePath)) {
                throw new WorkspaceMCPError(
                  "FILE_ALREADY_EXISTS",
                  `File already exists: ${op.path}`,
                );
              }
              dryOperations.push({
                path: resolved.displayPath,
                action: "create",
                added: op.content.split(/\r?\n/).length,
                removed: 0,
                sensitive,
              });
              planned.push({
                kind: "add",
                displayPath: resolved.displayPath,
                resolved,
                content: op.content,
                sensitive,
              });
            } else if (op.type === "delete") {
              security().assertNotProtected(op.path, "delete");
              const resolved = await security().resolvePath(op.path);
              registerTarget(resolved.displayPath);
              const sensitive = isSensitivePath(resolved.displayPath);
              warnings.push(`Deletes file: ${resolved.displayPath}`);
              const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
              if (snapshot === undefined) {
                throw new WorkspaceMCPError(
                  "FILE_NOT_FOUND",
                  `Delete target not found: ${op.path}`,
                );
              }
              dryOperations.push({
                path: resolved.displayPath,
                action: "delete",
                added: 0,
                removed: snapshot.split(/\r?\n/).length,
                sensitive,
              });
              planned.push({
                kind: "delete",
                displayPath: resolved.displayPath,
                resolved,
                snapshot,
                hash: contentSha256(snapshot),
                sensitive,
              });
            }
          }

          if (dry_run) {
            return okJson({ dry_run: true, operations: dryOperations, warnings });
          }

          // Single one-glance summary approval for the whole patch
          const patchDecision = await ctx.permissions.requestPatchBatchPermission(
            planned.map((item) => ({
              path: item.displayPath,
              action:
                item.kind === "add"
                  ? "create"
                  : item.kind === "delete"
                    ? "delete"
                    : item.moveToResolved
                      ? "move"
                      : "edit",
              sensitive: item.sensitive,
              currentContent: item.kind === "add" ? "" : item.snapshot,
              newContent:
                item.kind === "delete" ? "" : item.kind === "add" ? item.content : item.newContent,
            })),
            contentSha256(patch_text),
          );
          if (patchDecision === "deny") {
            throw new WorkspaceMCPError(
              "USER_PERMISSION_DENIED",
              "Multi-file patch denied by the user.",
            );
          }

          // Re-verify all hashes immediately before the first write
          for (const item of planned) {
            if (item.kind === "update" || item.kind === "delete") {
              const current = await item.resolved.fs.readFileIfExists(item.resolved.relativePath);
              if (current === undefined) {
                throw new WorkspaceMCPError(
                  "FILE_NOT_FOUND",
                  `Patch target disappeared before write: ${item.displayPath}`,
                );
              }
              if (contentSha256(current) !== item.hash) {
                throw new WorkspaceMCPError(
                  "FILE_CHANGED_DURING_APPROVAL",
                  `File changed during approval: ${item.displayPath}`,
                );
              }
              if (item.kind === "update" && item.moveToResolved) {
                if (await item.moveToResolved.fs.fileExists(item.moveToResolved.relativePath)) {
                  throw new WorkspaceMCPError(
                    "FILE_ALREADY_EXISTS",
                    `Patch move target appeared during approval: ${item.moveToResolved.displayPath}`,
                  );
                }
              }
            } else if (item.kind === "add") {
              if (await item.resolved.fs.fileExists(item.resolved.relativePath)) {
                throw new WorkspaceMCPError(
                  "FILE_ALREADY_EXISTS",
                  `Patch add target appeared during approval: ${item.displayPath}`,
                );
              }
            }
          }

          // Phase 2: Apply planned operations (rollback already-applied ops if a later step fails)
          const summary: string[] = [];
          const batchId = randomUUID();
          const batchSnapshots: EditSnapshot[] = [];
          try {
            for (const item of planned) {
              if (item.kind === "update") {
                if (item.moveToResolved) {
                  const parentDir = parentDirectoryOf(item.moveToResolved.relativePath);
                  const parents =
                    parentDir && parentDir !== "."
                      ? await missingDirectoryChain(item.moveToResolved.fs, parentDir)
                      : [];
                  await item.moveToResolved.fs.createFileWithParentsAtomic(
                    item.moveToResolved.relativePath,
                    item.newContent,
                    parents,
                  );
                  await item.resolved.fs.deleteFile(item.resolved.relativePath);
                  const now = Date.now();
                  batchSnapshots.push(
                    {
                      path: item.displayPath,
                      previousContent: item.snapshot,
                      existed: true,
                      tool: "apply_patch",
                      timestamp: now,
                      batchId,
                    },
                    {
                      path: item.moveToResolved.displayPath,
                      previousContent: null,
                      expectedHashAfter: contentSha256(item.newContent),
                      existed: false,
                      tool: "apply_patch",
                      timestamp: now,
                      batchId,
                    },
                  );
                  summary.push(`R ${item.displayPath} -> ${item.moveToResolved.displayPath}`);
                } else {
                  await item.resolved.fs.writeFileAtomic(
                    item.resolved.relativePath,
                    item.newContent,
                    {
                      expectedContentHash: item.hash,
                    },
                  );
                  batchSnapshots.push({
                    path: item.displayPath,
                    previousContent: item.snapshot,
                    expectedHashAfter: contentSha256(item.newContent),
                    existed: true,
                    tool: "apply_patch",
                    timestamp: Date.now(),
                    batchId,
                  });
                  summary.push(`M ${item.displayPath}`);
                }
              } else if (item.kind === "add") {
                const parentDir = parentDirectoryOf(item.resolved.relativePath);
                const parents =
                  parentDir && parentDir !== "."
                    ? await missingDirectoryChain(item.resolved.fs, parentDir)
                    : [];
                await item.resolved.fs.createFileWithParentsAtomic(
                  item.resolved.relativePath,
                  item.content,
                  parents,
                );
                batchSnapshots.push({
                  path: item.displayPath,
                  previousContent: null,
                  expectedHashAfter: contentSha256(item.content),
                  existed: false,
                  tool: "apply_patch",
                  timestamp: Date.now(),
                  batchId,
                });
                summary.push(`A ${item.displayPath}`);
              } else if (item.kind === "delete") {
                await item.resolved.fs.deleteFile(item.resolved.relativePath);
                batchSnapshots.push({
                  path: item.displayPath,
                  previousContent: item.snapshot,
                  existed: true,
                  tool: "apply_patch",
                  timestamp: Date.now(),
                  batchId,
                });
                summary.push(`D ${item.displayPath}`);
              }
            }
          } catch (err) {
            if (batchSnapshots.length > 0) {
              try {
                await revertEditBatch(security(), [...batchSnapshots].reverse());
              } catch (rollbackErr) {
                const affected = [...new Set(batchSnapshots.map((s) => s.path))];
                throw new WorkspaceMCPError(
                  "PARTIAL_APPLY",
                  `Patch failed (${err instanceof Error ? err.message : String(err)}) and rollback failed (${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}). Files possibly modified: ${affected.join(", ")}`,
                );
              }
            }
            throw err;
          }
          editHistory.recordBatch(batchSnapshots);

          const clientLabel = ctx.getClientLabel();
          const historyEnabled = vscode.workspace
            .getConfiguration("workspacemcp")
            .get<boolean>("history.enabled", true);
          for (const item of planned) {
            const targetPath =
              item.kind === "update" && item.moveToResolved
                ? item.moveToResolved.displayPath
                : item.displayPath;
            ctx.services.context.recordFileTouch(targetPath, "apply_patch", clientLabel);
            if (historyEnabled) {
              if (item.kind === "update" && item.moveToResolved) {
                ctx.services.fileHistory?.recordChange({
                  path: item.displayPath,
                  before: item.snapshot,
                  after: "",
                  tool: "apply_patch",
                  client: clientLabel,
                  batchId,
                });
                ctx.services.fileHistory?.recordChange({
                  path: item.moveToResolved.displayPath,
                  before: "",
                  after: item.newContent,
                  tool: "apply_patch",
                  client: clientLabel,
                  batchId,
                });
              } else if (item.kind === "update") {
                ctx.services.fileHistory?.recordChange({
                  path: item.displayPath,
                  before: item.snapshot,
                  after: item.newContent,
                  tool: "apply_patch",
                  client: clientLabel,
                  batchId,
                });
              } else if (item.kind === "add") {
                ctx.services.fileHistory?.recordChange({
                  path: item.displayPath,
                  before: "",
                  after: item.content,
                  tool: "apply_patch",
                  client: clientLabel,
                  batchId,
                });
              } else if (item.kind === "delete") {
                ctx.services.fileHistory?.recordChange({
                  path: item.displayPath,
                  before: item.snapshot,
                  after: "",
                  tool: "apply_patch",
                  client: clientLabel,
                  batchId,
                });
              }
            }
          }
          const base = `Patch applied:\n${summary.join("\n")}`;
          if (include_diagnostics === false) {
            return ok(base);
          }
          const diagTargets = planned
            .filter((item) => item.kind !== "delete")
            .map((item) => {
              const targetResolved =
                item.kind === "update" && item.moveToResolved ? item.moveToResolved : item.resolved;
              return {
                absolutePath: targetResolved.fs.absolutePathForRelative(
                  targetResolved.relativePath,
                ),
                displayPath: targetResolved.displayPath,
              };
            });
          const diags = await collectPostEditDiagnostics(diagTargets);
          return ok(`${base}\n\n${formatPostEditDiagnostics(diags)}`);
        },
        extra,
      );
    },
  );

  const authorizeSnapshotRevert = async (
    toolLabel: "undo_edit" | "redo_edit",
    snap: EditSnapshot,
    currentContent: string,
  ) => {
    if (snap.kind === "directory") {
      if (!snap.existed) {
        const resolvedDir = await security().resolvePath(snap.path);
        const preview = await buildDirectoryDeletePreview(
          resolvedDir.fs,
          resolvedDir.relativePath,
        ).catch(() => undefined);
        if (preview) {
          preview.relativePath = snap.path;
          const decision = await ctx.permissions.requestDeleteDirectoryPermission(preview);
          if (decision === "deny") {
            throw new WorkspaceMCPError(
              "USER_PERMISSION_DENIED",
              `${toolLabel} directory delete denied by the user.`,
            );
          }
        }
      } else {
        const decision = await ctx.permissions.requestCreateDirectoryPermission(snap.path);
        if (decision === "deny") {
          throw new WorkspaceMCPError(
            "USER_PERMISSION_DENIED",
            `${toolLabel} directory restore denied by the user.`,
          );
        }
      }
      return;
    }
    if (snap.existed && snap.previousContent !== null) {
      const decision = await ctx.permissions.requestWritePermission(
        snap.path,
        currentContent,
        snap.previousContent,
        toolLabel,
      );
      if (decision === "deny") {
        throw new WorkspaceMCPError("USER_PERMISSION_DENIED", `${toolLabel} denied by the user.`);
      }
    } else {
      const resolved = await security().resolvePath(snap.path);
      if (await resolved.fs.fileExists(resolved.relativePath)) {
        const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new WorkspaceMCPError(
            "USER_PERMISSION_DENIED",
            `${toolLabel} delete denied by the user.`,
          );
        }
      }
    }
  };

  server.registerTool(
    "undo_edit",
    {
      annotations: getToolAnnotations("undo_edit"),
      description:
        "Revert the most recent file or directory edit made by WorkspaceMCP (optionally scoped to a specific file path).",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative file path to undo"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "undo_edit", filePath ?? "(latest)", async () => {
        const target = filePath ? (await security().resolvePath(filePath)).displayPath : undefined;
        const batch = editHistory.popLatestBatch(target);
        if (batch.length === 0) {
          return ok(
            target ? `No edit history found for ${target}.` : "No edit history available to undo.",
          );
        }
        try {
          const { summaries, inverseSnapshots } = await revertEditBatch(
            security(),
            batch,
            (snap, currentContent) => authorizeSnapshotRevert("undo_edit", snap, currentContent),
          );
          if (inverseSnapshots.length > 0) {
            editHistory.pushRedoBatch([...inverseSnapshots].reverse());
          }
          return ok(summaries.join("\n"));
        } catch (err) {
          editHistory.restoreUndoBatch([...batch].reverse());
          throw err;
        }
      });
    },
  );

  server.registerTool(
    "redo_edit",
    {
      annotations: getToolAnnotations("redo_edit"),
      description:
        "Re-apply the most recently undone WorkspaceMCP edit (optionally scoped to a specific file path).",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative file path to redo"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "redo_edit", filePath ?? "(latest)", async () => {
        const target = filePath ? (await security().resolvePath(filePath)).displayPath : undefined;
        const batch = editHistory.popLatestRedoBatch(target);
        if (batch.length === 0) {
          return ok(
            target ? `No undone edit found for ${target}.` : "No undone edit available to redo.",
          );
        }
        try {
          const { summaries, inverseSnapshots } = await revertEditBatch(
            security(),
            batch,
            (snap, currentContent) => authorizeSnapshotRevert("redo_edit", snap, currentContent),
          );
          if (inverseSnapshots.length > 0) {
            editHistory.restoreUndoBatch([...inverseSnapshots].reverse());
          }
          return ok(summaries.join("\n"));
        } catch (err) {
          editHistory.pushRedoBatch([...batch].reverse());
          throw err;
        }
      });
    },
  );

  server.registerTool(
    "create_file",
    {
      annotations: getToolAnnotations("create_file"),
      description: "Create a new file. User approval is required before the file is created.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        content: z.string().describe("Full file content"),
      },
    },
    async ({ path: filePath, content }) => {
      return runTool(ctx, "create_file", filePath, async () => {
        security().assertWriteSize(content);
        const resolved = await security().resolvePath(filePath);
        if (await resolved.fs.fileExists(resolved.relativePath)) {
          throw new WorkspaceMCPError(
            "FILE_ALREADY_EXISTS",
            "File already exists. Use write_file to modify it.",
          );
        }
        if (await directoryExists(resolved.fs, resolved.relativePath)) {
          throw new WorkspaceMCPError(
            "FILE_IS_DIRECTORY",
            "Cannot create file because the target path is an existing directory.",
          );
        }
        const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Create denied by the user.");
        }
        const parentDir = parentDirectoryOf(resolved.relativePath);
        const parentDirsToCreate =
          parentDir && parentDir !== "." ? await missingDirectoryChain(resolved.fs, parentDir) : [];
        await resolved.fs.createFileWithParentsAtomic(
          resolved.relativePath,
          content,
          parentDirsToCreate,
        );
        recordFileChange(ctx, {
          path: resolved.displayPath,
          before: null,
          after: content,
          tool: "create_file",
          existed: false,
          expectedHashAfter: contentSha256(content),
        });
        return ok(`Successfully created ${resolved.displayPath}`);
      });
    },
  );

  server.registerTool(
    "delete_file",
    {
      annotations: getToolAnnotations("delete_file"),
      description: "Delete a workspace file (always prompts).",
      inputSchema: { path: z.string().describe("Workspace-relative file path") },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "delete_file", filePath, async () => {
        security().assertNotProtected(filePath, "delete");
        const resolved = await security().resolvePath(filePath);
        const stat = await resolved.fs.statRelative(resolved.relativePath);
        if (stat.isDirectory()) {
          throw new WorkspaceMCPError(
            "FILE_IS_DIRECTORY",
            "delete_file cannot delete directories. Use delete_directory.",
          );
        }
        const fingerprintBefore = fileStatFingerprint(stat);
        const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new WorkspaceMCPError(
            "USER_PERMISSION_DENIED",
            "File deletion was denied by the user.",
          );
        }
        const statAfter = await resolved.fs
          .statRelative(resolved.relativePath)
          .catch(() => undefined);
        if (!statAfter) {
          throw new WorkspaceMCPError("FILE_NOT_FOUND", "File no longer exists.");
        }
        if (fileStatFingerprint(statAfter) !== fingerprintBefore) {
          throw new WorkspaceMCPError(
            "FILE_CHANGED_DURING_APPROVAL",
            "File changed while the operation was awaiting approval. Deletion was not applied.",
          );
        }
        const srcAbs = resolved.fs.absolutePathForRelative(resolved.relativePath);
        const rawBuf = await fs.readFile(srcAbs).catch(() => undefined);
        await resolved.fs.deleteFile(resolved.relativePath);
        if (rawBuf !== undefined) {
          const isBinary = rawBuf.includes(0);
          recordFileChange(ctx, {
            path: resolved.displayPath,
            before: isBinary ? null : rawBuf.toString("utf8"),
            after: null,
            tool: "delete_file",
            existed: true,
            binary: isBinary,
            previousContentBase64: isBinary ? rawBuf.toString("base64") : undefined,
          });
        } else {
          ctx.services.context.recordFileTouch(
            resolved.displayPath,
            "delete_file",
            ctx.getClientLabel(),
          );
        }
        return ok(`Successfully deleted ${resolved.displayPath}`);
      });
    },
  );

  server.registerTool(
    "move_file",
    {
      annotations: getToolAnnotations("move_file"),
      description: "Move or rename a file within the workspace (supports binary and text files).",
      inputSchema: {
        source_path: z.string().describe("Workspace-relative source file path"),
        destination_path: z.string().describe("Workspace-relative destination file path"),
        overwrite: z
          .boolean()
          .optional()
          .describe("Overwrite destination if it exists (default false)"),
      },
    },
    async ({ source_path, destination_path, overwrite }) => {
      return runTool(ctx, "move_file", `${source_path} -> ${destination_path}`, async () => {
        security().assertNotProtected(source_path, "delete");
        security().assertNotProtected(destination_path, "write");
        const src = await security().validateRead(source_path);
        const dest = await security().resolvePath(destination_path);
        if (src.displayPath === dest.displayPath) {
          return ok(`Source and destination are identical: ${src.displayPath}`);
        }
        const srcStat = await src.fs.statRelative(src.relativePath);
        if (!srcStat.isFile()) {
          throw new WorkspaceMCPError(
            "FILE_IS_DIRECTORY",
            `Source path is a directory: ${source_path}`,
          );
        }
        if (!overwrite && (await dest.fs.fileExists(dest.relativePath))) {
          throw new WorkspaceMCPError(
            "FILE_ALREADY_EXISTS",
            `Destination already exists: ${destination_path}`,
          );
        }

        const readDecision = isSensitivePath(src.displayPath)
          ? await ctx.permissions.requestReadPermission(src.displayPath, "move_file")
          : "allow";
        if (readDecision === "deny") {
          throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Move denied by the user.");
        }
        const createDecision = await ctx.permissions.requestCreatePermission(dest.displayPath);
        if (createDecision === "deny") {
          throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Move denied by the user.");
        }

        const srcAbs = src.fs.absolutePathForRelative(src.relativePath);
        const destAbs = dest.fs.absolutePathForRelative(dest.relativePath);
        const srcBuf = await fs.readFile(srcAbs).catch(() => undefined);
        const destBuf = (await dest.fs.fileExists(dest.relativePath))
          ? await fs.readFile(destAbs).catch(() => undefined)
          : undefined;

        const parentDir = parentDirectoryOf(dest.relativePath);
        const parents =
          parentDir && parentDir !== "." ? await missingDirectoryChain(dest.fs, parentDir) : [];

        if (src.fs === dest.fs) {
          await src.fs.moveFileAtomic(src.relativePath, dest.relativePath, parents, { overwrite });
        } else {
          // Cross-root move in multi-root workspaces
          if (parents.length > 0) {
            await dest.fs.createDirectoriesAtomic(parents);
          }
          await fs.copyFile(srcAbs, destAbs);
          await src.fs.deleteFile(src.relativePath);
        }

        if (srcBuf !== undefined) {
          const batchId = randomUUID();
          const now = Date.now();
          const srcBin = srcBuf.includes(0);
          const destBin = destBuf ? destBuf.includes(0) : false;
          editHistory.recordBatch([
            {
              path: src.displayPath,
              previousContent: srcBin ? null : srcBuf.toString("utf8"),
              ...(srcBin ? { previousContentBase64: srcBuf.toString("base64") } : {}),
              existed: true,
              tool: "move_file",
              timestamp: now,
              batchId,
            },
            {
              path: dest.displayPath,
              previousContent: destBuf && !destBin ? destBuf.toString("utf8") : null,
              ...(destBuf && destBin ? { previousContentBase64: destBuf.toString("base64") } : {}),
              expectedHashAfter: contentSha256(srcBuf),
              existed: destBuf !== undefined,
              tool: "move_file",
              timestamp: now,
              batchId,
            },
          ]);
        }

        ctx.services.context.recordFileTouch(dest.displayPath, "move_file", ctx.getClientLabel());
        return ok(`Moved ${src.displayPath} -> ${dest.displayPath}`);
      });
    },
  );

  server.registerTool(
    "copy_file",
    {
      annotations: getToolAnnotations("copy_file"),
      description: "Copy a file to a new workspace path (supports binary and text files).",
      inputSchema: {
        source_path: z.string().describe("Workspace-relative source file path"),
        destination_path: z.string().describe("Workspace-relative destination file path"),
        overwrite: z
          .boolean()
          .optional()
          .describe("Overwrite destination if it exists (default false)"),
      },
    },
    async ({ source_path, destination_path, overwrite }) => {
      return runTool(ctx, "copy_file", `${source_path} -> ${destination_path}`, async () => {
        security().assertNotProtected(destination_path, "write");
        const src = await security().validateRead(source_path);
        const dest = await security().resolvePath(destination_path);
        if (src.displayPath === dest.displayPath) {
          throw new WorkspaceMCPError(
            "INVALID_ARGUMENT",
            "Source and destination paths must differ.",
          );
        }
        const srcStat = await src.fs.statRelative(src.relativePath);
        if (!srcStat.isFile()) {
          throw new WorkspaceMCPError(
            "FILE_IS_DIRECTORY",
            `Source path is a directory: ${source_path}`,
          );
        }
        if (!overwrite && (await dest.fs.fileExists(dest.relativePath))) {
          throw new WorkspaceMCPError(
            "FILE_ALREADY_EXISTS",
            `Destination already exists: ${destination_path}`,
          );
        }

        if (isSensitivePath(src.displayPath)) {
          const readDecision = await ctx.permissions.requestReadPermission(
            src.displayPath,
            "copy_file",
          );
          if (readDecision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Copy denied by the user.");
          }
        }
        const createDecision = await ctx.permissions.requestCreatePermission(dest.displayPath);
        if (createDecision === "deny") {
          throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Copy denied by the user.");
        }

        const srcAbs = src.fs.absolutePathForRelative(src.relativePath);
        const destAbs = dest.fs.absolutePathForRelative(dest.relativePath);
        const destBuf = (await dest.fs.fileExists(dest.relativePath))
          ? await fs.readFile(destAbs).catch(() => undefined)
          : undefined;

        const parentDir = parentDirectoryOf(dest.relativePath);
        const parents =
          parentDir && parentDir !== "." ? await missingDirectoryChain(dest.fs, parentDir) : [];

        if (src.fs === dest.fs) {
          await src.fs.copyFileAtomic(src.relativePath, dest.relativePath, parents, { overwrite });
        } else {
          if (parents.length > 0) {
            await dest.fs.createDirectoriesAtomic(parents);
          }
          await fs.copyFile(srcAbs, destAbs);
        }

        const copiedBuf = await fs.readFile(destAbs).catch(() => undefined);
        const destBin = destBuf ? destBuf.includes(0) : false;
        editHistory.record({
          path: dest.displayPath,
          previousContent: destBuf && !destBin ? destBuf.toString("utf8") : null,
          ...(destBuf && destBin ? { previousContentBase64: destBuf.toString("base64") } : {}),
          ...(copiedBuf ? { expectedHashAfter: contentSha256(copiedBuf) } : {}),
          existed: destBuf !== undefined,
          tool: "copy_file",
          timestamp: Date.now(),
        });

        ctx.services.context.recordFileTouch(dest.displayPath, "copy_file", ctx.getClientLabel());
        return ok(`Copied ${src.displayPath} -> ${dest.displayPath}`);
      });
    },
  );

  server.registerTool(
    "create_directory",
    {
      annotations: getToolAnnotations("create_directory"),
      description: "Create a directory. User approval is required before any directory is created.",
      inputSchema: { path: z.string().describe("Workspace-relative directory path") },
    },
    async ({ path: dirPath }) => {
      return runTool(ctx, "create_directory", dirPath, async () => {
        const resolved = await security().resolvePath(dirPath);
        if (await pathIsExistingFile(resolved.fs, resolved.relativePath)) {
          throw new WorkspaceMCPError(
            "PATH_IS_FILE",
            "Cannot create directory because the target path is an existing file.",
          );
        }
        if (await directoryExists(resolved.fs, resolved.relativePath)) {
          return ok("Directory already exists.");
        }
        const decision = await ctx.permissions.requestCreateDirectoryPermission(
          resolved.displayPath,
        );
        if (decision === "deny") {
          throw new WorkspaceMCPError(
            "USER_PERMISSION_DENIED",
            "Directory creation was denied by the user.",
          );
        }
        const directoriesToCreate = await missingDirectoryChain(resolved.fs, resolved.relativePath);
        if (directoriesToCreate.length === 0) {
          return ok("Directory already exists.");
        }
        await resolved.fs.createDirectoriesAtomic(directoriesToCreate);
        editHistory.record({
          kind: "directory",
          path: resolved.displayPath,
          previousContent: null,
          existed: false,
          tool: "create_directory",
          timestamp: Date.now(),
          createdDirectories: directoriesToCreate,
        });
        return ok(`Successfully created directory ${resolved.displayPath}`);
      });
    },
  );

  server.registerTool(
    "delete_directory",
    {
      annotations: getToolAnnotations("delete_directory"),
      description:
        "Delete a directory and its contents. Always requires explicit high-risk user approval.",
      inputSchema: { path: z.string().describe("Workspace-relative directory path") },
    },
    async ({ path: dirPath }) => {
      return runTool(ctx, "delete_directory", dirPath, async () => {
        security().assertNotProtected(dirPath, "delete_directory");
        const resolved = await security().resolvePath(dirPath);
        const preview = await buildDirectoryDeletePreview(resolved.fs, resolved.relativePath);
        preview.relativePath = resolved.displayPath;
        const decision = await ctx.permissions.requestDeleteDirectoryPermission(preview);
        if (decision === "deny") {
          throw new WorkspaceMCPError(
            "USER_PERMISSION_DENIED",
            "Directory deletion was denied by the user.",
          );
        }
        const dirSnapshot = await captureDirectorySnapshot(
          resolved.fs,
          resolved.relativePath,
        ).catch(() => undefined);
        await resolved.fs.deleteDirectoryRecursive(resolved.relativePath);
        if (dirSnapshot) {
          editHistory.record({
            kind: "directory",
            path: resolved.displayPath,
            previousContent: null,
            existed: true,
            tool: "delete_directory",
            timestamp: Date.now(),
            deletedDirectories: dirSnapshot.deletedDirectories,
            deletedFiles: dirSnapshot.deletedFiles,
          });
        }
        return ok(`Successfully deleted directory ${resolved.displayPath}`);
      });
    },
  );

  registerGitTools(server, ctx);
  registerContextTools(server, ctx);

  server.registerTool(
    "get_file_history",
    {
      annotations: getToolAnnotations("get_file_history"),
      description: "Returns recent AI edit history revisions for a workspace file (metadata only).",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max revisions to return (default 20)"),
      },
    },
    async ({ path: filePath, limit }, extra) => {
      return runTool(
        ctx,
        "get_file_history",
        filePath,
        async () => {
          const resolved = await security().resolvePath(filePath);
          const revisions =
            ctx.services.fileHistory?.getRevisions(resolved.displayPath, limit ?? 20) ?? [];
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ path: resolved.displayPath, revisions }, null, 2),
              },
            ],
          };
        },
        extra,
      );
    },
  );

  server.registerTool(
    "restore_file_version",
    {
      annotations: getToolAnnotations("restore_file_version"),
      description:
        "Restores a workspace file to a specific revision from WorkspaceMCP AI edit history.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        revision_id: z.string().describe("Revision ID from get_file_history"),
      },
    },
    async ({ path: filePath, revision_id }, extra) => {
      return runTool(
        ctx,
        "restore_file_version",
        filePath,
        async () => {
          const resolved = await security().resolvePath(filePath);
          const rev = ctx.services.fileHistory?.getRevisionById(revision_id);
          if (!rev || rev.path !== resolved.displayPath) {
            throw new WorkspaceMCPError(
              "FILE_NOT_FOUND",
              `Revision '${revision_id}' not found for ${resolved.displayPath}.`,
            );
          }
          const targetContent = await ctx.services.fileHistory?.readBlob(rev.afterHash);
          if (targetContent === undefined) {
            throw new WorkspaceMCPError(
              "OPERATION_NOT_SUPPORTED",
              "Revision content is not available.",
            );
          }
          const existingBefore = await resolved.fs.readFileIfExists(resolved.relativePath);
          const current = existingBefore ?? "";
          const decision = await ctx.permissions.requestWritePermission(
            resolved.displayPath,
            current,
            targetContent,
            "restore_file_version",
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Restore denied by the user.");
          }
          await resolved.fs.writeFileAtomic(
            resolved.relativePath,
            targetContent,
            existingBefore !== undefined
              ? { expectedContentHash: contentSha256(existingBefore) }
              : undefined,
          );
          recordFileChange(ctx, {
            path: resolved.displayPath,
            before: current,
            after: targetContent,
            tool: "restore_file_version",
            existed: true,
            expectedHashAfter: contentSha256(targetContent),
            note: `Restored revision ${revision_id}`,
          });
          return ok(`Restored ${resolved.displayPath} to revision ${revision_id}.`);
        },
        extra,
      );
    },
  );

  registerExecutionTools(server, ctx);
  registerLspTools(server, ctx);
}

export function gitForRoot(ctx: ToolHandlersContext, rootName?: string): GitContextProvider {
  if (!rootName?.trim()) {
    return ctx.services.git;
  }
  const found = ctx.workspace.roots.find((r) => r.name === rootName.trim());
  if (!found) {
    throw new WorkspaceMCPError(
      "INVALID_ARGUMENT",
      `Unknown workspace root "${rootName}". Available: ${ctx.workspace.roots.map((r) => r.name).join(", ")}`,
    );
  }
  return gitProviderForRoot(found.path);
}

function registerGitTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "git_status",
    {
      annotations: getToolAnnotations("git_status"),
      description: "Read-only git status for a workspace root (defaults to primary).",
      inputSchema: {
        root: z
          .string()
          .optional()
          .describe("Optional workspace folder name in multi-root workspaces"),
      },
    },
    async ({ root }) =>
      runTool(ctx, "git_status", root, async () => ok(await gitForRoot(ctx, root).status())),
  );

  server.registerTool(
    "git_branch",
    {
      annotations: getToolAnnotations("git_branch"),
      description: "Read-only current git branch metadata.",
      inputSchema: {
        root: z
          .string()
          .optional()
          .describe("Optional workspace folder name in multi-root workspaces"),
      },
    },
    async ({ root }) =>
      runTool(ctx, "git_branch", root, async () => ok(await gitForRoot(ctx, root).branch())),
  );

  server.registerTool(
    "git_diff",
    {
      annotations: getToolAnnotations("git_diff"),
      description: "Read-only bounded git diff. Sensitive paths require read approval.",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative path scope"),
        root: z
          .string()
          .optional()
          .describe("Optional workspace folder name in multi-root workspaces"),
        max_chars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Max output chars (default 12000, cap 64000)"),
        offset: z.number().int().min(0).optional().describe("File/char offset for paging"),
      },
    },
    async ({ path: scope, root, max_chars, offset }) => {
      return runTool(ctx, "git_diff", scope, async () => {
        let includeSensitive = false;
        if (scope && isSensitivePath(normalizeRelativePath(scope))) {
          const decision = await ctx.permissions.requestReadPermission(
            normalizeRelativePath(scope),
            "git_diff",
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Diff denied by the user.");
          }
          includeSensitive = true;
        }
        const text = await gitForRoot(ctx, root).diff(scope, includeSensitive);
        const limitChars = clampMaxChars(max_chars, DEFAULT_DIFF_MAX_CHARS);
        const sliced = sliceGitDiffByFiles(text, offset ?? 0, limitChars);
        if (!sliced.truncated) {
          return ok(sliced.text);
        }
        const budgetInfo = buildBudgetInfo({
          usedChars: sliced.text.length,
          limitChars,
          truncated: true,
          ...(sliced.nextOffset !== undefined
            ? {
                next: {
                  ...(scope ? { path: scope } : {}),
                  ...(root ? { root } : {}),
                  offset: sliced.nextOffset,
                  max_chars: limitChars,
                },
              }
            : {}),
        });
        return ok(`${sliced.text}\n\n${JSON.stringify({ budget: budgetInfo })}`);
      });
    },
  );

  server.registerTool(
    "git_blame",
    {
      annotations: getToolAnnotations("git_blame"),
      description:
        "Show line-by-line git blame (commit, author, date) for a workspace file (max 200 lines).",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        start_line: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-based start line (default 1)"),
        end_line: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-based end line (max start_line + 199)"),
      },
    },
    async ({ path: filePath, start_line, end_line }) => {
      return runTool(ctx, "git_blame", filePath, async () => {
        const resolved = await ctx.services.security.validateRead(filePath);
        const classification = ctx.services.security.classify(resolved.displayPath);
        if (classification.requiresReadPrompt) {
          const decision = await ctx.permissions.requestReadPermission(
            resolved.displayPath,
            "git_blame",
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Blame denied by the user.");
          }
        }
        const git = gitProviderForRoot(resolved.fs.root);
        return ok(await git.blame(resolved.relativePath, start_line, end_line));
      });
    },
  );
}

function registerContextTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_project_context",
    {
      annotations: getToolAnnotations("get_project_context"),
      description: "Get project context.",
      inputSchema: {
        query: z.string().optional(),
        tags: z.array(z.string()).optional(),
        section: z.enum(["summary", "decisions", "todos", "issues", "files", "history"]).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async ({ query, tags, section, limit }) =>
      runTool(ctx, "get_project_context", undefined, async () => {
        const result = await ctx.services.context.queryContext({ query, tags, section, limit });
        return okJson(result);
      }),
  );

  server.registerTool(
    "update_project_context",
    {
      annotations: getToolAnnotations("update_project_context"),
      description: "Update project context.",
      inputSchema: {
        expected_revision: z.number().int().optional(),
        projectSummary: z.string().optional(),
        currentObjective: z.string().optional(),
        activeTask: z.string().optional(),
        taskStatus: z.enum(["pending", "in_progress", "done"]).optional(),
        importantFiles: z
          .array(
            z.object({
              path: z.string(),
              purpose: z.string().optional(),
              importance: z.string().optional(),
            }),
          )
          .optional(),
        knownIssues: z.array(z.string()).optional(),
        todos: z.array(z.string()).optional(),
        todos_add: z.array(z.string()).optional(),
        todos_done: z.array(z.string()).optional(),
        architectureNotes: z.string().optional(),
        conventions: z.string().optional(),
        handoff: z
          .object({
            done: z.array(z.string()),
            next_step: z.string(),
            open_questions: z.array(z.string()).optional(),
            checkpoint_id: z.string().optional(),
            verified: z.boolean(),
          })
          .optional(),
      },
    },
    async ({ expected_revision, todos_add, todos_done, handoff, ...patch }) =>
      runTool(ctx, "update_project_context", undefined, async () => {
        const clientLabel = ctx.getClientLabel();
        const updated = await ctx.services.context.updateContext(
          {
            ...patch,
            todosAdd: todos_add,
            todosDone: todos_done,
            expectedRevision: expected_revision,
            ...(handoff
              ? {
                  handoff: {
                    done: handoff.done,
                    next_step: handoff.next_step,
                    open_questions: handoff.open_questions ?? [],
                    checkpoint_id: handoff.checkpoint_id,
                    verified: handoff.verified,
                    updatedAt: new Date().toISOString(),
                    updatedBy: clientLabel,
                  },
                }
              : {}),
          },
          clientLabel,
        );
        let warning: string | undefined;
        if (patch.taskStatus === "done") {
          const check = updated.lastCheck;
          const latestEditTs = updated.recentFiles?.[0]?.timestamp;
          if (!check) {
            warning = "Task marked done, but no run_checks/run_tests result has been recorded.";
          } else if (!check.success) {
            warning = "Task marked done, but the last recorded check failed.";
          } else if (latestEditTs && Date.parse(check.timestamp) < Date.parse(latestEditTs)) {
            warning = "Task marked done, but files were edited after the last recorded check.";
          }
        }
        return okJson({
          ...updated,
          workspaceRoots: updated.workspaceRoots.map((r) => r.split(/[\\/]/).pop() || r),
          history: updated.history.slice(-20),
          ...(warning ? { warning } : {}),
        });
      }),
  );

  server.registerTool(
    "add_project_decision",
    {
      annotations: getToolAnnotations("add_project_decision"),
      description: "Record project decision.",
      inputSchema: {
        title: z.string().min(1),
        reason: z.string().optional(),
        tags: z.array(z.string()).optional(),
        status: z.enum(["proposed", "accepted", "superseded"]).optional(),
        supersedes: z.string().optional(),
      },
    },
    async ({ title, reason, tags, status, supersedes }) =>
      runTool(ctx, "add_project_decision", title, async () => {
        const updated = await ctx.services.context.addDecision(
          { title, reason, tags, status, supersedes },
          ctx.getClientLabel(),
        );
        return okJson({
          ...updated,
          workspaceRoots: updated.workspaceRoots.map((r) => r.split(/[\\/]/).pop() || r),
          history: updated.history.slice(-20),
        });
      }),
  );
}

export interface ToolProgressExtra {
  _meta?: { progressToken?: string | number };
  signal?: AbortSignal;
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; message?: string };
  }) => Promise<void>;
}

function recordFileChange(
  ctx: ToolHandlersContext,
  input: {
    path: string;
    before: string | null;
    after: string | null;
    tool: string;
    existed: boolean;
    expectedHashAfter?: string;
    binary?: boolean;
    previousContentBase64?: string;
    batchId?: string;
    note?: string;
  },
): void {
  const client = ctx.getClientLabel();
  ctx.services.editHistory.record({
    path: input.path,
    previousContent: input.before,
    ...(input.previousContentBase64 ? { previousContentBase64: input.previousContentBase64 } : {}),
    ...(input.expectedHashAfter ? { expectedHashAfter: input.expectedHashAfter } : {}),
    existed: input.existed,
    tool: input.tool,
    timestamp: Date.now(),
    ...(input.batchId ? { batchId: input.batchId } : {}),
  });
  const historyEnabled = vscode.workspace
    .getConfiguration("workspacemcp")
    .get<boolean>("history.enabled", true);
  if (historyEnabled) {
    ctx.services.fileHistory?.recordChange({
      path: input.path,
      before: input.before,
      after: input.after,
      tool: input.tool,
      client,
      batchId: input.batchId,
      note: input.note,
      binary: input.binary,
    });
  }
  if (input.expectedHashAfter) {
    ctx.services.readTracker.recordRead(input.path, input.expectedHashAfter);
  }
  ctx.services.context.recordFileTouch(input.path, input.tool, client);
}

function assertFileReadIfRequired(
  ctx: ToolHandlersContext,
  displayPath: string,
  currentContent: string,
): void {
  ctx.services.security.assertNotHardDenied(displayPath);
  const requireRead = vscode.workspace
    .getConfiguration("workspacemcp")
    .get<boolean>("edit.requireRead", true);
  if (!requireRead) {
    return;
  }
  const currentHash = contentSha256(currentContent);
  const status = ctx.services.readTracker.check(displayPath, currentHash);
  if (status !== "ok") {
    throw buildReadRequiredError(displayPath, status, currentContent, currentHash);
  }
}

export function defaultToolDeadlineMs(operation: string): number {
  if (operation.startsWith("git_")) {
    return 15_000;
  }
  if (operation === "get_repo_map") {
    return 30_000;
  }
  if (operation.startsWith("lsp_") || operation === "format_file") {
    return 10_000;
  }
  if (
    operation === "run_command" ||
    operation === "run_tests" ||
    operation === "wait_for_process_output" ||
    operation === "wait_for_local_server"
  ) {
    return 180_000;
  }
  return 120_000;
}

function shouldEchoProjectHeader(ctx: ToolHandlersContext): string | undefined {
  if (ctx.getProjectHeaderName) {
    return ctx.getProjectHeaderName();
  }
  try {
    const enabled = vscode.workspace
      .getConfiguration("workspacemcp")
      .get<boolean>("projects.echoHeader", true);
    if (!enabled) {
      return undefined;
    }
  } catch {
    // Non-VSCode test harness defaults to enabled
  }
  return ctx.projectIdentity?.name ?? ctx.workspace.roots[0]?.name;
}

function prependProjectHeader<T extends { content: Array<{ type: "text"; text: string }> }>(
  ctx: ToolHandlersContext,
  result: T,
): T {
  const headerName = shouldEchoProjectHeader(ctx);
  if (!headerName) {
    return result;
  }
  const first = result.content[0];
  if (first && first.text === `[project: ${headerName}]`) {
    return result;
  }
  return {
    ...result,
    content: [{ type: "text" as const, text: `[project: ${headerName}]` }, ...result.content],
  };
}

export interface AuditCallMeta {
  command?: string;
  exitCode?: number | null;
  files?: string[];
  decision?: AuditDecisionSource;
  risk?: "normal" | "high";
}

const auditMetaStorage = new AsyncLocalStorage<AuditCallMeta>();

export function setAuditCallMeta(meta: Partial<AuditCallMeta>): void {
  const store = auditMetaStorage.getStore();
  if (store) {
    Object.assign(store, meta);
  }
}

export async function runTool(
  ctx: ToolHandlersContext,
  operation: string,
  pathLabel: string | undefined,
  fn: () => Promise<{ content: { type: "text"; text: string }[] }>,
  extra?: ToolProgressExtra,
) {
  ctx.onToolCall?.(operation);
  ctx.log.info(`MCP request: ${operation}`);
  const client = ctx.getClientLabel();
  const sessionId = ctx.getSessionId?.();
  const tokenId = ctx.getTokenId?.();
  const tokenName = ctx.getTokenName?.();
  const callMeta: AuditCallMeta = {};
  const endInFlight = ctx.services.activity.begin({ tool: operation, path: pathLabel, client });
  const started = Date.now();
  const perfLoop =
    process.env.WORKSPACEMCP_PERF === "1" ? monitorEventLoopDelay({ resolution: 10 }) : undefined;
  perfLoop?.enable();
  const progressToken = extra?._meta?.progressToken;
  const sendNotification = extra?.sendNotification;
  let heartbeatStep = 0;
  const heartbeat =
    progressToken !== undefined && sendNotification
      ? () => {
          heartbeatStep++;
          void sendNotification({
            method: "notifications/progress",
            params: {
              progressToken,
              progress: heartbeatStep,
              message: `Waiting for user approval in VS Code (${operation})…`,
            },
          }).catch(() => undefined);
        }
      : undefined;

  return auditMetaStorage.run(callMeta, async () => {
    try {
      if (ctx.permissions.isToolBlocked(operation)) {
        callMeta.decision = "policy";
        throw new WorkspaceMCPError(
          "USER_PERMISSION_DENIED",
          `${operation} is blocked in WorkspaceMCP Configure Permissions. Open Configure Permissions from the WorkspaceMCP sidebar.`,
        );
      }
      const deadlineMs = defaultToolDeadlineMs(operation);
      const result = await withDeadline(
        operation,
        deadlineMs,
        () => runWithApprovalHeartbeat(heartbeat, fn),
        { signal: extra?.signal },
      );
      const durationMs = Date.now() - started;
      try {
        ctx.services.activity.record({
          timestamp: Date.now(),
          tool: operation,
          path: pathLabel,
          client,
          status: "ALLOWED",
          durationMs,
        });
      } catch {
        // never fail tool response due to activity logging
      }
      try {
        void ctx.services.audit
          .record({
            operation,
            path: pathLabel,
            client,
            result: "ALLOWED",
            durationMs,
            sessionId,
            tokenId,
            tokenName,
            ...(callMeta.command ? { command: callMeta.command } : {}),
            ...(callMeta.exitCode !== undefined ? { exitCode: callMeta.exitCode } : {}),
            ...(callMeta.files ? { files: callMeta.files } : {}),
            ...(callMeta.decision ? { decision: callMeta.decision } : {}),
            ...(callMeta.risk ? { risk: callMeta.risk } : {}),
          })
          .catch(() => undefined);
      } catch {
        // never fail tool response due to audit logging
      }
      try {
        ctx.services.usage.record({
          client,
          sessionId,
          outputChars: result.content.reduce((n, c) => n + c.text.length, 0),
        });
      } catch {
        // never fail tool response due to usage metering
      }
      return prependProjectHeader(ctx, result);
    } catch (err: unknown) {
      const denied =
        err instanceof WorkspaceMCPError && err.code === "USER_PERMISSION_DENIED"
          ? "DENIED"
          : "ERROR";
      const durationMs = Date.now() - started;
      const detail = err instanceof WorkspaceMCPError ? err.code : undefined;
      const decisionSource: AuditDecisionSource | undefined =
        callMeta.decision ??
        (err instanceof WorkspaceMCPError && err.code === "TIMEOUT"
          ? "timeout"
          : err instanceof WorkspaceMCPError && err.code === "USER_PERMISSION_DENIED"
            ? "user-deny"
            : undefined);
      try {
        ctx.services.activity.record({
          timestamp: Date.now(),
          tool: operation,
          path: pathLabel,
          client,
          status: denied,
          durationMs,
          detail,
        });
      } catch {
        // ignore activity error
      }
      try {
        void ctx.services.audit
          .record({
            operation,
            path: pathLabel,
            client,
            result: denied,
            durationMs,
            detail,
            sessionId,
            tokenId,
            tokenName,
            ...(callMeta.command ? { command: callMeta.command } : {}),
            ...(callMeta.exitCode !== undefined ? { exitCode: callMeta.exitCode } : {}),
            ...(callMeta.files ? { files: callMeta.files } : {}),
            ...(decisionSource ? { decision: decisionSource } : {}),
            ...(callMeta.risk ? { risk: callMeta.risk } : {}),
          })
          .catch(() => undefined);
      } catch {
        // ignore audit error
      }
      const coded = toWorkspaceMCPError(err);
      return prependProjectHeader(ctx, toolErrorFromWorkspaceMCP(coded));
    } finally {
      endInFlight();
      if (perfLoop) {
        perfLoop.disable();
        const durationMs = Date.now() - started;
        const p99Ms = (perfLoop.percentile(99) / 1e6).toFixed(2);
        const maxMs = (perfLoop.max / 1e6).toFixed(2);
        ctx.log.info(
          `PERF ${operation}: duration=${durationMs}ms loopP99=${p99Ms}ms loopMax=${maxMs}ms`,
        );
      }
    }
  });
}

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function okJson(value: unknown) {
  return ok(JSON.stringify(value));
}

function parentDirectoryOf(relativeFilePath: string): string {
  const normalized = normalizeRelativePath(relativeFilePath);
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) {
    return ".";
  }
  return normalized.slice(0, slash);
}

const DEFAULT_READ_LINE_LIMIT = 400;
const DEFAULT_READ_MAX_BYTES = 24 * 1024;
const MAX_LINE_DISPLAY_CHARS = 2000;

function formatReadSlice(
  displayPath: string,
  content: string,
  options: { offset?: number; limit?: number; ifNoneMatch?: string; maxBytes?: number },
): { text: string; sha256: string; unchanged: boolean } {
  const sha256 = contentSha256(content);
  if (options.ifNoneMatch && options.ifNoneMatch.trim() === sha256) {
    return {
      text: `File: ${displayPath} — Unchanged (sha256:${sha256})`,
      sha256,
      unchanged: true,
    };
  }

  const lines = content.split(/\r?\n/);
  const startIdx = Math.max(0, (options.offset ?? 1) - 1);
  const lineLimit = options.limit ?? DEFAULT_READ_LINE_LIMIT;
  const maxBytes = options.maxBytes ?? DEFAULT_READ_MAX_BYTES;
  const maxEndIdx = Math.min(lines.length, startIdx + lineLimit);

  const outLines: string[] = [];
  let bytesUsed = 0;
  let actualEndIdx = startIdx;

  for (let i = startIdx; i < maxEndIdx; i++) {
    const rawLine = lines[i];
    const clipped =
      rawLine.length > MAX_LINE_DISPLAY_CHARS
        ? `${rawLine.slice(0, MAX_LINE_DISPLAY_CHARS)}…`
        : rawLine;
    const formattedLine = `${i + 1}: ${clipped}`;
    const lineBytes = Buffer.byteLength(formattedLine, "utf8") + 1;
    if (outLines.length > 0 && bytesUsed + lineBytes > maxBytes) {
      break;
    }
    outLines.push(formattedLine);
    bytesUsed += lineBytes;
    actualEndIdx = i + 1;
  }

  const hasMore = actualEndIdx < lines.length;
  const footer = hasMore
    ? `\n--- lines ${startIdx + 1}-${actualEndIdx} of ${lines.length} (sha256:${sha256}) — call with offset=${actualEndIdx + 1} to read more ---`
    : `\n--- lines ${startIdx + 1}-${actualEndIdx} of ${lines.length} (sha256:${sha256}) ---`;

  return {
    text: `File: ${displayPath}\n\n${outLines.join("\n")}${footer}`,
    sha256,
    unchanged: false,
  };
}

interface PostEditDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: string;
  message: string;
}

interface PostEditDiagnosticsResult {
  diagnostics: PostEditDiagnostic[];
  analyzed: boolean;
}

async function collectPostEditDiagnostics(
  targets: Array<{ absolutePath: string; displayPath: string }>,
  maxWaitMs: number = 3000,
): Promise<PostEditDiagnosticsResult> {
  if (targets.length === 0) {
    return { diagnostics: [], analyzed: true };
  }

  const targetUris = new Set(targets.map((t) => vscode.Uri.file(t.absolutePath).toString()));
  for (const target of targets) {
    const uri = vscode.Uri.file(target.absolutePath);
    const alreadyOpen = vscode.workspace.textDocuments.some(
      (d) => d.uri.toString() === uri.toString(),
    );
    if (!alreadyOpen) {
      await vscode.workspace.openTextDocument(uri).then(undefined, () => undefined);
    }
  }

  const sawChange = await waitForDiagnosticsSettle(targetUris, maxWaitMs);

  const results: PostEditDiagnostic[] = [];
  for (const target of targets) {
    const uri = vscode.Uri.file(target.absolutePath);
    const diags = vscode.languages.getDiagnostics(uri);
    for (const d of diags) {
      if (results.length >= 50) {
        return { diagnostics: results, analyzed: true };
      }
      const severity =
        d.severity === vscode.DiagnosticSeverity.Error
          ? "error"
          : d.severity === vscode.DiagnosticSeverity.Warning
            ? "warning"
            : d.severity === vscode.DiagnosticSeverity.Information
              ? "info"
              : "hint";
      results.push({
        file: target.displayPath,
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        severity,
        message: d.message,
      });
    }
  }
  return { diagnostics: results, analyzed: sawChange || results.length > 0 };
}

function waitForDiagnosticsSettle(targetUris: Set<string>, maxWaitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let sawEvent = false;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      clearTimeout(maxTimer);
      sub.dispose();
      resolve(sawEvent);
    };

    const sub = vscode.languages.onDidChangeDiagnostics((e) => {
      if (e.uris.some((u) => targetUris.has(u.toString()))) {
        sawEvent = true;
        if (debounceTimer) {
          clearTimeout(debounceTimer);
        }
        debounceTimer = setTimeout(finish, 150);
      }
    });

    debounceTimer = setTimeout(finish, Math.min(800, maxWaitMs));
    const maxTimer = setTimeout(finish, maxWaitMs);
  });
}

function formatPostEditDiagnostics(result: PostEditDiagnosticsResult): string {
  if (result.diagnostics.length === 0) {
    return result.analyzed ? "Diagnostics: 0 issues." : "Diagnostics: not available";
  }
  const hasErrors = result.diagnostics.some((d) => d.severity === "error");
  const lines = result.diagnostics.map(
    (d) => `- [${d.severity}] ${d.file}:${d.line}:${d.column} ${d.message}`,
  );
  const hint = hasErrors ? "\n\nnext: fix diagnostics before running tests." : "";
  return `Diagnostics (${result.diagnostics.length}):\n${lines.join("\n")}${hint}`;
}
