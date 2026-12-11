export type ToolProfile = "lite" | "core" | "full";

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  category: string;
  description: string;
  annotations: McpToolAnnotations;
}

const READ_ONLY_CLOSED: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Canonical MCP tool list — keep in sync with registerMcpTools / registerExecutionTools / registerLspTools. */
export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "start_session",
    title: "Start session",
    category: "Context",
    description: "One-call session bootstrap: project, git, context, checks, checkpoint, rules.",
    annotations: READ_ONLY_CLOSED,
  },
  {
    name: "read_file",
    title: "Read file",
    category: "Workspace",
    description: "Read workspace files (sensitive paths prompt when approval is required).",
    annotations: { ...READ_ONLY_CLOSED, title: "Read file" },
  },
  {
    name: "read_files",
    title: "Read multiple files",
    category: "Workspace",
    description: "Batch-read multiple workspace files in one round-trip within a token budget.",
    annotations: { ...READ_ONLY_CLOSED, title: "Read multiple files" },
  },
  {
    name: "search_file",
    title: "Search files",
    category: "Workspace",
    description: "Search the workspace (sensitive scoped search may prompt).",
    annotations: { ...READ_ONLY_CLOSED, title: "Search files" },
  },
  {
    name: "write_file",
    title: "Write file",
    category: "Workspace",
    description: "Modify existing files (full overwrite).",
    annotations: {
      title: "Write file",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "edit_file",
    title: "Edit file (surgical)",
    category: "Workspace",
    description: "Replace exact text blocks in an existing file.",
    annotations: {
      title: "Edit file (surgical)",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "apply_patch",
    title: "Apply multi-file patch",
    category: "Workspace",
    description: "Apply a structured Begin/End Patch across one or more files (including moves).",
    annotations: {
      title: "Apply multi-file patch",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "undo_edit",
    title: "Undo last edit",
    category: "Workspace",
    description: "Revert the most recent file or directory modification made by WorkspaceMCP.",
    annotations: {
      title: "Undo last edit",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "redo_edit",
    title: "Redo last undone edit",
    category: "Workspace",
    description: "Re-apply the most recently undone WorkspaceMCP edit.",
    annotations: {
      title: "Redo last undone edit",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "glob_files",
    title: "Find files (glob)",
    category: "Workspace",
    description: "Discover workspace files matching a glob pattern.",
    annotations: { ...READ_ONLY_CLOSED, title: "Find files (glob)" },
  },
  {
    name: "list_directory",
    title: "List directory",
    category: "Workspace",
    description: "List files and subdirectories in a workspace folder.",
    annotations: { ...READ_ONLY_CLOSED, title: "List directory" },
  },
  {
    name: "move_file",
    title: "Move or rename file",
    category: "Workspace",
    description: "Move or rename a file (supports binary files).",
    annotations: {
      title: "Move or rename file",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "copy_file",
    title: "Copy file",
    category: "Workspace",
    description: "Copy a file to a new path (supports binary files).",
    annotations: {
      title: "Copy file",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "create_file",
    title: "Create file",
    category: "Workspace",
    description: "Create new files.",
    annotations: {
      title: "Create file",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "delete_file",
    title: "Delete file",
    category: "Workspace",
    description: "Delete files.",
    annotations: {
      title: "Delete file",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "create_directory",
    title: "Create directory",
    category: "Workspace",
    description: "Create folders.",
    annotations: {
      title: "Create directory",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "delete_directory",
    title: "Delete directory",
    category: "Workspace",
    description: "Delete folders and contents.",
    annotations: {
      title: "Delete directory",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "git_status",
    title: "Git status",
    category: "Git",
    description: "Read git status.",
    annotations: { ...READ_ONLY_CLOSED, title: "Git status" },
  },
  {
    name: "git_branch",
    title: "Git branch",
    category: "Git",
    description: "List or describe branches.",
    annotations: { ...READ_ONLY_CLOSED, title: "Git branch" },
  },
  {
    name: "git_diff",
    title: "Git diff",
    category: "Git",
    description: "Read git diffs (sensitive paths may prompt).",
    annotations: { ...READ_ONLY_CLOSED, title: "Git diff" },
  },
  {
    name: "git_log",
    title: "Git log",
    category: "Git",
    description: "Read commit history.",
    annotations: { ...READ_ONLY_CLOSED, title: "Git log" },
  },
  {
    name: "git_show",
    title: "Git show",
    category: "Git",
    description: "Show a commit.",
    annotations: { ...READ_ONLY_CLOSED, title: "Git show" },
  },
  {
    name: "git_staged_diff",
    title: "Git staged diff",
    category: "Git",
    description: "Diff staged changes (sensitive paths may prompt).",
    annotations: { ...READ_ONLY_CLOSED, title: "Git staged diff" },
  },
  {
    name: "git_blame",
    title: "Git blame",
    category: "Git",
    description: "Show line-by-line commit and author blame for a workspace file.",
    annotations: { ...READ_ONLY_CLOSED, title: "Git blame" },
  },
  {
    name: "run_command",
    title: "Run command",
    category: "Execution",
    description: "Run a shell command in the workspace.",
    annotations: {
      title: "Run command",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "start_process",
    title: "Start process",
    category: "Execution",
    description: "Start a long-running process.",
    annotations: {
      title: "Start process",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "read_process_output",
    title: "Read process output",
    category: "Execution",
    description: "Read output from a managed process.",
    annotations: { ...READ_ONLY_CLOSED, title: "Read process output" },
  },
  {
    name: "wait_for_process_output",
    title: "Wait for process output",
    category: "Execution",
    description: "Wait until a managed process outputs a matching pattern or exits.",
    annotations: { ...READ_ONLY_CLOSED, title: "Wait for process output" },
  },
  {
    name: "wait_for_local_server",
    title: "Wait for local server",
    category: "Execution",
    description: "Poll a localhost URL until it responds or times out.",
    annotations: { ...READ_ONLY_CLOSED, title: "Wait for local server" },
  },
  {
    name: "send_process_input",
    title: "Send process input",
    category: "Execution",
    description: "Send stdin to a managed process.",
    annotations: {
      title: "Send process input",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "stop_process",
    title: "Stop process",
    category: "Execution",
    description: "Stop a managed process.",
    annotations: {
      title: "Stop process",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "list_processes",
    title: "List processes",
    category: "Execution",
    description: "List managed processes.",
    annotations: { ...READ_ONLY_CLOSED, title: "List processes" },
  },
  {
    name: "read_terminal",
    title: "Read terminal",
    category: "Execution",
    description: "Read integrated terminal output.",
    annotations: { ...READ_ONLY_CLOSED, title: "Read terminal" },
  },
  {
    name: "get_diagnostics",
    title: "Get diagnostics",
    category: "Execution",
    description: "Read VS Code problems/diagnostics.",
    annotations: { ...READ_ONLY_CLOSED, title: "Get diagnostics" },
  },
  {
    name: "lsp_document_symbols",
    title: "LSP document symbols",
    category: "Workspace",
    description: "List functions, classes, and symbols in a file.",
    annotations: { ...READ_ONLY_CLOSED, title: "LSP document symbols" },
  },
  {
    name: "lsp_go_to_definition",
    title: "LSP go to definition",
    category: "Workspace",
    description: "Find symbol definitions via VS Code language servers.",
    annotations: { ...READ_ONLY_CLOSED, title: "LSP go to definition" },
  },
  {
    name: "lsp_find_references",
    title: "LSP find references",
    category: "Workspace",
    description: "Find symbol references via VS Code language servers.",
    annotations: { ...READ_ONLY_CLOSED, title: "LSP find references" },
  },
  {
    name: "lsp_hover",
    title: "LSP hover info",
    category: "Workspace",
    description: "Get symbol type signature and docs via VS Code language servers.",
    annotations: { ...READ_ONLY_CLOSED, title: "LSP hover info" },
  },
  {
    name: "lsp_workspace_symbols",
    title: "LSP workspace symbols",
    category: "Workspace",
    description: "Search symbols across the workspace via VS Code language servers.",
    annotations: { ...READ_ONLY_CLOSED, title: "LSP workspace symbols" },
  },
  {
    name: "lsp_rename",
    title: "LSP rename symbol",
    category: "Workspace",
    description: "Semantically rename a symbol across the workspace via VS Code language servers.",
    annotations: {
      title: "LSP rename symbol",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "format_file",
    title: "Format file",
    category: "Workspace",
    description: "Format a workspace file using VS Code's configured formatter.",
    annotations: {
      title: "Format file",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_repo_map",
    title: "Get repository symbol map",
    category: "Workspace",
    description: "Return a compact, budgeted symbol map across key workspace files.",
    annotations: { ...READ_ONLY_CLOSED, title: "Get repository symbol map" },
  },
  {
    name: "run_tests",
    title: "Run tests",
    category: "Execution",
    description: "Run project tests via detected test command.",
    annotations: {
      title: "Run tests",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "list_local_servers",
    title: "List local servers",
    category: "Execution",
    description: "Detect local dev servers.",
    annotations: { ...READ_ONLY_CLOSED, title: "List local servers" },
  },
  {
    name: "http_request",
    title: "HTTP request (localhost)",
    category: "Execution",
    description: "HTTP requests to localhost only.",
    annotations: {
      title: "HTTP request (localhost)",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "get_environment",
    title: "Get environment",
    category: "Execution",
    description: "Environment and tooling info.",
    annotations: { ...READ_ONLY_CLOSED, title: "Get environment" },
  },
  {
    name: "get_project_context",
    title: "Get project context",
    category: "Context",
    description: "Read shared project context.",
    annotations: { ...READ_ONLY_CLOSED, title: "Get project context" },
  },
  {
    name: "update_project_context",
    title: "Update project context",
    category: "Context",
    description: "Update shared project context.",
    annotations: {
      title: "Update project context",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "add_project_decision",
    title: "Add project decision",
    category: "Context",
    description: "Record an architectural or implementation decision in shared project context.",
    annotations: {
      title: "Add project decision",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "get_workspace_info",
    title: "Get workspace info",
    category: "Workspace",
    description: "Workspace roots and layout.",
    annotations: { ...READ_ONLY_CLOSED, title: "Get workspace info" },
  },
  {
    name: "list_projects",
    title: "List open projects",
    category: "Workspace",
    description: "List open VS Code / Antigravity projects registered with the WorkspaceMCP Hub.",
    annotations: { ...READ_ONLY_CLOSED, title: "List open projects" },
  },
  {
    name: "get_active_editor",
    title: "Get active editor",
    category: "Workspace",
    description: "Active editor file and selection.",
    annotations: { ...READ_ONLY_CLOSED, title: "Get active editor" },
  },
  {
    name: "get_file_history",
    title: "Get file AI edit history",
    category: "History",
    description: "Read per-file AI edit history metadata (revisions, stats, timestamps).",
    annotations: { ...READ_ONLY_CLOSED, title: "Get file AI edit history" },
  },
  {
    name: "restore_file_version",
    title: "Restore file version",
    category: "History",
    description: "Restore a file to a previous AI history revision (requires user approval).",
    annotations: {
      title: "Restore file version",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "insert_lines",
    title: "Insert lines",
    category: "Files",
    description: "Insert lines after a 0-based line number in an existing file.",
    annotations: {
      title: "Insert lines",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "replace_range",
    title: "Replace line range",
    category: "Files",
    description: "Replace an inclusive 1-based line range in an existing file.",
    annotations: {
      title: "Replace line range",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "replace_symbol",
    title: "Replace symbol",
    category: "LSP",
    description: "Replace a named symbol in a file using VS Code document symbols.",
    annotations: {
      title: "Replace symbol",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "run_checks",
    title: "Run project checks",
    category: "Execution",
    description: "Run detected typecheck, lint, build, and test checks with structured failures.",
    annotations: {
      title: "Run project checks",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "apply_and_verify",
    title: "Apply edits and verify",
    category: "Files",
    description: "Apply surgical edits to a file and immediately run selected project checks.",
    annotations: {
      title: "Apply edits and verify",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "create_checkpoint",
    title: "Create git checkpoint",
    category: "Git",
    description: "Create a non-destructive git checkpoint before making changes.",
    annotations: {
      title: "Create git checkpoint",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "list_checkpoints",
    title: "List git checkpoints",
    category: "Git",
    description: "List recent saved git checkpoints.",
    annotations: {
      title: "List git checkpoints",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "restore_checkpoint",
    title: "Restore git checkpoint",
    category: "Git",
    description: "Restore working tree and index to a saved git checkpoint (requires approval).",
    annotations: {
      title: "Restore git checkpoint",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

const TOOL_ANNOTATIONS_BY_NAME = new Map<string, McpToolAnnotations>(
  MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool.annotations]),
);

export function getToolAnnotations(toolName: string): McpToolAnnotations {
  const found = TOOL_ANNOTATIONS_BY_NAME.get(toolName);
  if (!found) {
    throw new Error(`Missing tool definition for "${toolName}" in MCP_TOOL_DEFINITIONS.`);
  }
  return found;
}

const LITE_PROFILE_TOOLS = new Set([
  "start_session",
  "read_files",
  "search_file",
  "glob_files",
  "edit_file",
  "apply_patch",
  "create_file",
  "run_command",
  "run_checks",
  "apply_and_verify",
  "get_repo_map",
  "git_status",
  "git_diff",
  "create_checkpoint",
  "restore_checkpoint",
  "wait_for_process_output",
  "update_project_context",
]);

const CORE_PROFILE_TOOLS = new Set([
  ...LITE_PROFILE_TOOLS,
  "list_projects",
  "get_project_context",
  "read_file",
  "list_directory",
  "write_file",
  "delete_file",
  "move_file",
  "undo_edit",
  "run_tests",
  "start_process",
  "stop_process",
  "get_diagnostics",
  "add_project_decision",
  "get_workspace_info",
  "list_checkpoints",
]);

export function getLiteProfileToolNames(): string[] {
  return [...LITE_PROFILE_TOOLS];
}

export function isToolInProfile(toolName: string, profile: ToolProfile): boolean {
  if (profile === "full") {
    return true;
  }
  if (profile === "core") {
    return CORE_PROFILE_TOOLS.has(toolName);
  }
  return LITE_PROFILE_TOOLS.has(toolName);
}

/**
 * Selects a default tool profile from the MCP client name (lite for Gemini/Grok/Kimi,
 * core for Claude/ChatGPT/others) unless explicitly overridden.
 */
export function selectDefaultProfileForClient(
  clientName?: string,
  configuredProfile?: ToolProfile,
): ToolProfile {
  if (configuredProfile) {
    return configuredProfile;
  }
  const lower = (clientName ?? "").toLowerCase();
  if (
    lower.includes("gemini") ||
    lower.includes("kimi") ||
    lower.includes("moonshot") ||
    lower.includes("grok") ||
    lower.includes("xai")
  ) {
    return "lite";
  }
  return "core";
}
