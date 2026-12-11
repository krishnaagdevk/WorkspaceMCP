import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as vscode from "vscode";
import { z } from "zod";
import {
  buildBudgetInfo,
  clampMaxChars,
  DEFAULT_COMMAND_MAX_CHARS,
  DEFAULT_DIFF_MAX_CHARS,
  DEFAULT_HTTP_MAX_CHARS,
  sliceHeadTailChars,
  slicePagedChars,
} from "../core/budget.js";
import { WorkspaceMCPError } from "../core/errors.js";
import { runShellCommand, type CommandProgressInfo } from "../execution/commandRunner.js";
import { authorizeCommand } from "../execution/executionSecurity.js";
import { gatherEnvironmentInfo } from "../execution/environmentInfo.js";
import {
  classifyLocalPort,
  DEFAULT_ALLOWED_LOCAL_PORTS,
  httpRequestLocal,
  resolveUrlPort,
  validateLocalHttpUrl,
  waitForLocalServer,
} from "../execution/httpClient.js";
import {
  buildTargetedTestCommand,
  detectProject,
  parseTestSummary,
  resolveTestCommand,
} from "../execution/testRunner.js";
import { executeChecks } from "../execution/checksRunner.js";
import { resolveCommandCwd } from "../execution/workspaceCwd.js";
import {
  createCheckpoint,
  listCheckpoints,
  previewRestoreCheckpoint,
  restoreCheckpoint,
} from "../git/checkpoint.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";
import type { ToolHandlersContext } from "./tools.js";
import { runTool, okJson, gitForRoot, setAuditCallMeta } from "./tools.js";
import { getToolAnnotations } from "./toolDefinitions.js";

export function registerExecutionTools(server: McpServer, ctx: ToolHandlersContext): void {
  registerRunCommand(server, ctx);
  registerProcessTools(server, ctx);
  registerReadTerminal(server, ctx);
  registerDiagnostics(server, ctx);
  registerRunTests(server, ctx);
  registerListLocalServers(server, ctx);
  registerHttpRequest(server, ctx);
  registerGetEnvironment(server, ctx);
  registerGitReadTools(server, ctx);
  registerWorkspaceIntelligence(server, ctx);
}

function createProgressReporter(
  extra: {
    _meta?: { progressToken?: string | number };
    sendNotification?: (notification: {
      method: "notifications/progress";
      params: { progressToken: string | number; progress: number; message?: string };
    }) => Promise<void>;
  } | undefined,
  label: string
): ((info: CommandProgressInfo) => void) | undefined {
  const progressToken = extra?._meta?.progressToken;
  const sendNotification = extra?.sendNotification;
  if (progressToken === undefined || !sendNotification) {
    return undefined;
  }
  let step = 0;
  return ({ bytes, elapsedMs }) => {
    step++;
    const kb = Math.max(1, Math.round(bytes / 1024));
    const sec = (elapsedMs / 1000).toFixed(1);
    void sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress: step,
        message: `${label}: ${kb} KB output (${sec}s elapsed)`,
      },
    }).catch(() => undefined);
  };
}

function getSyncBudgetMs(): number {
  const raw = vscode.workspace
    .getConfiguration("workspacemcp")
    .get<number>("execution.syncBudgetMs", 25_000);
  if (!Number.isFinite(raw)) {
    return 25_000;
  }
  return Math.min(90_000, Math.max(5_000, raw));
}

