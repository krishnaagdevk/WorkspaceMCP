import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { WorkspaceMCPError } from "../core/errors.js";
import { throwIfDeadlineAborted } from "../core/deadline.js";
import { withDeadline } from "../core/deadline.js";
import { contentSha256 } from "../filesystem/contentHash.js";
import { isSensitivePath } from "../security/sensitivePathDetector.js";
import { globWorkspaceFiles } from "../workspace/glob.js";
import { runTool, type ToolHandlersContext } from "./tools.js";
import { getToolAnnotations } from "./toolDefinitions.js";
import * as fs from "node:fs/promises";
import { selectSymbolForReplacement } from "./symbolSelector.js";
import { applyReplaceRange } from "../workspace/editing.js";
import { applyContentThroughEditorIfOpen } from "../workspace/editorBridge.js";
import { extractFallbackSymbols } from "../workspace/symbolFallback.js";

function toWorkspaceRelative(ctx: ToolHandlersContext, fsPath: string): string | undefined {
  for (const root of ctx.workspace.roots) {
    const rel = path.relative(root.path, fsPath);
    if (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
      const normalized = rel.replace(/\\/g, "/");
      return ctx.workspace.roots.length > 1 ? `${root.name}/${normalized}` : normalized;
    }
  }
  return undefined;
}

function symbolKindName(kind: vscode.SymbolKind): string {
  return vscode.SymbolKind[kind] ?? String(kind);
}

function flattenSymbols(
  symbols: Array<vscode.DocumentSymbol | vscode.SymbolInformation>,
  depth = 0,
): Array<{ name: string; kind: string; line: number; endLine: number; depth: number }> {
  const out: Array<{ name: string; kind: string; line: number; endLine: number; depth: number }> =
    [];
  for (const sym of symbols) {
    if ("range" in sym) {
      out.push({
        name: sym.name,
        kind: symbolKindName(sym.kind),
        line: sym.range.start.line + 1,
        endLine: sym.range.end.line + 1,
        depth,
      });
      if (sym.children?.length && out.length < 300) {
        out.push(...flattenSymbols(sym.children, depth + 1));
      }
    } else {
      out.push({
        name: sym.name,
        kind: symbolKindName(sym.kind),
        line: sym.location.range.start.line + 1,
        endLine: sym.location.range.end.line + 1,
        depth,
      });
    }
    if (out.length >= 300) {
      break;
    }
  }
  return out;
}

function formatLocationList(
  ctx: ToolHandlersContext,
  locations: Array<vscode.Location | vscode.LocationLink>,
): Array<{ path: string; line: number; character: number }> {
  const results: Array<{ path: string; line: number; character: number }> = [];
  for (const loc of locations) {
    const uri = "targetUri" in loc ? loc.targetUri : loc.uri;
    const range = "targetRange" in loc ? loc.targetRange : loc.range;
    const rel = toWorkspaceRelative(ctx, uri.fsPath);
    if (!rel || isSensitivePath(rel)) {
      continue;
    }
    results.push({
      path: rel,
      line: range.start.line + 1,
      character: range.start.character + 1,
    });
    if (results.length >= 100) {
      break;
    }
  }
  return results;
}

async function resolveUriForWorkspacePath(
  ctx: ToolHandlersContext,
  filePath: string,
): Promise<{ uri: vscode.Uri; displayPath: string }> {
  const resolved = await ctx.services.security.validateRead(filePath);
  const classification = ctx.services.security.classify(resolved.displayPath);
  if (classification.requiresReadPrompt) {
    const decision = await ctx.permissions.requestReadPermission(resolved.displayPath);
    if (decision === "deny") {
      throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Access denied by the user.");
    }
  }
  return {
    uri: vscode.Uri.file(resolved.fs.absolutePathForRelative(resolved.relativePath)),
    displayPath: resolved.displayPath,
  };
}

