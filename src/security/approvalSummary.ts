export type ApprovalRiskLevel = "Low" | "Medium" | "High";

export interface ApprovalSummaryInput {
  who: string;
  operation: string;
  target: string;
  risk: ApprovalRiskLevel;
  addedLines?: number;
  removedLines?: number;
  fileCount?: number;
  hasUndoSnapshot?: boolean;
  isSensitive?: boolean;
}

export interface ApprovalSummary {
  who: string;
  what: string;
  where: string;
  risk: ApprovalRiskLevel;
  riskReason: string;
  ifDenied: string;
  headline: string;
  choices: string[];
  defaultFocusDeny: boolean;
}

export function formatApprovalSummary(input: ApprovalSummaryInput): ApprovalSummary {
  const who = input.who || "AI chat";
  let what = input.operation;
  let riskReason = "This operation modifies workspace state.";
  const ifDenied = "Nothing changes; the AI chat is told you declined.";

  if (
    input.operation === "edit_file" ||
    input.operation === "insert_lines" ||
    input.operation === "replace_range" ||
    input.operation === "write_file"
  ) {
    what = "edit";
    const diff =
      input.addedLines !== undefined || input.removedLines !== undefined
        ? ` (+${input.addedLines ?? 0}, −${input.removedLines ?? 0})`
        : "";
    riskReason = input.isSensitive
      ? "This file may contain secrets or credentials."
      : "You can undo this.";
    const headline = `${who} wants to ${what} ${input.target}${diff}. Risk: ${input.risk}. ${riskReason}`;
    return {
      who,
      what,
      where: input.target,
      risk: input.risk,
      riskReason,
      ifDenied,
      headline,
      choices:
        input.risk === "High"
          ? ["Allow once", "Deny"]
          : ["Allow once", "Allow for this session", "Deny"],
      defaultFocusDeny: input.risk === "High",
    };
  }

  if (
    input.operation === "create_file" ||
    input.operation === "create_directory" ||
    input.operation === "copy_file"
  ) {
    what = "create";
    riskReason = input.isSensitive ? "This path may store secrets." : "You can undo this.";
  } else if (input.operation === "delete_file" || input.operation === "delete_directory") {
    what = "delete";
    const countSuffix = input.fileCount !== undefined ? ` (${input.fileCount} files)` : "";
    riskReason = input.hasUndoSnapshot
      ? "WorkspaceMCP keeps a copy you can restore."
      : "This permanently removes files from disk.";
    const headline = `${who} wants to ${what} ${input.target}${countSuffix}. Risk: ${input.risk}. ${riskReason}`;
    return {
      who,
      what,
      where: input.target,
      risk: "High",
      riskReason,
      ifDenied,
      headline,
      choices: ["Allow once", "Deny"],
      defaultFocusDeny: true,
    };
  } else if (
    input.operation === "run_command" ||
    input.operation === "start_process" ||
    input.operation === "run_checks" ||
    input.operation === "run_tests"
  ) {
    what = "run";
    riskReason =
      input.risk === "High"
        ? "This downloads and runs code on your computer."
        : "This runs a local command in your workspace.";
    const headline = `${who} wants to ${what}: ${input.target}. Risk: ${input.risk}. ${riskReason}`;
    return {
      who,
      what,
      where: input.target,
      risk: input.risk,
      riskReason,
      ifDenied,
      headline,
      choices:
        input.risk === "High"
          ? ["Allow once", "Deny"]
          : ["Allow once", "Allow for this session", "Deny"],
      defaultFocusDeny: input.risk === "High",
    };
  } else if (input.operation === "read_file" || input.operation === "read_files") {
    what = "read";
    riskReason = "This file may contain secrets, API keys, or credentials.";
  }

  const headline = `${who} wants to ${what} ${input.target}. Risk: ${input.risk}. ${riskReason}`;
  return {
    who,
    what,
    where: input.target,
    risk: input.risk,
    riskReason,
    ifDenied,
    headline,
    choices:
      input.risk === "High"
        ? ["Allow once", "Deny"]
        : ["Allow once", "Allow for this session", "Deny"],
    defaultFocusDeny: input.risk === "High",
  };
}