function registerRunCommand(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "run_command",
    {
      annotations: getToolAnnotations("run_command"),
      description: "Run a shell command in the workspace.",
      inputSchema: {
        command: z.string().describe("Shell command to execute"),
        cwd: z.string().optional().describe("Workspace-relative working directory"),
        timeout_ms: z.number().int().positive().optional().describe("Timeout in milliseconds"),
        shell: z.string().optional().describe("Optional shell executable"),
        max_chars: z.number().int().positive().optional().describe("Max stdout+stderr chars (default 8000, cap 64000)"),
      },
    },
    async ({ command, cwd, timeout_ms, shell, max_chars }) => {
      return runTool(ctx, "run_command", cwd ?? ".", async () => {
        if (!command?.trim()) {
          throw new WorkspaceMCPError("INVALID_ARGUMENT", "command is required.");
        }
        setAuditCallMeta({ command });
        const absCwd = await resolveCommandCwd(ctx.workspace, cwd);
        await authorizeCommand(ctx.permissions, command, "run_command", shell, {
          root: ctx.workspace.primary.root,
          cwd: absCwd,
        });
        const limits = ctx.services.executionLimits;
        const cfg = vscode.workspace.getConfiguration("workspacemcp");
        const maxLifetimeMs = timeout_ms ?? limits.defaultCommandTimeoutMs;
        const effectiveShell =
          shell ??
          (process.platform === "win32"
            ? cfg.get<string>("execution.defaultShell", "cmd")
            : undefined);

        const outcome = await ctx.services.jobs.runWithBudget({
          key: `run_command::${absCwd}::${command}::${effectiveShell ?? ""}`,
          command,
          cwd: absCwd,
          shell: effectiveShell,
          syncBudgetMs: getSyncBudgetMs(),
          maxLifetimeMs,
        });

        if (outcome.kind === "running") {
          setAuditCallMeta({ command, exitCode: null });
          return okJson({
            status: outcome.status,
            job_id: outcome.job_id,
            elapsed_ms: outcome.elapsed_ms,
            output_tail: outcome.output_tail,
            next_step: outcome.next_step,
          });
        }

        const limitChars = clampMaxChars(max_chars, DEFAULT_COMMAND_MAX_CHARS);
        const totalOut = outcome.stdout.length + outcome.stderr.length;
        let outStdout = outcome.stdout;
        let outStderr = outcome.stderr;
        let truncated = false;
        if (totalOut > limitChars) {
          truncated = true;
          const stdoutBudget = Math.floor((limitChars * outcome.stdout.length) / Math.max(1, totalOut));
          const stderrBudget = limitChars - stdoutBudget;
          outStdout = sliceHeadTailChars(outcome.stdout, stdoutBudget).text;
          outStderr = sliceHeadTailChars(outcome.stderr, stderrBudget).text;
        }
        const usedChars = outStdout.length + outStderr.length;
        setAuditCallMeta({ command, exitCode: outcome.exitCode });

        return okJson({
          status: "done",
          command,
          cwd: absCwd,
          exitCode: outcome.exitCode,
          stdout: outStdout,
          stderr: outStderr,
          timedOut: outcome.timedOut,
          cancelled: false,
          durationMs: outcome.durationMs,
          success: outcome.success,
          budget: buildBudgetInfo({ usedChars, limitChars, truncated }),
        });
      });
    }
  );
}

function registerProcessTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "start_process",
    {
      annotations: getToolAnnotations("start_process"),
      description: "Start a managed shell process.",
      inputSchema: {
        command: z.string(),
        cwd: z.string().optional(),
        shell: z.string().optional(),
      },
    },
    async ({ command, cwd, shell }) => {
      return runTool(ctx, "start_process", cwd ?? ".", async () => {
        if (!command?.trim()) {
          throw new WorkspaceMCPError("INVALID_ARGUMENT", "command is required.");
        }
        setAuditCallMeta({ command });
        const absCwd = await resolveCommandCwd(ctx.workspace, cwd);
        await authorizeCommand(ctx.permissions, command, "start_process", shell, {
          root: ctx.workspace.primary.root,
          cwd: absCwd,
        });
        const effectiveShell =
          shell ??
          (process.platform === "win32"
            ? vscode.workspace
                .getConfiguration("workspacemcp")
                .get<string>("execution.defaultShell", "cmd")
            : undefined);
        try {
          const started = ctx.services.processes.startProcess(command, absCwd, effectiveShell);
          return okJson(started);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Failed to start process.";
          throw new WorkspaceMCPError("OPERATION_NOT_SUPPORTED", msg);
        }
      });
    }
  );

  server.registerTool(
    "read_process_output",
    {
      annotations: getToolAnnotations("read_process_output"),
      description: "Read stdout/stderr from a managed process.",
      inputSchema: {
        processId: z.string().optional().describe("Process ID"),
        process_id: z.string().optional().describe("Alias of processId"),
        maxLines: z.number().int().positive().optional(),
        maxBytes: z.number().int().positive().optional(),
      },
    },
    async ({ processId, process_id, maxLines, maxBytes }) => {
      const pid = processId ?? process_id ?? "";
      return runTool(ctx, "read_process_output", pid, async () => {
        if (!pid) {
          throw new WorkspaceMCPError("INVALID_ARGUMENT", "processId is required.");
        }
        try {
          const out = ctx.services.processes.readOutput(pid, maxLines, maxBytes);
          return okJson(out);
        } catch (err: unknown) {
          if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
            throw new WorkspaceMCPError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
          }
          throw err;
        }
      });
    }
  );

  server.registerTool(
    "wait_for_process_output",
    {
      annotations: getToolAnnotations("wait_for_process_output"),
      description: "Poll a process or job_id for output.",
      inputSchema: {
        processId: z.string().optional(),
        process_id: z.string().optional(),
        job_id: z.string().optional(),
        pattern: z.string().min(1).optional(),
        is_regex: z.boolean().optional(),
        stream: z.enum(["stdout", "stderr", "both"]).optional(),
        timeout_ms: z.number().int().positive().max(120000).optional(),
      },
    },
    async ({ processId, process_id, job_id, pattern, is_regex, stream, timeout_ms }) => {
      const pid = job_id ?? processId ?? process_id ?? "";
      return runTool(ctx, "wait_for_process_output", pid, async () => {
        if (!pid) {
          throw new WorkspaceMCPError("INVALID_ARGUMENT", "processId or job_id is required.");
        }
        try {
          if (!pattern) {
            const polled = await ctx.services.jobs.pollJob(pid, timeout_ms ?? 25_000);
            return okJson(polled);
          }
          const out = await ctx.services.processes.waitForOutput(pid, {
            pattern,
            isRegex: is_regex,
            stream,
            timeoutMs: timeout_ms,
          });
          return okJson(out);
        } catch (err: unknown) {
          if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
            throw new WorkspaceMCPError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
          }
          throw err;
        }
      });
    }
  );

  server.registerTool(
    "send_process_input",
    {
      annotations: getToolAnnotations("send_process_input"),
      description: "Write stdin to a running managed process.",
      inputSchema: {
        processId: z.string().optional().describe("Process ID"),
        process_id: z.string().optional().describe("Alias of processId"),
        input: z.string(),
      },
    },
    async ({ processId, process_id, input }) => {
      const pid = processId ?? process_id ?? "";
      return runTool(ctx, "send_process_input", pid, async () => {
        if (!pid) {
          throw new WorkspaceMCPError("INVALID_ARGUMENT", "processId is required.");
        }
        const proc = ctx.services.processes.getSummary(pid);
        if (!proc) {
          throw new WorkspaceMCPError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
        }
        const decision = await ctx.permissions.requestProcessInputPermission(
          pid,
          proc.command,
          input
        );
        if (decision === "deny") {
          throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Process input denied by the user.");
        }
        try {
          ctx.services.processes.sendInput(pid, input);
          return okJson({ processId: pid, accepted: true });
        } catch (err: unknown) {
          if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
            throw new WorkspaceMCPError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
          }
          throw new WorkspaceMCPError("OPERATION_NOT_SUPPORTED", err instanceof Error ? err.message : "Failed.");
        }
      });
    }
  );

  server.registerTool(
    "stop_process",
    {
      annotations: getToolAnnotations("stop_process"),
      description: "Stop a managed process or job.",
      inputSchema: {
        processId: z.string().optional().describe("Process ID"),
        process_id: z.string().optional().describe("Alias of processId"),
        force: z.boolean().optional(),
      },
    },
    async ({ processId, process_id, force }) => {
      const pid = processId ?? process_id ?? "";
      return runTool(ctx, "stop_process", pid, async () => {
        if (!pid) {
          throw new WorkspaceMCPError("INVALID_ARGUMENT", "processId is required.");
        }
        try {
          await ctx.services.processes.stopProcess(pid, force ?? false);
          const summary = ctx.services.processes.getSummary(pid);
          return okJson({ processId: pid, status: summary?.status ?? "stopped" });
        } catch (err: unknown) {
          if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
            throw new WorkspaceMCPError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
          }
          throw err;
        }
      });
    }
  );

  server.registerTool(
    "list_processes",
    {
      annotations: getToolAnnotations("list_processes"),
      description: "List processes started and tracked by WorkspaceMCP only.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "list_processes", undefined, async () =>
        okJson({ processes: ctx.services.processes.list() })
      )
  );
}

function registerReadTerminal(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "read_terminal",
    {
      annotations: getToolAnnotations("read_terminal"),
      description:
        "Return recent output from WorkspaceMCP-managed processes (preferred over scraping VS Code terminal UI).",
      inputSchema: {
        processId: z.string().optional(),
        maxLines: z.number().int().positive().optional(),
      },
    },
    async ({ processId, maxLines }) => {
      return runTool(ctx, "read_terminal", processId, async () => {
        const processes = ctx.services.processes.list();
        const target =
          processId ??
          processes
            .filter((p) => p.status === "running")
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.processId;

        if (!target) {
          return okJson({
            processId: null,
            status: "idle",
            stdout: "",
            stderr: "",
            truncated: false,
          });
        }

        const out = ctx.services.processes.readOutput(target, maxLines ?? 200);
        const summary = ctx.services.processes.getSummary(target);
        return okJson({
          ...out,
          startedAt: summary?.startedAt,
          command: summary?.command,
        });
      });
    }
  );
}

