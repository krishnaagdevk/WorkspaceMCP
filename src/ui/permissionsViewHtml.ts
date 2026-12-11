import { MCP_TOOL_DEFINITIONS, type ToolPermissionLevel } from "../security/toolPermissions.js";
import { isNeverAutoTool } from "../security/autonomyPolicy.js";

export function renderPermissionsScreenBody(
  levels: Record<string, ToolPermissionLevel>,
  turboMode = false,
): string {
  const byCategory = groupByCategory(MCP_TOOL_DEFINITIONS);
  const rows = byCategory
    .map(
      ([category, tools]) => `
        <section class="perm-category">
          <h2 class="perm-category-title">${escapeHtml(category)}</h2>
          ${tools.map((tool) => renderToolRow(tool, levels[tool.name] ?? "needs_approval")).join("")}
        </section>`,
    )
    .join("");

  return `
    <div class="perm-screen">
      <div class="perm-header-row">
        <button type="button" class="secondary perm-back" data-action="goToStep" data-step="running">← Back</button>
      </div>
      <h1 class="perm-title">Configure Permissions</h1>
      <p class="perm-subtitle">Select what AI can access</p>
      <p class="perm-lead">Applies to MCP clients (ChatGPT, Claude, Gemini, etc.) using WorkspaceMCP. <strong>Always Allow</strong> skips WorkspaceMCP approval dialogs for non-destructive tools. Destructive and sensitive operations always ask.</p>
      <div class="perm-toolbar">
        <button type="button" class="${turboMode ? "primary" : "secondary"}" data-action="toggleTurboMode">
          Turbo Mode: ${turboMode ? "ON " : "OFF"}
        </button>
        <button type="button" class="secondary" data-action="resetAllPermissions">Reset all to Needs Approval</button>
      </div>
      <div class="perm-list">${rows}</div>
    </div>`;
}

function renderToolRow(
  tool: (typeof MCP_TOOL_DEFINITIONS)[number],
  level: ToolPermissionLevel,
): string {
  const neverAuto = isNeverAutoTool(tool.name);
  const isReadOnly = Boolean(tool.annotations?.readOnlyHint);
  const middleLabel = isReadOnly ? "Default" : "Needs Approval";
  const levels: ToolPermissionLevel[] = neverAuto
    ? ["needs_approval", "blocked"]
    : ["always_allow", "needs_approval", "blocked"];
  const labels: Record<ToolPermissionLevel, string> = {
    always_allow: "Always Allow",
    needs_approval: middleLabel,
    blocked: "Blocked",
  };
  const effectiveLevel = neverAuto && level === "always_allow" ? "needs_approval" : level;

  return `
    <article class="perm-tool">
      <div class="perm-tool-head">
        <span class="perm-tool-name">${escapeHtml(tool.title)}</span>
        <span class="perm-tool-id">${escapeHtml(tool.name)}</span>
        <p class="perm-tool-desc">${escapeHtml(tool.description)}</p>
      </div>
      <fieldset class="perm-levels">
        <legend class="sr-only">${escapeHtml(tool.title)} permission level</legend>
        ${neverAuto ? `<span class="perm-always-asks">Always asks</span>` : ""}
        ${levels
          .map(
            (l) => `
              <label class="perm-level-radio">
                <input type="radio"
                  name="perm-${escapeHtml(tool.name)}"
                  value="${l}"
                  ${l === effectiveLevel ? "checked" : ""}
                  data-action="setPermissionLevel"
                  data-tool="${escapeHtml(tool.name)}"
                  data-level="${l}" />
                <span>${labels[l]}</span>
              </label>`,
          )
          .join("")}
      </fieldset>
    </article>`;
}

function groupByCategory(
  tools: typeof MCP_TOOL_DEFINITIONS,
): [string, typeof MCP_TOOL_DEFINITIONS][] {
  const preferredOrder = ["Workspace", "Files", "Git", "Execution", "LSP", "Context", "History"];
  const map = new Map<string, typeof MCP_TOOL_DEFINITIONS>();
  for (const t of tools) {
    const list = map.get(t.category) ?? [];
    list.push(t);
    map.set(t.category, list);
  }
  const result: [string, typeof MCP_TOOL_DEFINITIONS][] = [];
  for (const cat of preferredOrder) {
    const items = map.get(cat);
    if (items) {
      result.push([cat, items]);
      map.delete(cat);
    }
  }
  for (const [cat, items] of map.entries()) {
    result.push([cat, items]);
  }
  return result;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
