import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as vscode from "vscode";
import type { AuditEngine, AuditRecord } from "../audit/auditEngine.js";

export interface AuditFilter {
  session?: string;
  client?: string;
  tool?: string;
  result?: string;
  risk?: string;
  search?: string;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\\/g, "&#92;");
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso.slice(0, 16);
  }
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) {
    return "";
  }
  if (ms < 1000) {
    return ` in ${Math.round(ms)} ms`;
  }
  return ` in ${Math.round(ms / 1000)} s`;
}

function formatDecisionPhrase(record: AuditRecord): string {
  switch (record.decision) {
    case "user-allow":
      return "you allowed it";
    case "user-deny":
      return "you denied it";
    case "session-grant":
      return "session grant";
    case "auto":
      return "auto-approved";
    case "timeout":
      return "timed out";
    case "policy":
      return "blocked by policy";
    default:
      return record.result === "DENIED" ? "denied" : "allowed";
  }
}

export function formatAuditSentence(record: AuditRecord): string {
  const time = formatTime(record.timestamp);
  const who = record.client || record.tokenName || "MCP client";
  let action = record.operation;
  if (record.command) {
    action = `ran ${record.command}`;
  } else if (record.path) {
    action = `${record.operation} ${record.path}`;
  }
  const decision = formatDecisionPhrase(record);
  const outcome =
    record.result === "ALLOWED" || record.result === "APPROVED"
      ? `passed${formatDuration(record.durationMs)}`
      : record.result === "DENIED"
        ? "denied"
        : `failed${formatDuration(record.durationMs)}`;
  return `${time} · ${who} ${action} · ${decision} · ${outcome}`;
}