function registerDiagnostics(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_diagnostics",
    {
      annotations: getToolAnnotations("get_diagnostics"),
      description: "Return VS Code diagnostics.",
      inputSchema: {
        file: z.string().optional(),
        errorsOnly: z.boolean().optional(),
        warningsOnly: z.boolean().optional(),
      },
    },
    async ({ file, errorsOnly, warningsOnly }) => {
      return runTool(ctx, "get_diagnostics", file, async () => {
        const items: {
          file: string;
          line: number;
          column: number;
          severity: string;
          message: string;
          source?: string;
          code?: string | number;
        }[] = [];

        const roots = ctx.workspace.roots.map((r) => r.path);
        const uriFilter = file
          ? vscode.Uri.file(
              await ctx.workspace.resolveAbsolute(normalizeRelativePath(file)).then((r) => r.absolutePath)
            )
          : undefined;

        for (const [uri, diags] of vscode.languages.getDiagnostics()) {
          if (uri.scheme !== "file") {
            continue;
          }
          const fsPath = uri.fsPath;
          if (!roots.some((root) => isPathInsideRoot(fsPath, root))) {
            continue;
          }
          if (uriFilter && uri.toString() !== uriFilter.toString()) {
            continue;
          }

          const rel = relativeToWorkspace(fsPath, roots);
          for (const d of diags) {
            const severity = severityLabel(d.severity);
            if (errorsOnly && severity !== "error") {
              continue;
            }
            if (warningsOnly && severity !== "warning") {
              continue;
            }
            items.push({
              file: rel,
              line: d.range.start.line + 1,
              column: d.range.start.character + 1,
              severity,
              message: d.message,
              source: d.source,
              code: typeof d.code === "object" ? String(d.code.value) : d.code,
            });
          }
        }

        const severityOrder: Record<string, number> = { error: 0, warning: 1, info: 2, hint: 3 };
        items.sort((a, b) => (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9));
        const capped = items.slice(0, 100);
        return okJson({
          total: items.length,
          truncated: items.length > capped.length,
          diagnostics: capped,
        });
      });
    }
  );
}

const lastFailedByRoot = new Map<string, string[]>();

