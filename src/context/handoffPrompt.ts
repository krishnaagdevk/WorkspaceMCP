import * as path from "node:path";
import type { ProjectContext } from "./projectContext.js";

export interface HandoffPromptExtras {
  gitBranch?: string;
  gitStatus?: string;
}

/**
 * Formats a self-contained, token-efficient Markdown handoff prompt so a user
 * switching between AI clients (e.g. Claude -> Grok/Gemini/ChatGPT) can
 * immediately continue work in a new chat with full project continuity.
 */
export function buildHandoffPrompt(
  ctx: ProjectContext,
  extras?: HandoffPromptExtras
): string {
  const workspaceName =
    ctx.workspaceRoots.length > 0 ? path.basename(ctx.workspaceRoots[0]) : "workspace";

  const lines: string[] = [
    `# Project Handoff: ${workspaceName}`,
    "",
    "You are continuing work on this workspace via **WorkspaceMCP MCP**.",
    "Review the shared context below, call `get_project_context` / `git_status` if you need fresh details, and continue from the active task. Update `update_project_context` when you finish milestones.",
    "",
  ];

  if (ctx.updatedBy) {
    lines.push(`- **Last updated by:** ${ctx.updatedBy} (${ctx.lastUpdated})`);
  } else {
    lines.push(`- **Last updated:** ${ctx.lastUpdated}`);
  }
  if (extras?.gitBranch?.trim()) {
    lines.push(`- **Git branch:** ${extras.gitBranch.trim()}`);
  }
  lines.push("");

  if (ctx.projectSummary?.trim()) {
    lines.push("## Project Summary", ctx.projectSummary.trim(), "");
  }

  if (ctx.currentObjective?.trim() || ctx.activeTask?.trim()) {
    lines.push("## Current Work");
    if (ctx.currentObjective?.trim()) {
      lines.push(`- **Objective:** ${ctx.currentObjective.trim()}`);
    }
    if (ctx.activeTask?.trim()) {
      const status = ctx.taskStatus ? ` [${ctx.taskStatus}]` : "";
      lines.push(`- **Active task:** ${ctx.activeTask.trim()}${status}`);
    }
    lines.push("");
  }

  if (ctx.todos.length > 0) {
    lines.push("## Remaining TODOs");
    for (const todo of ctx.todos) {
      lines.push(`- [ ] ${todo}`);
    }
    lines.push("");
  }

  if (ctx.decisions.length > 0) {
    lines.push("## Key Decisions");
    for (const d of ctx.decisions.slice(-10)) {
      lines.push(d.reason ? `- **${d.title}:** ${d.reason}` : `- **${d.title}**`);
    }
    lines.push("");
  }

  if (ctx.knownIssues.length > 0) {
    lines.push("## Known Issues");
    for (const issue of ctx.knownIssues) {
      lines.push(`- ${issue}`);
    }
    lines.push("");
  }

  if (ctx.architectureNotes?.trim()) {
    lines.push("## Architecture Notes", ctx.architectureNotes.trim(), "");
  }

  if (ctx.conventions?.trim()) {
    lines.push("## Conventions", ctx.conventions.trim(), "");
  }

  if (ctx.importantFiles.length > 0) {
    lines.push("## Important Files");
    for (const f of ctx.importantFiles) {
      lines.push(f.purpose ? `- \`${f.path}\` — ${f.purpose}` : `- \`${f.path}\``);
    }
    lines.push("");
  }

  if ((ctx.recentFiles?.length ?? 0) > 0) {
    lines.push("## Recently Touched Files");
    for (const f of (ctx.recentFiles ?? []).slice(0, 12)) {
      const by = f.updatedBy ? ` (${f.updatedBy})` : "";
      lines.push(`- \`${f.path}\` via \`${f.tool}\`${by}`);
    }
    lines.push("");
  }

  if (extras?.gitStatus?.trim()) {
    const trimmedStatus = extras.gitStatus.trim().split(/\r?\n/).slice(0, 25).join("\n");
    lines.push("## Working Tree (`git status`)", "```", trimmedStatus, "```", "");
  }

  const recentEvents = ctx.history.slice(-8);
  if (recentEvents.length > 0) {
    lines.push("## Recent Activity");
    for (const ev of recentEvents) {
      const by = ev.updatedBy ? ` [${ev.updatedBy}]` : "";
      lines.push(`- ${ev.field}${by}: ${ev.summary}`);
    }
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}