export function filterAuditRecords(records: AuditRecord[], filter: AuditFilter): AuditRecord[] {
  const q = filter.search?.trim().toLowerCase();
  return records.filter((r) => {
    if (filter.session && r.sessionId !== filter.session) return false;
    if (filter.client && (r.client ?? "") !== filter.client) return false;
    if (filter.tool && r.operation !== filter.tool) return false;
    if (filter.result && r.result !== filter.result) return false;
    if (filter.risk && (r.risk ?? "normal") !== filter.risk) return false;
    if (q) {
      const hay =
        `${r.operation} ${r.path ?? ""} ${r.command ?? ""} ${r.client ?? ""} ${r.detail ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function renderAuditViewHtml(
  allRecords: AuditRecord[],
  nonce: string,
  filter: AuditFilter = {},
  page = 0,
): string {
  const newestFirst = [...allRecords].reverse();
  const filtered = filterAuditRecords(newestFirst, filter);
  const pageSize = 100;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const pageRecords = filtered.slice(safePage * pageSize, (safePage + 1) * pageSize);

  const uniqueClients = [...new Set(allRecords.map((r) => r.client).filter(Boolean) as string[])];
  const uniqueTools = [...new Set(allRecords.map((r) => r.operation))];
  const uniqueSessions = [
    ...new Set(allRecords.map((r) => r.sessionId).filter(Boolean) as string[]),
  ];

  const rowsHtml =
    pageRecords.length > 0
      ? pageRecords
          .map((r) => {
            const sentence = escapeHtml(formatAuditSentence(r));
            const details = escapeHtml(JSON.stringify(r, null, 2));
            return `<tr>
              <td>
                <details>
                  <summary>${sentence}</summary>
                  <pre>${details}</pre>
                </details>
              </td>
              <td>${escapeHtml(r.result)}</td>
              <td>${escapeHtml(r.risk ?? "normal")}</td>
            </tr>`;
          })
          .join("\n")
      : `<tr><td colspan="3">${
          allRecords.length === 0
            ? "Nothing recorded yet. Activity appears here when an AI chat uses WorkspaceMCP."
            : 'No activity matches these filters. <button type="button" id="clearFiltersBtn">Clear filters</button>'
        }</td></tr>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <style nonce="${nonce}">
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; align-items: center; }
    input, select, button { padding: 4px 8px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, #555); }
    button { cursor: pointer; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--vscode-focusBorder); }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--vscode-panel-border, #333); vertical-align: top; }
    pre { white-space: pre-wrap; word-break: break-word; font-size: 12px; margin: 6px 0 0; }
    .pager { margin-top: 12px; display: flex; gap: 8px; align-items: center; }
  </style>
</head>
<body>
  <h2>WorkspaceMCP Activity &amp; Audit Log</h2>
  <div class="toolbar">
    <input id="searchInput" type="search" placeholder="Search path, command, client…" value="${escapeHtml(filter.search ?? "")}" aria-label="Search audit log" />
    <select id="clientFilter" aria-label="Filter by client">
      <option value="">All clients</option>
      ${uniqueClients.map((c) => `<option value="${escapeHtml(c)}" ${filter.client === c ? "selected" : ""}>${escapeHtml(c)}</option>`).join("")}
    </select>
    <select id="toolFilter" aria-label="Filter by tool">
      <option value="">All tools</option>
      ${uniqueTools.map((t) => `<option value="${escapeHtml(t)}" ${filter.tool === t ? "selected" : ""}>${escapeHtml(t)}</option>`).join("")}
    </select>
    <select id="sessionFilter" aria-label="Filter by session">
      <option value="">All sessions</option>
      ${uniqueSessions.map((s) => `<option value="${escapeHtml(s)}" ${filter.session === s ? "selected" : ""}>${escapeHtml(s)}</option>`).join("")}
    </select>
    <select id="resultFilter" aria-label="Filter by result">
      <option value="">All results</option>
      ${["ALLOWED", "APPROVED", "DENIED", "ERROR"].map((res) => `<option value="${res}" ${filter.result === res ? "selected" : ""}>${res}</option>`).join("")}
    </select>
    <select id="riskFilter" aria-label="Filter by risk">
      <option value="">All risks</option>
      <option value="normal" ${filter.risk === "normal" ? "selected" : ""}>normal</option>
      <option value="high" ${filter.risk === "high" ? "selected" : ""}>high</option>
    </select>
    <button type="button" id="applyBtn">Apply</button>
    <button type="button" id="exportBtn">Export</button>
  </div>
  <table>
    <thead><tr><th>Activity</th><th>Result</th><th>Risk</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div class="pager">
    <button type="button" id="prevBtn" ${safePage <= 0 ? "disabled" : ""}>Previous</button>
    <span>Page ${safePage + 1} of ${totalPages} (${filtered.length} records)</span>
    <button type="button" id="nextBtn" ${safePage + 1 >= totalPages ? "disabled" : ""}>Next</button>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    function currentFilter() {
      return {
        search: document.getElementById('searchInput').value,
        client: document.getElementById('clientFilter').value,
        tool: document.getElementById('toolFilter').value,
        session: document.getElementById('sessionFilter').value,
        result: document.getElementById('resultFilter').value,
        risk: document.getElementById('riskFilter').value,
      };
    }
    document.getElementById('applyBtn')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'filter', filter: currentFilter(), page: 0 });
    });
    document.getElementById('clearFiltersBtn')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'filter', filter: {}, page: 0 });
    });
    document.getElementById('exportBtn')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'export', filter: currentFilter() });
    });
    document.getElementById('prevBtn')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'filter', filter: currentFilter(), page: ${Math.max(0, safePage - 1)} });
    });
    document.getElementById('nextBtn')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'filter', filter: currentFilter(), page: ${Math.min(totalPages - 1, safePage + 1)} });
    });
  </script>
</body>
</html>`;
}

export async function openAuditLogPanel(audit: AuditEngine): Promise<void> {
  const panel = vscode.window.createWebviewPanel(
    "workspacemcp.auditLog",
    "WorkspaceMCP Audit Log",
    vscode.ViewColumn.One,
    { enableScripts: true },
  );
  const nonce = randomBytes(16).toString("hex");
  let records = await audit.readRecent(5000);
  let activeFilter: AuditFilter = {};
  let page = 0;

  const update = () => {
    panel.webview.html = renderAuditViewHtml(records, nonce, activeFilter, page);
  };
  update();

  panel.webview.onDidReceiveMessage(
    async (msg: { type: string; filter?: AuditFilter; page?: number }) => {
      if (msg.type === "filter") {
        records = await audit.readRecent(5000);
        activeFilter = msg.filter ?? {};
        page = msg.page ?? 0;
        update();
      } else if (msg.type === "export") {
        const filtered = filterAuditRecords([...records].reverse(), msg.filter ?? {});
        const uri = await vscode.window.showSaveDialog({
          filters: { JSON: ["json"] },
          defaultUri: vscode.Uri.file("workspacemcp-audit.json"),
        });
        if (uri) {
          await fs.writeFile(uri.fsPath, JSON.stringify(filtered, null, 2), "utf8");
          vscode.window.showInformationMessage(`Exported ${filtered.length} audit records.`);
        }
      }
    },
  );
}