function registerRunTests(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "run_tests",
    {
      annotations: getToolAnnotations("run_tests"),
      description: "Run project tests.",
      inputSchema: {
        command: z.string().optional(),
        test: z.string().optional(),
        file: z.string().optional(),
        test_name: z.string().optional(),
        rerun_failed: z.boolean().optional(),
        cwd: z.string().optional(),
        timeout_ms: z.number().int().positive().optional(),
        max_chars: z.number().int().positive().optional().describe("Max output chars (default 8000)"),
      },
    },
    async ({ command, test, file, test_name, rerun_failed, cwd, timeout_ms, max_chars }) => {
      return runTool(ctx, "run_tests", cwd ?? ".", async () => {
        const absCwd = await resolveCommandCwd(ctx.workspace, cwd);
        const project = await detectProject(ctx.workspace.primary.root);
        let cmd = await resolveTestCommand(ctx.workspace.primary.root, command, test);
        const effectiveTestName =
          test_name ??
          (rerun_failed ? lastFailedByRoot.get(ctx.workspace.primary.root)?.[0] : undefined);
        cmd = buildTargetedTestCommand(cmd, project.kind, {
          file,
          testName: effectiveTestName,
        });
        await authorizeCommand(ctx.permissions, cmd, "run_tests", undefined, {
          root: ctx.workspace.primary.root,
          cwd: absCwd,
        });
        const limits = ctx.services.executionLimits;
        const cfg = vscode.workspace.getConfiguration("workspacemcp");
        const effectiveShell =
          process.platform === "win32"
            ? cfg.get<string>("execution.defaultShell", "cmd")
            : undefined;
        const outcome = await ctx.services.jobs.runWithBudget({
          key: `run_tests::${absCwd}::${cmd}`,
          command: cmd,
          cwd: absCwd,
          shell: effectiveShell,
          syncBudgetMs: getSyncBudgetMs(),
          maxLifetimeMs: timeout_ms ?? limits.defaultTestTimeoutMs,
        });
        if (outcome.kind === "running") {
          setAuditCallMeta({ command, exitCode: null });
          return okJson({
            status: outcome.status,
            job_id: outcome.job_id,
            elapsed_ms: outcome.elapsed_ms,
            output_tail: outcome.output_tail,
            next_step: outcome.next_step,
          });
        }
        const summary = parseTestSummary(outcome.stdout, outcome.stderr);
        if (summary?.failedTests?.length) {
          lastFailedByRoot.set(ctx.workspace.primary.root, summary.failedTests);
        } else if (outcome.success) {
          lastFailedByRoot.delete(ctx.workspace.primary.root);
        }
        ctx.services.context.recordCheckResult(outcome.success);
        const limitChars = clampMaxChars(max_chars, DEFAULT_COMMAND_MAX_CHARS);
        const totalOut = outcome.stdout.length + outcome.stderr.length;
        let outStdout = outcome.stdout;
        let outStderr = outcome.stderr;
        let truncated = false;
        if (totalOut > limitChars) {
          truncated = true;
          const stdoutBudget = Math.floor((limitChars * outcome.stdout.length) / Math.max(1, totalOut));
          const stderrBudget = limitChars - stdoutBudget;
          outStdout = sliceHeadTailChars(outcome.stdout, stdoutBudget).text;
          outStderr = sliceHeadTailChars(outcome.stderr, stderrBudget).text;
        }
        const usedChars = outStdout.length + outStderr.length;
        setAuditCallMeta({ command, exitCode: outcome.exitCode });

        return okJson({
          status: "done",
          command: cmd,
          cwd: absCwd,
          exitCode: outcome.exitCode,
          stdout: outStdout,
          stderr: outStderr,
          timedOut: outcome.timedOut,
          cancelled: false,
          durationMs: outcome.durationMs,
          success: outcome.success,
          summary,
          budget: buildBudgetInfo({ usedChars, limitChars, truncated }),
        });
      });
    }
  );

  server.registerTool(
    "run_checks",
    {
      annotations: getToolAnnotations("run_checks"),
      description: "Run detected checks (typecheck, lint, build, test) and return structured failures.",
      inputSchema: {
        which: z.array(z.enum(["typecheck", "lint", "build", "test"])).optional(),
        only: z.enum(["all", "failed"]).optional(),
        continue_on_failure: z.boolean().optional(),
        cwd: z.string().optional(),
        timeout_ms: z.number().int().positive().optional(),
      },
    },
    async ({ which, only, continue_on_failure, cwd, timeout_ms }) => {
      return runTool(ctx, "run_checks", cwd ?? ".", async () => {
        const absCwd = await resolveCommandCwd(ctx.workspace, cwd);
        const limits = ctx.services.executionLimits;
        const cfg = vscode.workspace.getConfiguration("workspacemcp");
        const effectiveShell =
          process.platform === "win32"
            ? cfg.get<string>("execution.defaultShell", "cmd")
            : undefined;
        const syncBudgetMs = getSyncBudgetMs();

        const res = await executeChecks({
          root: ctx.workspace.primary.root,
          cwd: absCwd,
          which,
          only,
          continueOnFailure: continue_on_failure,
          timeoutMs: timeout_ms ?? limits.defaultCommandTimeoutMs,
          beforeRun: async (selected) => {
            const decision = await ctx.permissions.authorizeCheckScripts(
              ctx.workspace.primary.root,
              absCwd,
              selected,
              "run_checks"
            );
            if (decision === "deny") {
              throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Check script execution denied by the user.");
            }
          },
          runner: async (cmd, runCwd, stageTimeout) => {
            const outcome = await ctx.services.jobs.runWithBudget({
              key: `run_checks::${runCwd}::${cmd}`,
              command: cmd,
              cwd: runCwd,
              shell: effectiveShell,
              syncBudgetMs,
              maxLifetimeMs: stageTimeout,
            });
            if (outcome.kind === "running") {
              return {
                command: cmd,
                cwd: runCwd,
                exitCode: null,
                stdout: "",
                stderr: outcome.output_tail,
                timedOut: false,
                cancelled: false,
                durationMs: outcome.elapsed_ms,
                success: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                error: null,
                backgroundJobId: outcome.job_id,
                nextStep: outcome.next_step,
              };
            }
            return {
              command: cmd,
              cwd: runCwd,
              exitCode: outcome.exitCode,
              stdout: outcome.stdout,
              stderr: outcome.stderr,
              timedOut: outcome.timedOut,
              cancelled: false,
              durationMs: outcome.durationMs,
              success: outcome.success,
              stdoutTruncated: false,
              stderrTruncated: false,
              error: null,
            };
          },
        });
        if (res.status === "passed" || res.status === "failed") {
          ctx.services.context.recordCheckResult(res.status === "passed");
        }
        return okJson(res);
      });
    }
  );
}