export function registerLspTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "lsp_document_symbols",
    {
      annotations: getToolAnnotations("lsp_document_symbols"),
      description:
        "List functions, classes, methods, and symbols with line numbers in a workspace file via VS Code's language server.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "lsp_document_symbols", filePath, async () => {
        const { uri, displayPath } = await resolveUriForWorkspacePath(ctx, filePath);
        const raw = await vscode.commands.executeCommand<
          Array<vscode.DocumentSymbol | vscode.SymbolInformation>
        >("vscode.executeDocumentSymbolProvider", uri);
        const symbols = raw ? flattenSymbols(raw) : [];
        return okJson({ path: displayPath, count: symbols.length, symbols });
      });
    },
  );

  server.registerTool(
    "lsp_go_to_definition",
    {
      annotations: getToolAnnotations("lsp_go_to_definition"),
      description:
        "Find the definition location of a symbol at a 1-based line and character position via VS Code's language server.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_go_to_definition", `${filePath}:${line}:${character}`, async () => {
        const { uri } = await resolveUriForWorkspacePath(ctx, filePath);
        const pos = new vscode.Position(line - 1, character - 1);
        const raw = await vscode.commands.executeCommand<
          Array<vscode.Location | vscode.LocationLink>
        >("vscode.executeDefinitionProvider", uri, pos);
        const definitions = raw ? formatLocationList(ctx, raw) : [];
        return okJson({ definitions });
      });
    },
  );

  server.registerTool(
    "lsp_find_references",
    {
      annotations: getToolAnnotations("lsp_find_references"),
      description:
        "Find all workspace references to a symbol at a 1-based line and character position via VS Code's language server.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_find_references", `${filePath}:${line}:${character}`, async () => {
        const { uri } = await resolveUriForWorkspacePath(ctx, filePath);
        const pos = new vscode.Position(line - 1, character - 1);
        const raw = await vscode.commands.executeCommand<vscode.Location[]>(
          "vscode.executeReferenceProvider",
          uri,
          pos,
        );
        const references = raw ? formatLocationList(ctx, raw) : [];
        return okJson({ count: references.length, references });
      });
    },
  );

  server.registerTool(
    "lsp_hover",
    {
      annotations: getToolAnnotations("lsp_hover"),
      description:
        "Get type signature and documentation hover info for a symbol at a 1-based line and character position.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_hover", `${filePath}:${line}:${character}`, async () => {
        const { uri } = await resolveUriForWorkspacePath(ctx, filePath);
        const pos = new vscode.Position(line - 1, character - 1);
        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
          "vscode.executeHoverProvider",
          uri,
          pos,
        );
        const contents = (hovers ?? [])
          .flatMap((h) => h.contents)
          .map((c) => (typeof c === "string" ? c : c.value))
          .filter(Boolean);
        return okJson({ contents });
      });
    },
  );

  server.registerTool(
    "lsp_workspace_symbols",
    {
      annotations: getToolAnnotations("lsp_workspace_symbols"),
      description:
        "Search for symbols (classes, functions, interfaces, variables) across the workspace via VS Code's language server.",
      inputSchema: {
        query: z.string().describe("Symbol name or partial query string"),
        max_results: z
          .number()
          .int()
          .positive()
          .max(200)
          .optional()
          .describe("Maximum symbols to return (default 50, max 200)"),
      },
    },
    async ({ query, max_results }) => {
      return runTool(ctx, "lsp_workspace_symbols", query, async () => {
        const raw = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
          "vscode.executeWorkspaceSymbolProvider",
          query,
        );
        const limit = Math.min(Math.max(max_results ?? 50, 1), 200);
        const symbols: Array<{
          name: string;
          kind: string;
          containerName?: string;
          file: string;
          line: number;
          character: number;
        }> = [];

        for (const sym of raw ?? []) {
          if (symbols.length >= limit) {
            break;
          }
          const rel = toWorkspaceRelative(ctx, sym.location.uri.fsPath);
          if (!rel || isSensitivePath(rel)) {
            continue;
          }
          symbols.push({
            name: sym.name,
            kind: symbolKindName(sym.kind),
            containerName: sym.containerName || undefined,
            file: rel,
            line: sym.location.range.start.line + 1,
            character: sym.location.range.start.character + 1,
          });
        }
        return okJson({ query, count: symbols.length, symbols });
      });
    },
  );

  server.registerTool(
    "lsp_rename",
    {
      annotations: getToolAnnotations("lsp_rename"),
      description:
        "Semantically rename a symbol across all workspace references using VS Code's language server.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
        new_name: z.string().min(1).describe("New symbol name"),
      },
    },
    async ({ path: filePath, line, character, new_name }) => {
      return runTool(
        ctx,
        "lsp_rename",
        `${filePath}:${line}:${character} -> ${new_name}`,
        async () => {
          const { uri } = await resolveUriForWorkspacePath(ctx, filePath);
          const pos = new vscode.Position(line - 1, character - 1);
          const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
            "vscode.executeDocumentRenameProvider",
            uri,
            pos,
            new_name,
          );
          if (!edit || edit.size === 0) {
            throw new WorkspaceMCPError(
              "OPERATION_NOT_SUPPORTED",
              "Language server returned no rename edits for this symbol.",
            );
          }

          const entries = edit.entries();
          const docsToSave: vscode.TextDocument[] = [];
          const filesEdited: string[] = [];
          const preEditContents: Array<{
            rel: string;
            original: string;
            doc: vscode.TextDocument;
          }> = [];
          let totalEdits = 0;

          for (const [targetUri, textEdits] of entries) {
            const rel = toWorkspaceRelative(ctx, targetUri.fsPath);
            if (!rel) {
              throw new WorkspaceMCPError(
                "PATH_OUTSIDE_WORKSPACE",
                `Rename edit targets file outside workspace: ${targetUri.fsPath}`,
              );
            }
            ctx.services.security.assertNotProtected(rel, "write");
            const doc = await vscode.workspace.openTextDocument(targetUri);
            const original = doc.getText();
            const preview = applyTextEditsPreview(doc, textEdits);
            const decision = await ctx.permissions.requestWritePermission(
              rel,
              original,
              preview,
              "lsp_rename",
            );
            if (decision === "deny") {
              throw new WorkspaceMCPError("USER_PERMISSION_DENIED", `Rename denied for ${rel}.`);
            }
            docsToSave.push(doc);
            filesEdited.push(rel);
            preEditContents.push({ rel, original, doc });
            totalEdits += textEdits.length;
          }

          throwIfDeadlineAborted();
          const applied = await vscode.workspace.applyEdit(edit);
          if (!applied) {
            throw new WorkspaceMCPError(
              "OPERATION_NOT_SUPPORTED",
              "VS Code failed to apply rename edits.",
            );
          }
          for (const doc of docsToSave) {
            await doc.save();
          }
          const batchId = randomUUID();
          const now = Date.now();
          ctx.services.editHistory.recordBatch(
            preEditContents.map((entry) => ({
              path: entry.rel,
              previousContent: entry.original,
              expectedHashAfter: contentSha256(entry.doc.getText()),
              existed: true,
              tool: "lsp_rename",
              timestamp: now,
              batchId,
            })),
          );
          ctx.services.context.recordAutomaticFact(
            `Renamed symbol to ${new_name} across ${filesEdited.length} file(s)`,
          );
          return okJson({ newName: new_name, filesEdited, totalEdits });
        },
      );
    },
  );

  server.registerTool(
    "replace_symbol",
    {
      annotations: getToolAnnotations("replace_symbol"),
      description: "Replace a named symbol's full range in a file using VS Code document symbols.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        symbol_name: z.string().describe("Exact symbol name to replace"),
        new_text: z.string().describe("Full replacement source text for the symbol"),
        kind: z
          .string()
          .optional()
          .describe("Optional symbol kind filter (e.g. Function, Method, Class)"),
      },
    },
    async ({ path: filePath, symbol_name, new_text, kind }) => {
      return runTool(ctx, "replace_symbol", filePath, async () => {
        const resolved = await ctx.services.security.validateRead(filePath);
        const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
        const uri = vscode.Uri.file(absPath);
        const raw = await vscode.commands.executeCommand<
          Array<vscode.DocumentSymbol | vscode.SymbolInformation>
        >("vscode.executeDocumentSymbolProvider", uri);
        if (!raw || raw.length === 0) {
          throw new WorkspaceMCPError(
            "OPERATION_NOT_SUPPORTED",
            `No language server symbols available for '${resolved.displayPath}'.`,
          );
        }
        const symbols = flattenSymbols(raw).map((s) => ({
          name: s.name,
          kind: s.kind,
          startLine: s.line,
          startCharacter: 1,
          endLine: s.endLine,
          endCharacter: 1,
        }));
        const picked = selectSymbolForReplacement(symbols, symbol_name, kind);
        if (!picked.ok) {
          throw new WorkspaceMCPError("INVALID_ARGUMENT", picked.error);
        }
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          throw new WorkspaceMCPError("FILE_NOT_FOUND", `File not found: ${resolved.displayPath}`);
        }
        const { newContent } = applyReplaceRange(
          snapshot,
          picked.symbol.startLine,
          picked.symbol.endLine,
          new_text,
        );
        ctx.services.security.assertWriteSize(newContent);
        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          newContent,
          "replace_symbol",
        );
        if (decision === "deny") {
          throw new WorkspaceMCPError(
            "USER_PERMISSION_DENIED",
            "Replace symbol denied by the user.",
          );
        }
        const usedEditor = await applyContentThroughEditorIfOpen(absPath, newContent, snapshot);
        if (!usedEditor) {
          await resolved.fs.writeFileAtomic(resolved.relativePath, newContent, {
            expectedContentHash: contentSha256(snapshot),
          });
        }
        const afterHash = contentSha256(newContent);
        ctx.services.editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          expectedHashAfter: afterHash,
          existed: true,
          tool: "replace_symbol",
          timestamp: Date.now(),
        });
        ctx.services.readTracker.recordRead(resolved.displayPath, afterHash);
        ctx.services.fileHistory?.recordChange({
          path: resolved.displayPath,
          before: snapshot,
          after: newContent,
          tool: "replace_symbol",
          client: ctx.getClientLabel(),
        });
        ctx.services.context.recordFileTouch(
          resolved.displayPath,
          "replace_symbol",
          ctx.getClientLabel(),
        );
        return okJson({
          path: resolved.displayPath,
          symbol: picked.symbol.name,
          kind: picked.symbol.kind,
          startLine: picked.symbol.startLine,
          endLine: picked.symbol.endLine,
        });
      });
    },
  );

  server.registerTool(
    "format_file",
    {
      annotations: getToolAnnotations("format_file"),
      description: "Format a workspace file using VS Code's configured document formatter.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "format_file", filePath, async () => {
        const { uri, displayPath } = await resolveUriForWorkspacePath(ctx, filePath);
        ctx.services.security.assertNotProtected(displayPath, "write");
        const doc = await vscode.workspace.openTextDocument(uri);
        const editorConfig = vscode.workspace.getConfiguration("editor", uri);
        const tabSize = editorConfig.get<number>("tabSize", 2);
        const insertSpaces = editorConfig.get<boolean>("insertSpaces", true);

        const edits = await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>(
          "vscode.executeFormatDocumentProvider",
          uri,
          { tabSize, insertSpaces },
        );
        if (!edits || edits.length === 0) {
          return okJson({ path: displayPath, formatted: false, edits: 0 });
        }

        const original = doc.getText();
        const preview = applyTextEditsPreview(doc, edits);
        if (preview === original) {
          return okJson({ path: displayPath, formatted: false, edits: 0 });
        }

        const decision = await ctx.permissions.requestWritePermission(
          displayPath,
          original,
          preview,
          "format_file",
        );
        if (decision === "deny") {
          throw new WorkspaceMCPError(
            "USER_PERMISSION_DENIED",
            `Formatting denied for ${displayPath}.`,
          );
        }

        const wsEdit = new vscode.WorkspaceEdit();
        wsEdit.set(uri, edits);
        throwIfDeadlineAborted();
        const applied = await vscode.workspace.applyEdit(wsEdit);
        if (!applied) {
          throw new WorkspaceMCPError(
            "OPERATION_NOT_SUPPORTED",
            "VS Code failed to apply formatting edits.",
          );
        }
        await doc.save();
        const afterText = doc.getText();
        ctx.services.editHistory.record({
          path: displayPath,
          previousContent: original,
          expectedHashAfter: contentSha256(afterText),
          existed: true,
          tool: "format_file",
          timestamp: Date.now(),
        });
        ctx.services.fileHistory?.recordChange({
          path: displayPath,
          before: original,
          after: afterText,
          tool: "format_file",
          client: ctx.getClientLabel(),
        });
        return okJson({ path: displayPath, formatted: true, edits: edits.length });
      });
    },
  );

  server.registerTool(
    "get_repo_map",
    {
      annotations: getToolAnnotations("get_repo_map"),
      description: "Compact workspace symbol map.",
      inputSchema: {
        pattern: z.string().optional(),
        max_files: z.number().int().positive().max(100).optional(),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Skip this many files (use next_offset from the previous call to page)"),
        max_chars: z
          .number()
          .int()
          .positive()
          .max(24000)
          .optional()
          .describe("Character budget for the returned map (default 8000)"),
      },
    },
    async ({ pattern, max_files, offset, max_chars }) => {
      return runTool(ctx, "get_repo_map", pattern ?? "(workspace)", async () => {
        const globPattern = pattern?.trim() || "**/*.{ts,tsx,js,jsx,py,go,rs,java,cs}";
        const maxFiles = max_files ?? 40;
        const skip = offset ?? 0;
        const want = skip + maxFiles;
        const maxChars = max_chars ?? 8000;

        const files: Array<{ displayPath: string; uri: vscode.Uri }> = [];
        for (const fsApi of ctx.workspace.allFilesystems()) {
          const { files: matches } = await globWorkspaceFiles(fsApi, globPattern, {
            maxResults: want,
            allowSensitive: false,
          });
          for (const rel of matches) {
            if (files.length >= want) {
              break;
            }
            const displayPath =
              ctx.workspace.roots.length > 1
                ? `${ctx.workspace.roots.find((r) => r.path === fsApi.root)?.name ?? ""}/${rel}`
                : rel;
            files.push({
              displayPath,
              uri: vscode.Uri.file(fsApi.absolutePathForRelative(rel)),
            });
          }
        }

        const page = files.slice(skip);
        const lines: string[] = [];
        let charsUsed = 0;
        let fallbackFiles = 0;
        for (const f of page) {
          if (charsUsed >= maxChars) {
            break;
          }
          let topNames: string[] = [];
          try {
            const raw = await withDeadline("get_repo_map", 8_000, () =>
              Promise.resolve(
                vscode.commands.executeCommand<
                  Array<vscode.DocumentSymbol | vscode.SymbolInformation>
                >("vscode.executeDocumentSymbolProvider", f.uri),
              ),
            );
            const symbols = raw ? flattenSymbols(raw) : [];
            topNames = symbols
              .map((s) => s.name)
              .filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx)
              .slice(0, 15);
          } catch {
            // fall back below
          }
          if (topNames.length === 0) {
            try {
              const rawText = await fs.readFile(f.uri.fsPath, "utf8");
              const fallback = extractFallbackSymbols(f.displayPath, rawText);
              if (fallback.length > 0) {
                fallbackFiles++;
                topNames = fallback
                  .map((s) => s.name)
                  .filter((v, idx, arr) => arr.indexOf(v) === idx)
                  .slice(0, 15);
              }
            } catch {
              // ignore unreadable file
            }
          }
          const line =
            topNames.length > 0 ? `${f.displayPath}: ${topNames.join(", ")}` : `${f.displayPath}`;
          if (charsUsed + line.length + 1 > maxChars && lines.length > 0) {
            break;
          }
          lines.push(line);
          charsUsed += line.length + 1;
        }

        const hasMore = lines.length < page.length || files.length >= want;
        return okJson({
          filesInspected: lines.length,
          totalCandidates: files.length,
          fallbackFiles,
          map: lines.join("\n"),
          ...(hasMore ? { next_offset: skip + lines.length } : {}),
        });
      });
    },
  );
}

function applyTextEditsPreview(doc: vscode.TextDocument, edits: vscode.TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => {
    const startDiff = b.range.start.compareTo(a.range.start);
    return startDiff !== 0 ? startDiff : b.range.end.compareTo(a.range.end);
  });
  let text = doc.getText();
  for (const e of sorted) {
    const start = doc.offsetAt(e.range.start);
    const end = doc.offsetAt(e.range.end);
    text = text.slice(0, start) + e.newText + text.slice(end);
  }
  return text;
}

function okJson(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}
