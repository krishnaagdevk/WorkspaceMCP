export const ALL_WORKSPACEMCP_ERROR_CODES = [
  "AUTHENTICATION_REQUIRED",
  "AUTHENTICATION_FAILED",
  "PATH_OUTSIDE_WORKSPACE",
  "SYMLINK_ESCAPE",
  "SENSITIVE_ACCESS_DENIED",
  "USER_PERMISSION_DENIED",
  "APPROVAL_QUEUE_FULL",
  "RECENTLY_DENIED",
  "APPROVAL_PENDING",
  "READ_REQUIRED",
  "FILE_NOT_FOUND",
  "FILE_ALREADY_EXISTS",
  "DIRECTORY_ALREADY_EXISTS",
  "FILE_IS_DIRECTORY",
  "PATH_IS_FILE",
  "FILE_CHANGED_DURING_APPROVAL",
  "PARTIAL_APPLY",
  "FILE_TOO_LARGE",
  "BINARY_FILE",
  "PROTECTED_PATH",
  "OPERATION_NOT_SUPPORTED",
  "COMMAND_BLOCKED",
  "INVALID_ARGUMENT",
  "PROCESS_NOT_FOUND",
  "TIMEOUT",
  "NOT_A_GIT_REPO",
  "CONTEXT_CONFLICT",
] as const;

export type WorkspaceMCPErrorCode = (typeof ALL_WORKSPACEMCP_ERROR_CODES)[number];

export class WorkspaceMCPError extends Error {
  constructor(
    public readonly code: WorkspaceMCPErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceMCPError";
  }
}

export function nextStepForCode(code: WorkspaceMCPErrorCode): string {
  switch (code) {
    case "AUTHENTICATION_REQUIRED":
    case "AUTHENTICATION_FAILED":
      return "Re-copy your MCP config or token from the WorkspaceMCP sidebar in VS Code.";
    case "PATH_OUTSIDE_WORKSPACE":
      return "Use a workspace-relative path inside the open project folder.";
    case "SYMLINK_ESCAPE":
      return "Choose a target whose resolved path stays inside the workspace.";
    case "SENSITIVE_ACCESS_DENIED":
      return "This file is blocked by WorkspaceMCP deny rules. Do not try other tools to read it.";
    case "USER_PERMISSION_DENIED":
      return "The user declined. Do not retry or work around it. Explain what you wanted to change and ask how to proceed.";
    case "APPROVAL_QUEUE_FULL":
      return "Wait for the user to answer pending approvals before sending more changes.";
    case "RECENTLY_DENIED":
      return "Do not repeat the denied request immediately; explain what you wanted to do and ask how to proceed.";
    case "APPROVAL_PENDING":
      return "Ask the user to review the pending approval in VS Code, then retry.";
    case "READ_REQUIRED":
      return "Call read_file on the target path first before editing it.";
    case "FILE_NOT_FOUND":
      return "Verify the workspace-relative path with glob_files or list_directory.";
    case "FILE_ALREADY_EXISTS":
      return "Read the existing file and use edit_file, or pass overwrite: true if intended.";
    case "DIRECTORY_ALREADY_EXISTS":
      return "Use the existing directory or choose a different path.";
    case "FILE_IS_DIRECTORY":
      return "Pass a file path instead of a directory, or use list_directory.";
    case "PATH_IS_FILE":
      return "Pass a directory path instead of a file path.";
    case "FILE_CHANGED_DURING_APPROVAL":
      return "Re-read the file with read_file and retry the edit.";
    case "PARTIAL_APPLY":
      return "Patch rollback failed on some files. Inspect git status or restore from checkpoint.";
    case "FILE_TOO_LARGE":
      return "Read a smaller line range with offset and limit instead of the whole file.";
    case "BINARY_FILE":
      return "Skip binary files or inspect them with an appropriate project tool.";
    case "PROTECTED_PATH":
      return "Choose a non-protected path or ask the user to edit this protected file manually.";
    case "OPERATION_NOT_SUPPORTED":
      return "Check the tool parameters and supported workspace capabilities, or try an alternative tool.";
    case "COMMAND_BLOCKED":
      return "Adjust the command to avoid blocked operations or use dedicated file/git tools.";
    case "INVALID_ARGUMENT":
      return "Check the error message, fix the tool arguments, and retry.";
    case "PROCESS_NOT_FOUND":
      return "Call list_processes to inspect active processes and use a valid process_id.";
    case "TIMEOUT":
      return "Retry with a smaller scope or use start_process / wait_for_process_output for long-running commands.";
    case "NOT_A_GIT_REPO":
      return "This folder is not a git repository. Use undo_edit to revert recent file changes.";
    case "CONTEXT_CONFLICT":
      return "Project context changed since your last read. Call get_project_context and merge your update with the latest revision.";
  }
}

export function isRetryableCode(code: WorkspaceMCPErrorCode): boolean {
  switch (code) {
    case "APPROVAL_QUEUE_FULL":
    case "APPROVAL_PENDING":
    case "FILE_CHANGED_DURING_APPROVAL":
    case "TIMEOUT":
      return true;
    default:
      return false;
  }
}

export function toWorkspaceMCPError(err: unknown): WorkspaceMCPError {
  if (err instanceof WorkspaceMCPError) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err ?? "Unknown error");
  if (/SENSITIVE_ACCESS_DENIED/i.test(message)) {
    return new WorkspaceMCPError("SENSITIVE_ACCESS_DENIED", message);
  }
  if (/requires user approval/i.test(message)) {
    return new WorkspaceMCPError("USER_PERMISSION_DENIED", message);
  }
  if (
    /old_string|out of range|Invalid line range|Patch |Invalid URL|Only http|Destination is not allowed|Only localhost|too complex|not a directory/i.test(
      message,
    )
  ) {
    return new WorkspaceMCPError("INVALID_ARGUMENT", message);
  }
  return new WorkspaceMCPError("OPERATION_NOT_SUPPORTED", message);
}

export function toolErrorFromWorkspaceMCP(err: WorkspaceMCPError) {
  const nextStep = nextStepForCode(err.code);
  const retryable = isRetryableCode(err.code);
  const text = `[${err.code}] ${err.message}\nNext step: ${nextStep}`;
  const envelope = {
    error: {
      code: err.code,
      message: err.message,
      next_step: nextStep,
      retryable,
    },
  };
  return {
    content: [
      { type: "text" as const, text },
      { type: "text" as const, text: JSON.stringify(envelope) },
    ],
    structuredContent: envelope,
    isError: true as const,
  };
}

export function toolErrorMessage(err: unknown): string {
  if (err instanceof WorkspaceMCPError) {
    return `[${err.code}] ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return "Unknown error";
}