function registerListLocalServers(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "list_local_servers",
    {
      annotations: getToolAnnotations("list_local_servers"),
      description:
        "List listening ports detected from WorkspaceMCP-managed dev processes (no aggressive port scanning).",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "list_local_servers", undefined, async () =>
        okJson({ servers: ctx.services.processes.findListeningServers() })
      )
  );

  server.registerTool(
    "wait_for_local_server",
    {
      annotations: getToolAnnotations("wait_for_local_server"),
      description:
        "Poll a localhost URL until it responds with a non-5xx (or expected) HTTP status or times out.",
      inputSchema: {
        url: z.string().describe("Localhost URL to probe (e.g. http://127.0.0.1:3000/health)"),
        timeout_ms: z
          .number()
          .int()
          .positive()
          .max(120000)
          .optional()
          .describe("Timeout in milliseconds (default 15000, max 120000)"),
        interval_ms: z
          .number()
          .int()
          .positive()
          .max(5000)
          .optional()
          .describe("Polling interval in milliseconds (default 250)"),
        expected_status: z
          .array(z.number().int())
          .optional()
          .describe("Optional list of HTTP status codes considered ready (defaults to any status < 500)"),
      },
    },
    async ({ url, timeout_ms, interval_ms, expected_status }) => {
      return runTool(ctx, "wait_for_local_server", url, async () => {
        await authorizeLocalHttpTarget(ctx, url);
        const result = await waitForLocalServer(
          {
            url,
            timeoutMs: timeout_ms,
            intervalMs: interval_ms,
            expectedStatus: expected_status,
          },
          ctx.services.executionLimits
        );
        return okJson(result);
      });
    }
  );
}

async function authorizeLocalHttpTarget(ctx: ToolHandlersContext, urlString: string): Promise<void> {
  const url = validateLocalHttpUrl(urlString);
  const port = resolveUrlPort(url);
  const cfg = vscode.workspace.getConfiguration("workspacemcp");
  const allowedEntries = cfg.get<Array<number | string>>("http.allowedPorts", DEFAULT_ALLOWED_LOCAL_PORTS);
  const hubPort = cfg.get<number>("hub.port", 47123);
  const mcpPort = cfg.get<number>("mcp.port", 47124);
  const blockedPorts = [hubPort, mcpPort].filter((p) => Number.isInteger(p) && p > 0);
  const processPorts = ctx.services.processes.findListeningServers().map((s) => s.port);

  const decision = classifyLocalPort(port, {
    allowedEntries,
    processPorts,
    blockedPorts,
  });

  if (decision === "blocked") {
    throw new WorkspaceMCPError("COMMAND_BLOCKED", `Local port ${port} is not allowed for HTTP requests.`);
  }
  if (decision === "prompt") {
    const ok = await ctx.permissions.requestLocalPortPermission(port);
    if (ok === "deny") {
      throw new WorkspaceMCPError("USER_PERMISSION_DENIED", `Access to local port ${port} was denied.`);
    }
  }
}

function registerHttpRequest(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "http_request",
    {
      annotations: getToolAnnotations("http_request"),
      description:
        "Send an HTTP request to localhost only (dev servers). Requires user approval. Response size is bounded.",
      inputSchema: {
        method: z.string(),
        url: z.string(),
        headers: z.record(z.string()).optional(),
        body: z.string().optional(),
        timeout_ms: z.number().int().positive().optional(),
        max_chars: z.number().int().positive().optional().describe("Max body chars (default 8000, cap 64000)"),
        offset: z.number().int().min(0).optional().describe("Character offset for paging body"),
      },
    },
    async ({ method, url, headers, body, timeout_ms, max_chars, offset }) => {
      return runTool(ctx, "http_request", url, async () => {
        await authorizeLocalHttpTarget(ctx, url);
        const decision = await ctx.permissions.requestHttpPermission(url, method);
        if (decision === "deny") {
          throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "HTTP request denied by the user.");
        }
        const limits = ctx.services.executionLimits;
        const result = await httpRequestLocal(
          {
            method,
            url,
            headers,
            body: body ?? null,
            timeoutMs: timeout_ms ?? limits.httpTimeoutMs,
          },
          limits
        );
        const limitChars = clampMaxChars(max_chars, DEFAULT_HTTP_MAX_CHARS);
        const paged = slicePagedChars(result.body, offset ?? 0, limitChars);
        return okJson({
          ...result,
          body: paged.text,
          truncated: result.truncated || paged.truncated,
          budget: buildBudgetInfo({
            usedChars: paged.text.length,
            limitChars,
            truncated: paged.truncated,
            ...(paged.nextOffset !== undefined
              ? { next: { method, url, offset: paged.nextOffset, max_chars: limitChars } }
              : {}),
          }),
        });
      });
    }
  );
}

