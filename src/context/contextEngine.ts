import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { WorkspaceMCPError } from "../core/errors.js";
import { redactSecrets } from "../execution/outputRedaction.js";
import {
  emptyProjectContext,
  type ContextHistoryEntry,
  type DecisionStatus,
  type ProjectContext,
  type ProjectDecision,
} from "./projectContext.js";

const MAX_HISTORY = 200;
const MAX_RECENT_FILES = 15;
const MAX_FIELD_CHARS = 4000;

function sanitizeText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return redactSecrets(value).slice(0, MAX_FIELD_CHARS);
}

function sanitizeList(values: string[] | undefined): string[] | undefined {
  if (!values) {
    return undefined;
  }
  return values
    .map((v) => redactSecrets(v).trim().slice(0, 500))
    .filter(Boolean)
    .slice(0, 100);
}

export class ContextEngine {
  private readonly storeDir: string;
  private enabled: boolean;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    globalStorage: string | { fsPath: string },
    enabled: boolean,
    private readonly workspaceRoots: () => string[],
    private readonly onCorrupt?: (backupPath: string) => void,
  ) {
    const basePath = typeof globalStorage === "string" ? globalStorage : globalStorage.fsPath;
    this.storeDir = path.join(basePath, "context");
    this.enabled = enabled;
  }

  private readonly pendingTouches = new Map<
    string,
    { path: string; tool: string; timestamp: string; updatedBy?: string }
  >();
  private touchFlushTimer: ReturnType<typeof setTimeout> | undefined;

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  projectId(): string {
    const roots = this.workspaceRoots().sort().join("|");
    return crypto.createHash("sha256").update(roots).digest("hex").slice(0, 16);
  }

  async flush(): Promise<void> {
    if (this.touchFlushTimer) {
      clearTimeout(this.touchFlushTimer);
      this.touchFlushTimer = undefined;
    }
    this.flushPendingTouches();
    await this.writeChain;
  }

  async getContext(): Promise<ProjectContext> {
    if (!this.enabled) {
      return emptyProjectContext(this.projectId(), this.workspaceRoots());
    }
    await this.writeChain;
    return this.readContextFile();
  }

  private async readContextFile(): Promise<ProjectContext & { _needsV1Backup?: boolean }> {
    const file = this.contextFile();
    try {
      const raw = await fs.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as Partial<ProjectContext>;
      const isV1 = typeof parsed.revision !== "number";
      const normalizedDecisions: ProjectDecision[] = (parsed.decisions ?? []).map((d) => ({
        id: d.id,
        title: d.title,
        reason: d.reason,
        date: d.date,
        updatedBy: d.updatedBy,
        tags: Array.isArray((d as Partial<ProjectDecision>).tags)
          ? (d as ProjectDecision).tags
          : [],
        status: (d as Partial<ProjectDecision>).status ?? "accepted",
        ...((d as Partial<ProjectDecision>).supersedes
          ? { supersedes: (d as ProjectDecision).supersedes }
          : {}),
      }));
      return {
        projectId: parsed.projectId ?? this.projectId(),
        revision: isV1 ? 1 : (parsed.revision as number),
        workspaceRoots: this.workspaceRoots(),
        ...(parsed.handoff ? { handoff: parsed.handoff } : {}),
        projectSummary: parsed.projectSummary,
        currentObjective: parsed.currentObjective,
        activeTask: parsed.activeTask,
        taskStatus: parsed.taskStatus,
        lastCheck: parsed.lastCheck,
        decisions: normalizedDecisions,
        importantFiles: parsed.importantFiles ?? [],
        recentFiles: parsed.recentFiles ?? [],
        knownIssues: parsed.knownIssues ?? [],
        todos: parsed.todos ?? [],
        architectureNotes: parsed.architectureNotes,
        conventions: parsed.conventions,
        lastUpdated: parsed.lastUpdated ?? new Date().toISOString(),
        updatedBy: parsed.updatedBy,
        history: parsed.history ?? [],
        ...(isV1 ? { _needsV1Backup: true } : {}),
      };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return emptyProjectContext(this.projectId(), this.workspaceRoots());
      }
      if (err instanceof SyntaxError) {
        const backupPath = `${file}.corrupt-${Date.now()}`;
        await fs.copyFile(file, backupPath).catch(() => undefined);
        this.onCorrupt?.(backupPath);
        return emptyProjectContext(this.projectId(), this.workspaceRoots());
      }
      throw err;
    }
  }

  private async maybeBackupV1(): Promise<void> {
    const file = this.contextFile();
    const backup = `${file}.v1-backup`;
    try {
      await fs.access(backup);
    } catch {
      await fs.copyFile(file, backup).catch(() => undefined);
    }
  }

  private async writeContextFileAtomic(
    next: ProjectContext,
    needsV1Backup?: boolean,
  ): Promise<void> {
    await fs.mkdir(this.storeDir, { recursive: true });
    if (needsV1Backup) {
      await this.maybeBackupV1();
    }
    const target = this.contextFile();
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      const { ...clean } = next as ProjectContext & { _needsV1Backup?: boolean };
      delete clean._needsV1Backup;
      await fs.writeFile(tmp, JSON.stringify(clean, null, 2), "utf8");
      await fs.rename(tmp, target);
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async updateContext(
    patch: Partial<ProjectContext> & {
      updatedBy?: string;
      todosAdd?: string[];
      todosDone?: string[];
      expectedRevision?: number;
    },
    agentLabel?: string,
  ): Promise<ProjectContext> {
    if (!this.enabled) {
      throw new Error("Project context is disabled in settings.");
    }
    return this.enqueueWrite(async () => {
      const current = await this.readContextFile();
      if (patch.expectedRevision !== undefined && patch.expectedRevision !== current.revision) {
        const recentFields = [...new Set(current.history.slice(-10).map((h) => h.field))];
        throw new WorkspaceMCPError(
          "CONTEXT_CONFLICT",
          `Expected revision ${patch.expectedRevision}, but current revision is ${current.revision}. Changed fields: ${recentFields.join(", ") || "unknown"}.`,
        );
      }
      const updatedBy = patch.updatedBy ?? agentLabel ?? current.updatedBy;

      let nextTodos = sanitizeList(patch.todos) ?? [...current.todos];
      if (patch.todosAdd?.length) {
        const existing = new Set(nextTodos);
        for (const item of sanitizeList(patch.todosAdd) ?? []) {
          if (!existing.has(item)) {
            nextTodos.push(item);
            existing.add(item);
          }
        }
      }
      if (patch.todosDone?.length) {
        const doneSet = new Set(patch.todosDone.map((d) => d.trim().toLowerCase()));
        nextTodos = nextTodos.filter((t) => !doneSet.has(t.trim().toLowerCase()));
      }

      const { todosAdd: _a, todosDone: _d, expectedRevision: _er, ...restPatch } = patch;
      const next: ProjectContext = {
        ...current,
        ...restPatch,
        revision: (current.revision ?? 0) + 1,
        projectSummary: sanitizeText(patch.projectSummary ?? current.projectSummary),
        currentObjective: sanitizeText(patch.currentObjective ?? current.currentObjective),
        activeTask: sanitizeText(patch.activeTask ?? current.activeTask),
        architectureNotes: sanitizeText(patch.architectureNotes ?? current.architectureNotes),
        conventions: sanitizeText(patch.conventions ?? current.conventions),
        projectId: current.projectId,
        workspaceRoots: this.workspaceRoots(),
        decisions: patch.decisions ?? current.decisions,
        importantFiles: patch.importantFiles ?? current.importantFiles,
        recentFiles: patch.recentFiles ?? current.recentFiles ?? [],
        knownIssues: sanitizeList(patch.knownIssues) ?? current.knownIssues,
        todos: nextTodos,
        history: [...current.history],
        lastUpdated: new Date().toISOString(),
        updatedBy,
      };

      const historyEntries: ContextHistoryEntry[] = [];
      for (const field of [
        "projectSummary",
        "currentObjective",
        "activeTask",
        "taskStatus",
        "architectureNotes",
        "conventions",
      ] as const) {
        if (patch[field] !== undefined && next[field] !== current[field]) {
          historyEntries.push({
            timestamp: next.lastUpdated,
            updatedBy,
            field,
            summary: String(next[field]).slice(0, 500),
          });
        }
      }
      next.history = [...next.history, ...historyEntries].slice(-MAX_HISTORY);

      await this.writeContextFileAtomic(next, current._needsV1Backup);
      return next;
    });
  }

  async addDecision(
    decision: {
      id?: string;
      date?: string;
      title: string;
      reason?: string;
      updatedBy?: string;
      tags?: string[];
      status?: DecisionStatus;
      supersedes?: string;
    },
    agentLabel?: string,
  ): Promise<ProjectContext> {
    if (!this.enabled) {
      throw new Error("Project context is disabled in settings.");
    }
    return this.enqueueWrite(async () => {
      const ctx = await this.readContextFile();
      const entry: ProjectDecision = {
        id: decision.id ?? crypto.randomUUID(),
        title: redactSecrets(decision.title).slice(0, 300),
        reason: decision.reason ? redactSecrets(decision.reason).slice(0, 1000) : undefined,
        date: decision.date ?? new Date().toISOString().slice(0, 10),
        updatedBy: decision.updatedBy ?? agentLabel,
        tags: (decision.tags ?? [])
          .map((t) => t.trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, 10),
        status: decision.status ?? "accepted",
        ...(decision.supersedes ? { supersedes: decision.supersedes } : {}),
      };
      const decisions = ctx.decisions.map((d) =>
        decision.supersedes && (d.id === decision.supersedes || d.title === decision.supersedes)
          ? { ...d, status: "superseded" as const }
          : d,
      );
      const next: ProjectContext = {
        ...ctx,
        revision: (ctx.revision ?? 0) + 1,
        decisions: [...decisions, entry],
        lastUpdated: new Date().toISOString(),
        updatedBy: agentLabel ?? ctx.updatedBy,
        history: [
          ...ctx.history,
          {
            timestamp: new Date().toISOString(),
            updatedBy: agentLabel,
            field: "decision",
            summary: entry.title,
          },
        ].slice(-MAX_HISTORY),
      };
      await this.writeContextFileAtomic(next, ctx._needsV1Backup);
      return next;
    });
  }

  async queryContext(options?: {
    query?: string;
    tags?: string[];
    section?: "summary" | "decisions" | "todos" | "issues" | "files" | "history";
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const ctx = await this.getContext();
    const limit = Math.max(1, Math.min(options?.limit ?? 10, 50));
    const q = options?.query?.trim().toLowerCase();
    const tagFilter = options?.tags?.map((t) => t.trim().toLowerCase()).filter(Boolean);

    const matchesQuery = (text: string | undefined) => !q || (text ?? "").toLowerCase().includes(q);

    let decisions = ctx.decisions;
    if (tagFilter && tagFilter.length > 0) {
      decisions = decisions.filter((d) =>
        tagFilter.some((tf) => d.tags.some((t) => t.toLowerCase() === tf)),
      );
    }
    if (q) {
      decisions = decisions.filter((d) => matchesQuery(d.title) || matchesQuery(d.reason));
    }
    const todos = q ? ctx.todos.filter((t) => matchesQuery(t)) : ctx.todos;
    const issues = q ? ctx.knownIssues.filter((i) => matchesQuery(i)) : ctx.knownIssues;
    const files = q
      ? ctx.importantFiles.filter((f) => matchesQuery(f.path) || matchesQuery(f.purpose))
      : ctx.importantFiles;
    const history = q
      ? ctx.history.filter((h) => matchesQuery(h.field) || matchesQuery(h.summary))
      : ctx.history;

    const slicedDecisions = decisions.slice(-limit);
    const slicedTodos = todos.slice(0, limit);
    const slicedIssues = issues.slice(0, limit);
    const slicedFiles = files.slice(0, limit);
    const slicedHistory = history.slice(-limit);

    const omitted = {
      decisions: Math.max(0, decisions.length - slicedDecisions.length),
      todos: Math.max(0, todos.length - slicedTodos.length),
      knownIssues: Math.max(0, issues.length - slicedIssues.length),
      importantFiles: Math.max(0, files.length - slicedFiles.length),
      history: Math.max(0, history.length - slicedHistory.length),
    };

    const base = {
      projectId: ctx.projectId,
      revision: ctx.revision,
      lastUpdated: ctx.lastUpdated,
      updatedBy: ctx.updatedBy,
      workspaceRoots: ctx.workspaceRoots.map((r) => r.split(/[\\/]/).pop() || r),
    };

    let result: Record<string, unknown>;
    if (options?.section === "decisions") {
      result = { ...base, decisions: slicedDecisions, omitted: { decisions: omitted.decisions } };
    } else if (options?.section === "todos") {
      result = { ...base, todos: slicedTodos, omitted: { todos: omitted.todos } };
    } else if (options?.section === "issues") {
      result = {
        ...base,
        knownIssues: slicedIssues,
        omitted: { knownIssues: omitted.knownIssues },
      };
    } else if (options?.section === "files") {
      result = {
        ...base,
        importantFiles: slicedFiles,
        recentFiles: (ctx.recentFiles ?? []).slice(-limit),
        omitted: { importantFiles: omitted.importantFiles },
      };
    } else if (options?.section === "history") {
      result = { ...base, history: slicedHistory, omitted: { history: omitted.history } };
    } else if (options?.section === "summary") {
      result = {
        ...base,
        projectSummary: ctx.projectSummary,
        currentObjective: ctx.currentObjective,
        activeTask: ctx.activeTask,
        taskStatus: ctx.taskStatus,
        lastCheck: ctx.lastCheck,
      };
    } else {
      result = {
        ...base,
        projectSummary: ctx.projectSummary?.slice(0, 600),
        currentObjective: ctx.currentObjective?.slice(0, 600),
        activeTask: ctx.activeTask?.slice(0, 400),
        taskStatus: ctx.taskStatus,
        lastCheck: ctx.lastCheck,
        decisions: slicedDecisions,
        todos: slicedTodos,
        knownIssues: slicedIssues,
        importantFiles: slicedFiles,
        recentFiles: (ctx.recentFiles ?? []).slice(-5),
        history: slicedHistory.slice(-5),
        omitted,
      };
    }

    // Ensure default response stays under 4,000 characters
    let serialized = JSON.stringify(result);
    if (serialized.length > 3950 && !options?.section) {
      result.history = [];
      result.recentFiles = [];
      result.importantFiles = slicedFiles.slice(0, 5);
      result.decisions = slicedDecisions.slice(-5);
      result.todos = slicedTodos.slice(0, 5);
      serialized = JSON.stringify(result);
      if (serialized.length > 3950) {
        result.decisions = slicedDecisions.slice(-2);
        result.knownIssues = slicedIssues.slice(0, 3);
      }
    }
    return result;
  }

  async exportMarkdown(): Promise<string> {
    const ctx = await this.getContext();
    const lines: string[] = [
      `# WorkspaceMCP Project Memory (rev ${ctx.revision})`,
      "",
      `- Updated: ${ctx.lastUpdated}${ctx.updatedBy ? ` by ${ctx.updatedBy}` : ""}`,
      ctx.projectSummary ? `- Summary: ${ctx.projectSummary}` : "",
      ctx.currentObjective ? `- Objective: ${ctx.currentObjective}` : "",
      ctx.activeTask ? `- Active task (${ctx.taskStatus ?? "pending"}): ${ctx.activeTask}` : "",
      "",
      "## Decisions",
      ...(ctx.decisions.length
        ? ctx.decisions.map(
            (d) =>
              `- [${d.status}] **${d.title}** (${d.date})${d.tags.length ? ` [${d.tags.join(", ")}]` : ""}${d.reason ? ` — ${d.reason}` : ""}`,
          )
        : ["- (none)"]),
      "",
      "## TODOs",
      ...(ctx.todos.length ? ctx.todos.map((t) => `- [ ] ${t}`) : ["- (none)"]),
      "",
      "## Known Issues",
      ...(ctx.knownIssues.length ? ctx.knownIssues.map((i) => `- ${i}`) : ["- (none)"]),
      "",
    ];
    return lines.filter((l) => l !== "").join("\n") + "\n";
  }

  async clearContext(): Promise<ProjectContext> {
    if (!this.enabled) {
      throw new Error("Project context is disabled in settings.");
    }
    return this.enqueueWrite(async () => {
      const fresh = emptyProjectContext(this.projectId(), this.workspaceRoots());
      await this.writeContextFileAtomic(fresh);
      return fresh;
    });
  }

  recordFileTouch(filePath: string, tool: string, agentLabel?: string): void {
    if (!this.enabled) {
      return;
    }
    // Re-insert so Map iteration order preserves recency (newest last)
    this.pendingTouches.delete(filePath);
    this.pendingTouches.set(filePath, {
      path: filePath,
      tool,
      timestamp: new Date().toISOString(),
      updatedBy: agentLabel,
    });
    if (!this.touchFlushTimer) {
      this.touchFlushTimer = setTimeout(() => {
        this.touchFlushTimer = undefined;
        this.flushPendingTouches();
      }, 2_000);
      this.touchFlushTimer.unref?.();
    }
  }

  private flushPendingTouches(): void {
    if (this.pendingTouches.size === 0) {
      return;
    }
    const batch = [...this.pendingTouches.values()].reverse();
    this.pendingTouches.clear();

    void this.enqueueWrite(async () => {
      const ctx = await this.readContextFile();
      const batchPaths = new Set(batch.map((b) => b.path));
      const filtered = (ctx.recentFiles ?? []).filter((f) => !batchPaths.has(f.path));
      const updatedRecent = [...batch, ...filtered].slice(0, MAX_RECENT_FILES);
      const latest = batch[0];

      const next: ProjectContext = {
        ...ctx,
        recentFiles: updatedRecent,
        lastUpdated: latest.timestamp,
        updatedBy: latest.updatedBy ?? ctx.updatedBy,
        history: [
          ...ctx.history,
          ...batch.map((b) => ({
            timestamp: b.timestamp,
            updatedBy: b.updatedBy,
            field: "activity",
            summary: `${b.tool}: ${b.path}`.slice(0, 500),
          })),
        ].slice(-MAX_HISTORY),
      };
      await this.writeContextFileAtomic(next);
    }).catch(() => undefined);
  }

  recordCheckResult(success: boolean, gitHead?: string): void {
    if (!this.enabled) {
      return;
    }
    void this.enqueueWrite(async () => {
      const ctx = await this.readContextFile();
      await this.writeContextFileAtomic({
        ...ctx,
        lastCheck: {
          timestamp: new Date().toISOString(),
          success,
          ...(gitHead ? { gitHead } : {}),
        },
      });
    }).catch(() => undefined);
  }

  recordAutomaticFact(summary: string, agentLabel?: string): void {
    if (!this.enabled) {
      return;
    }
    void this.enqueueWrite(async () => {
      const ctx = await this.readContextFile();
      const now = new Date().toISOString();
      const next: ProjectContext = {
        ...ctx,
        lastUpdated: now,
        updatedBy: agentLabel ?? ctx.updatedBy,
        history: [
          ...ctx.history,
          {
            timestamp: now,
            updatedBy: agentLabel,
            field: "activity",
            summary: redactSecrets(summary).slice(0, 500),
          },
        ].slice(-MAX_HISTORY),
      };
      await this.writeContextFileAtomic(next);
    }).catch(() => undefined);
  }

  private contextFile(): string {
    return path.join(this.storeDir, `${this.projectId()}.json`);
  }
}
