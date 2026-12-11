import * as path from "node:path";
import * as vscode from "vscode";
import { AuthenticationManager } from "../auth/authenticationManager.js";
import { AuditEngine } from "../audit/auditEngine.js";
import { ActivityBus } from "../audit/activityBus.js";
import { UsageMeter } from "../audit/usageMeter.js";
import { ContextEngine } from "../context/contextEngine.js";
import { loadWorkspaceMCPLimits } from "../config/limits.js";
import { loadExecutionLimits, type ExecutionLimits } from "../config/executionLimits.js";
import { ProcessManager } from "../execution/processManager.js";
import { JobManager } from "../execution/jobManager.js";
import { SecurityEngine } from "../security/securityEngine.js";
import { WorkspaceManager } from "../security/workspaceManager.js";
import { gitProviderForRoot } from "../git/gitContextProvider.js";
import type { GitContextProvider } from "../git/gitContextProvider.js";
import { ToolPermissionStore } from "../security/toolPermissions.js";
import { SessionApprovalStore } from "../security/sessionApprovals.js";
import { ScriptApprovalStore } from "../security/scriptApprovals.js";
import { EditHistoryStore } from "../workspace/editing.js";
import { ReadTracker } from "../workspace/readTracker.js";
import { FileHistoryStore } from "../history/fileHistory.js";

export class AppServices {
  readonly auth: AuthenticationManager;
  readonly audit: AuditEngine;
  readonly activity = new ActivityBus(50);
  readonly usage = new UsageMeter();
  readonly context: ContextEngine;
  workspace!: WorkspaceManager;
  security!: SecurityEngine;
  git!: GitContextProvider;
  executionLimits!: ExecutionLimits;
  processes!: ProcessManager;
  jobs!: JobManager;
  readonly toolPermissions: ToolPermissionStore;
  readonly sessionApprovals = new SessionApprovalStore();
  readonly scriptApprovals: ScriptApprovalStore;
  readonly readTracker = new ReadTracker(500);
  editHistory: EditHistoryStore;
  fileHistory?: FileHistoryStore;

  private constructor(
    readonly vscodeContext: vscode.ExtensionContext,
    auditEnabled: boolean,
    contextEnabled: boolean,
  ) {
    this.auth = new AuthenticationManager(vscodeContext.secrets);
    this.audit = new AuditEngine(vscodeContext.globalStorageUri, auditEnabled);
    this.context = new ContextEngine(
      vscodeContext.globalStorageUri,
      contextEnabled,
      () => this.workspace?.roots.map((r) => r.path) ?? [],
    );
    this.toolPermissions = new ToolPermissionStore(vscodeContext);
    this.scriptApprovals = new ScriptApprovalStore(vscodeContext.workspaceState);
    this.editHistory = new EditHistoryStore(30);
  }

  static create(vscodeContext: vscode.ExtensionContext): AppServices {
    const config = vscode.workspace.getConfiguration("workspacemcp");
    return new AppServices(
      vscodeContext,
      config.get<boolean>("auditLogEnabled", true),
      config.get<boolean>("contextEnabled", true),
    );
  }

  async bindWorkspace(folders: readonly vscode.WorkspaceFolder[]): Promise<void> {
    this.workspace = await WorkspaceManager.create(folders);
    this.security = new SecurityEngine(this.workspace, loadWorkspaceMCPLimits());
    this.executionLimits = loadExecutionLimits();
    this.jobs?.disposeAll();
    this.processes?.disposeAll();
    this.processes = new ProcessManager(this.executionLimits);
    this.jobs = new JobManager(this.processes);
    this.git = gitProviderForRoot(this.workspace.primary.root);
    this.editHistory = new EditHistoryStore(
      30,
      path.join(
        this.vscodeContext.globalStorageUri.fsPath,
        `edit-history-${this.context.projectId()}.json`,
      ),
    );
    const config = vscode.workspace.getConfiguration("workspacemcp");
    this.fileHistory = new FileHistoryStore({
      storageRoot: this.vscodeContext.globalStorageUri.fsPath,
      projectId: this.context.projectId(),
      maxRevisionsPerFile: config.get<number>("history.maxRevisionsPerFile", 50),
      maxStorageMB: config.get<number>("history.maxStorageMB", 150),
    });
    await this.fileHistory.init();
  }

  refreshConfig(): void {
    const config = vscode.workspace.getConfiguration("workspacemcp");
    this.audit.setEnabled(config.get<boolean>("auditLogEnabled", true));
    this.context.setEnabled(config.get<boolean>("contextEnabled", true));
    if (this.workspace) {
      this.security = new SecurityEngine(this.workspace, loadWorkspaceMCPLimits());
      this.executionLimits = loadExecutionLimits();
    }
  }

  disposeExecution(): void {
    this.processes?.disposeAll();
  }
}
