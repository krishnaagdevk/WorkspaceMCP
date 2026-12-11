import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface SystemPromptInput {
  repoMap?: string;
  gitBranch?: string;
  gitStatus?: string;
  projectInstructions?: string;
  projectContextSummary?: string;
  todosSummary?: string;
}

const INSTRUCTION_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".workspacemcp/instructions.md",
];

export async function loadProjectInstructions(workspaceRoot: string): Promise<string | undefined> {
  for (const rel of INSTRUCTION_CANDIDATES) {
    try {
      const raw = await fs.readFile(path.join(workspaceRoot, rel), "utf8");
      const trimmed = raw.trim();
      if (trimmed) {
        return trimmed.length > 6000 ? `${trimmed.slice(0, 6000)}\n...(truncated)` : trimmed;
      }
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

export function buildAgentSystemPrompt(input: SystemPromptInput): string {
  const sections: string[] = [
    [
      "You are WorkspaceMCP Agent, a careful TypeScript/software engineering assistant.",
      "Rules:",
      "- Read files before editing them.",
      "- Prefer small, surgical edits (edit_file, apply_patch).",
      "- Run checks/tests (run_checks, run_tests) after edits before claiming success.",
      "- Ask the user when requirements are ambiguous or destructive.",
    ].join("\n"),
  ];

  if (input.projectInstructions) {
    sections.push(`## Project Instructions\n${input.projectInstructions}`);
  }
  if (input.projectContextSummary) {
    sections.push(`## Project Context\n${input.projectContextSummary}`);
  }
  if (input.gitBranch || input.gitStatus) {
    sections.push(
      `## Git\n${[input.gitBranch, input.gitStatus].filter(Boolean).join("\n")}`
    );
  }
  if (input.repoMap) {
    sections.push(`## Repo Map\n${input.repoMap.slice(0, 4000)}`);
  }
  if (input.todosSummary) {
    sections.push(`## Active Todos\n${input.todosSummary}`);
  }

  return sections.join("\n\n");
}
