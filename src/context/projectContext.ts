export type DecisionStatus = "proposed" | "accepted" | "superseded";

export interface ProjectDecision {
  id: string;
  title: string;
  reason?: string;
  date: string;
  updatedBy?: string;
  tags: string[];
  status: DecisionStatus;
  supersedes?: string;
}

export interface ProjectTask {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done";
  updatedBy?: string;
}

export interface ImportantFileRef {
  path: string;
  purpose?: string;
  importance?: string;
}

export interface ContextHistoryEntry {
  timestamp: string;
  updatedBy?: string;
  field: string;
  summary: string;
}

export interface RecentFileTouch {
  path: string;
  tool: string;
  timestamp: string;
  updatedBy?: string;
}

export interface LastCheckSummary {
  timestamp: string;
  success: boolean;
  gitHead?: string;
}

export interface ProjectHandoff {
  done: string[];
  next_step: string;
  open_questions: string[];
  checkpoint_id?: string;
  verified: boolean;
  updatedAt?: string;
  updatedBy?: string;
  automatic?: boolean;
}

export interface ProjectContext {
  projectId: string;
  revision: number;
  workspaceRoots: string[];
  handoff?: ProjectHandoff;
  projectSummary?: string;
  currentObjective?: string;
  activeTask?: string;
  taskStatus?: "pending" | "in_progress" | "done";
  lastCheck?: LastCheckSummary;
  decisions: ProjectDecision[];
  importantFiles: ImportantFileRef[];
  recentFiles?: RecentFileTouch[];
  knownIssues: string[];
  todos: string[];
  architectureNotes?: string;
  conventions?: string;
  lastUpdated: string;
  updatedBy?: string;
  history: ContextHistoryEntry[];
}

export function emptyProjectContext(projectId: string, workspaceRoots: string[]): ProjectContext {
  const now = new Date().toISOString();
  return {
    projectId,
    revision: 0,
    workspaceRoots,
    decisions: [],
    importantFiles: [],
    recentFiles: [],
    knownIssues: [],
    todos: [],
    lastUpdated: now,
    history: [],
  };
}