function registerGetEnvironment(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_environment",
    {
      annotations: getToolAnnotations("get_environment"),
      description:
        "Safe development environment metadata (OS, runtimes, workspace). Does not expose environment variable values or secrets.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_environment", undefined, async () =>
        okJson(await gatherEnvironmentInfo(ctx.workspace))
      )
  );
}

function registerGitReadTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "git_log",
    {
      annotations: getToolAnnotations("git_log"),
      description: "Read-only git log (oneline, bounded).",
      inputSchema: {
        maxCount: z.number().int().positive().optional(),
        root: z.string().optional().describe("Optional workspace folder name in multi-root workspaces"),
      },
    },
    async ({ maxCount, root }) =>
      runTool(ctx, "git_log", root, async () => ok(await gitForRoot(ctx, root).log(maxCount ?? 20)))
  );

  server.registerTool(
    "git_show",
    {
      annotations: getToolAnnotations("git_show"),
      description: "Read-only git show for a revision (defaults to HEAD).",
      inputSchema: {
        revision: z.string().optional(),
        root: z.string().optional().describe("Optional workspace folder name in multi-root workspaces"),
        max_chars: z.number().int().positive().optional().describe("Max output chars (default 12000, cap 64000)"),
        offset: z.number().int().min(0).optional().describe("Character offset for paging"),
      },
    },
    async ({ revision, root, max_chars, offset }) =>
      runTool(ctx, "git_show", revision, async () => {
        const text = await gitForRoot(ctx, root).show(revision ?? "HEAD");
        const limitChars = clampMaxChars(max_chars, DEFAULT_DIFF_MAX_CHARS);
        const paged = slicePagedChars(text, offset ?? 0, limitChars);
        if (!paged.truncated) {
          return ok(paged.text);
        }
        const budget = buildBudgetInfo({
          usedChars: paged.text.length,
          limitChars,
          truncated: true,
          ...(paged.nextOffset !== undefined
            ? { next: { ...(revision ? { revision } : {}), ...(root ? { root } : {}), offset: paged.nextOffset, max_chars: limitChars } }
            : {}),
        });
        return ok(`${paged.text}\n\n${JSON.stringify({ budget })}`);
      })
  );

  server.registerTool(
    "git_staged_diff",
    {
      annotations: getToolAnnotations("git_staged_diff"),
      description: "Read-only diff of staged changes.",
      inputSchema: {
        path: z.string().optional(),
        root: z.string().optional().describe("Optional workspace folder name in multi-root workspaces"),
      },
    },
    async ({ path: scope, root }) => {
      return runTool(ctx, "git_staged_diff", scope, async () => {
        let includeSensitive = false;
        if (scope && isSensitivePath(normalizeRelativePath(scope))) {
          const decision = await ctx.permissions.requestReadPermission(
            normalizeRelativePath(scope),
            "git_staged_diff"
          );
          if (decision === "deny") {
            throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Diff denied by the user.");
          }
          includeSensitive = true;
        }
        return ok(await gitForRoot(ctx, root).stagedDiff(scope, includeSensitive));
      });
    }
  );

  server.registerTool(
    "create_checkpoint",
    {
      annotations: getToolAnnotations("create_checkpoint"),
      description: "Create a non-destructive git checkpoint.",
      inputSchema: {
        label: z.string().optional(),
      },
    },
    async ({ label }) =>
      runTool(ctx, "create_checkpoint", undefined, async () => {
        const ckpt = await createCheckpoint(ctx.workspace.primary.root, label ?? "agent");
        return okJson(ckpt);
      })
  );

  server.registerTool(
    "list_checkpoints",
    {
      annotations: getToolAnnotations("list_checkpoints"),
      description: "List recent git checkpoints.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async ({ limit }) =>
      runTool(ctx, "list_checkpoints", undefined, async () => {
        const checkpoints = await listCheckpoints(ctx.workspace.primary.root, limit ?? 20);
        return okJson({ checkpoints });
      })
  );

  server.registerTool(
    "restore_checkpoint",
    {
      annotations: getToolAnnotations("restore_checkpoint"),
      description: "Restore a saved git checkpoint (requires approval).",
      inputSchema: {
        id: z.string().describe("Checkpoint ID"),
      },
    },
    async ({ id }) =>
      runTool(ctx, "restore_checkpoint", id, async () => {
        const root = ctx.workspace.primary.root;
        const preview = await previewRestoreCheckpoint(root, id);
        const total = preview.modified.length + preview.restored.length + preview.removed.length;
        const summaryParts = [
          preview.modified.length ? `${preview.modified.length} modified` : "",
          preview.restored.length ? `${preview.restored.length} restored` : "",
          preview.removed.length ? `${preview.removed.length} REMOVED` : "",
        ].filter(Boolean);
        const decision = await ctx.permissions.requestCommandPermission(
          `restore_checkpoint ${id} (${total} file(s): ${summaryParts.join(", ") || "no changes"}; removed=${preview.removed.slice(0, 5).join(", ")})`,
          "restore_checkpoint",
          "Restoring checkpoint overwrites uncommitted changes and removes files created since the checkpoint (an automatic before-restore checkpoint will be created first)"
        );
        if (decision === "deny") {
          throw new WorkspaceMCPError("USER_PERMISSION_DENIED", "Checkpoint restore denied by user.");
        }
        const res = await restoreCheckpoint(root, id);
        return okJson({ id, ...res });
      })
  );
}

