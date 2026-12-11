export type AgentTemplateClient = "claude" | "gemini" | "chatgpt" | "grok" | "kimi";

export interface AgentTemplate {
  id: AgentTemplateClient;
  label: string;
  pasteWhere: string;
  instructions: string;
}

const CORE_LOOP = [
  "Work with WorkspaceMCP in this strict loop:",
  "1. Call `start_session` first to load project context, git state, checks, and rules.",
  "2. State a short plan before editing.",
  "3. Call `create_checkpoint` before multi-file edits.",
  "4. Batch reads (`read_files`); always read before editing. Prefer small diffs with `edit_file` or `apply_patch`.",
  "5. Run `run_checks` after edits. Fix failures (at most 3 attempts, then stop and ask).",
  "6. If `run_checks` or `run_command` returns a `job_id`, poll with `wait_for_process_output` instead of rerunning.",
  "7. Never retry a denied approval prompt; explain what you wanted to change and ask how to proceed.",
  "8. Before finishing or running out of quota, call `update_project_context` with what is done and what is next.",
  "9. Report only verified changes and note anything unverified.",
].join("\n");

const HANDOFF_NOTE =
  "When splitting work across clients (e.g., planning/review here, mechanical edits elsewhere), save decisions and next steps via `update_project_context` so the next chat resumes cleanly.";

export const AGENT_TEMPLATES: Record<AgentTemplateClient, AgentTemplate> = {
  claude: {
    id: "claude",
    label: "Claude Project",
    pasteWhere: "your Claude Project's custom instructions",
    instructions: `${CORE_LOOP}\n\n${HANDOFF_NOTE}`,
  },
  gemini: {
    id: "gemini",
    label: "Gemini Gem",
    pasteWhere: "your Gemini Gem instructions",
    instructions: `${CORE_LOOP}\nKeep tool calls minimal and batched to preserve free-tier quota.\n${HANDOFF_NOTE}`,
  },
  chatgpt: {
    id: "chatgpt",
    label: "ChatGPT",
    pasteWhere: "ChatGPT custom instructions",
    instructions: `${CORE_LOOP}\n\n${HANDOFF_NOTE}`,
  },
  grok: {
    id: "grok",
    label: "Grok",
    pasteWhere: "Grok custom instructions",
    instructions: `${CORE_LOOP}\nKeep responses concise and batch file reads.\n${HANDOFF_NOTE}`,
  },
  kimi: {
    id: "kimi",
    label: "Kimi",
    pasteWhere: "Kimi system prompt / instructions",
    instructions: `${CORE_LOOP}\nBatch reads and poll jobs rather than rerunning.\n${HANDOFF_NOTE}`,
  },
};

export function listAgentTemplates(): AgentTemplate[] {
  return Object.values(AGENT_TEMPLATES);
}
