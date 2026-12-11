// Pure formatters for "send to chat" (no vscode import so they can be unit tested).

export interface ShareDiagnostic {
  file: string; // workspace-relative path
  line: number; // 1-based
  column: number; // 1-based
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
  code?: string;
  /** Source line text, if available */
  snippet?: string;
}

const ANSI_RE =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][A-Za-z0-9]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/** Clean raw terminal text: strip ANSI, normalise newlines, drop trailing blanks, collapse blank runs, keep last N lines. */
export function cleanTerminalOutput(
  raw: string,
  maxLines = 200,
): { text: string; truncated: number } {
  const lines = stripAnsi(raw)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  const out: string[] = [];
  for (const l of lines) {
    if (l === "" && out[out.length - 1] === "") {
      continue;
    }
    out.push(l);
  }
  while (out.length && out[0] === "") out.shift();
  while (out.length && out[out.length - 1] === "") out.pop();
  const truncated = Math.max(0, out.length - maxLines);
  return { text: out.slice(truncated).join("\n"), truncated };
}

function fence(body: string, lang = ""): string {
  let ticks = "```";
  while (body.includes(ticks)) ticks += "`";
  return `${ticks}${lang}\n${body}\n${ticks}`;
}

export function formatTerminalForChat(
  raw: string,
  opts: { terminalName?: string; cwd?: string; maxLines?: number; note?: string } = {},
): string {
  const { text, truncated } = cleanTerminalOutput(raw, opts.maxLines ?? 200);
  const header = ["Here is the output from my terminal"];
  if (opts.terminalName) header[0] += ` (${opts.terminalName})`;
  header[0] += ".";
  if (opts.cwd) header.push(`Working directory: \`${opts.cwd}\``);
  if (truncated > 0)
    header.push(
      `_(Showing the last ${opts.maxLines ?? 200} lines; ${truncated} earlier lines omitted.)_`,
    );
  if (opts.note) header.push(opts.note);
  const body = text || "(terminal output was empty)";
  return `${header.join("\n")}\n\n${fence(body, "text")}\n\nPlease explain what went wrong and give me the exact fix.\n`;
}

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2, hint: 3 } as const;
const SEVERITY_ICON = { error: "❌", warning: "⚠️", info: "ℹ️", hint: "💡" } as const;

export function formatProblemsForChat(
  diags: ShareDiagnostic[],
  opts: { maxProblems?: number; includeSnippets?: boolean } = {},
): string {
  const max = opts.maxProblems ?? 100;
  const sorted = [...diags].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
  const shown = sorted.slice(0, max);
  const errors = diags.filter((d) => d.severity === "error").length;
  const warnings = diags.filter((d) => d.severity === "warning").length;

  const byFile = new Map<string, ShareDiagnostic[]>();
  for (const d of shown) {
    const list = byFile.get(d.file) ?? [];
    list.push(d);
    byFile.set(d.file, list);
  }

  const parts: string[] = [
    `My VS Code Problems panel shows **${errors} error(s)** and **${warnings} warning(s)** across ${new Set(diags.map((d) => d.file)).size} file(s).`,
  ];
  if (sorted.length > shown.length) {
    parts.push(`_(Showing the ${shown.length} most severe of ${sorted.length}.)_`);
  }
  for (const [file, list] of byFile) {
    parts.push(`\n### \`${file}\``);
    for (const d of list) {
      const tag = [d.source, d.code].filter(Boolean).join(" ");
      parts.push(
        `- ${SEVERITY_ICON[d.severity]} **Line ${d.line}:${d.column}** — ${d.message.replace(/\s*\n\s*/g, " ")}${tag ? ` _(${tag})_` : ""}`,
      );
      if (opts.includeSnippets !== false && d.snippet?.trim()) {
        parts.push(`  ${fence(d.snippet.trim().slice(0, 200)).replace(/\n/g, "\n  ")}`);
      }
    }
  }
  parts.push(
    "\nPlease fix these. Tell me which file and lines to change, or give me the corrected code.\n",
  );
  return parts.join("\n");
}