function registerWorkspaceIntelligence(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_workspace_info",
    {
      annotations: getToolAnnotations("get_workspace_info"),
      description: "Workspace folders, project kind, git summary.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_workspace_info", undefined, async () => {
        const project = await detectProject(ctx.workspace.primary.root);
        const branch = await ctx.services.git.branch().catch(() => "");
        const status = await ctx.services.git.status().catch(() => "");
        return okJson({
          name: ctx.workspace.roots.map((r) => r.name).join(", "),
          workspaceRoot: ctx.workspace.primary.root,
          workspaceFolders: ctx.workspace.roots,
          projectKind: project.kind,
          packageManager: project.packageManager ?? null,
          gitBranch: branch.split("\n")[0] ?? "",
          gitStatusSummary: status.split("\n").slice(0, 5).join("\n"),
        });
      })
  );

  server.registerTool(
    "get_active_editor",
    {
      annotations: getToolAnnotations("get_active_editor"),
      description: "Active editor file, language, selection, and cursor position in VS Code.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_active_editor", undefined, async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          return okJson({ active: false });
        }
        const doc = editor.document;
        const roots = ctx.workspace.roots.map((r) => r.path);
        if (!roots.some((root) => isPathInsideRoot(doc.uri.fsPath, root))) {
          return okJson({ active: false, reason: "Editor is outside the authorized workspace." });
        }
        const rel = relativeToWorkspace(doc.uri.fsPath, roots);
        const sel = editor.selection;
        return okJson({
          active: true,
          file: rel,
          language: doc.languageId,
          cursor: {
            line: sel.active.line + 1,
            column: sel.active.character + 1,
          },
          selection:
            sel.isEmpty
              ? null
              : {
                  start: { line: sel.start.line + 1, column: sel.start.character + 1 },
                  end: { line: sel.end.line + 1, column: sel.end.character + 1 },
                },
          visibleRange: {
            start: editor.visibleRanges[0]?.start.line ?? 0,
            end: editor.visibleRanges[0]?.end.line ?? 0,
          },
        });
      })
  );
}

function severityLabel(sev: vscode.DiagnosticSeverity): string {
  switch (sev) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "info";
    default:
      return "hint";
  }
}

function isPathInsideRoot(fsPath: string, root: string): boolean {
  const rel = path.relative(root, fsPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function relativeToWorkspace(fsPath: string, roots: string[]): string {
  for (const root of roots) {
    if (isPathInsideRoot(fsPath, root)) {
      return path.relative(root, fsPath).replace(/\\/g, "/");
    }
  }
  return fsPath;
}

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}
