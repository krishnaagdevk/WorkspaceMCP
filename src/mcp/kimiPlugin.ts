import { deflateRawSync } from "node:zlib";
import { appendTokenToMcpUrl } from "../auth/authenticationManager.js";

export interface KimiPluginOptions {
  endpointUrl: string;
  token?: string;
  /** "token" embeds ?access_token=... in the manifest URL; "oauth" uses the bare /mcp URL. */
  authMode?: "token" | "oauth";
  serverName?: string;
}

interface ZipEntry {
  name: Buffer;
  uncompressed: Buffer;
  compressed: Buffer;
  crc32: number;
  method: number;
  offset: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Packages a map of UTF-8 file contents into a standard ZIP archive buffer.
 * Used to generate `.kplugin` bundles without external zip dependencies.
 */
export function createZipBuffer(files: Record<string, string>): Buffer {
  const entries: ZipEntry[] = [];
  const localParts: Buffer[] = [];
  let offset = 0;

  for (const [rawPath, content] of Object.entries(files)) {
    const normalizedPath = rawPath.replace(/\\/g, "/");
    const name = Buffer.from(normalizedPath, "utf8");
    const uncompressed = Buffer.from(content, "utf8");
    const deflated = deflateRawSync(uncompressed);
    const useDeflate = deflated.length < uncompressed.length;
    const compressed = useDeflate ? deflated : uncompressed;
    const method = useDeflate ? 8 : 0;
    const crc32 = computeCrc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // Mod time
    localHeader.writeUInt16LE(0x5421, 12); // Mod date
    localHeader.writeUInt32LE(crc32, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    entries.push({ name, uncompressed, compressed, crc32, method, offset });
    localParts.push(localHeader, name, compressed);
    offset += localHeader.length + name.length + compressed.length;
  }

  const centralParts: Buffer[] = [];
  let centralSize = 0;

  for (const entry of entries) {
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(entry.method, 10);
    centralHeader.writeUInt16LE(0, 12); // Mod time
    centralHeader.writeUInt16LE(0x5421, 14); // Mod date
    centralHeader.writeUInt32LE(entry.crc32, 16);
    centralHeader.writeUInt32LE(entry.compressed.length, 20);
    centralHeader.writeUInt32LE(entry.uncompressed.length, 24);
    centralHeader.writeUInt16LE(entry.name.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE(0, 38); // External file attributes
    centralHeader.writeUInt32LE(entry.offset, 42);

    centralParts.push(centralHeader, entry.name);
    centralSize += centralHeader.length + entry.name.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Central dir start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const KIMI_README = `# VS Code Workspace Bridge

A custom Kimi plugin that wraps the WorkspaceMCP MCP server, exposing your local
VS Code workspace to Kimi: file read/search/edit, git, tests, shell commands,
diagnostics, and LSP navigation — with explicit user approval for sensitive
operations in VS Code.

The MCP endpoint is a remote (HTTP) server; the connection is configured in
\`kimi.plugin.json\` under \`mcpServers.workspacemcp\`.
`;

const KIMI_ZH_CN_LOCALE = {
  displayName: "VS Code 工作区桥接",
  shortDescription: "在 Kimi 中使用你的 VS Code 工作区",
  longDescription:
    "通过 WorkspaceMCP MCP 服务器将 Kimi 连接到你本地的 VS Code 工作区。读取、搜索和编辑项目文件，执行 git 命令，运行测试和 shell 命令，查看语言服务诊断，并通过 LSP 导航符号——所有敏感或破坏性操作都需要你在 VS Code 中明确批准。",
  developerName: "WorkspaceMCP User",
  tryPrompts: [
    "查看我的 VS Code 工作区的 git 状态",
    "找到 handleSubmit 函数的定义位置",
    "运行项目测试并总结结果",
  ],
  mcpOverrides: {
    workspacemcp: {
      displayName: "WorkspaceMCP",
      description: "访问你本地的 VS Code 工作区：文件、git、测试、进程和 LSP。",
    },
  },
  skillOverrides: {
    "workspacemcp-workspace": {
      displayName: "VS Code 工作区工具",
      description:
        "处理你本地的 VS Code 项目：读取和编辑文件、使用 git、运行测试和命令，并通过 LSP 导航代码。",
    },
  },
};

const KIMI_SKILL_MD = `---
name: workspacemcp-workspace
description: Use when the user wants Kimi to work on their local VS Code project — reading, searching, or editing workspace files, checking git status/diffs/log, running tests or shell commands, inspecting diagnostics, or navigating code with LSP (go to definition, find references, hover, document symbols). Triggers include "my VS Code workspace", "my project files", "edit this file in my workspace", "run the tests", "check git status", "where is X defined".
---

# VS Code Workspace Bridge (WorkspaceMCP)

This plugin connects Kimi to the user's local VS Code workspace through the
WorkspaceMCP MCP server. All paths are workspace-relative. Sensitive reads and
destructive operations require explicit user approval inside VS Code, and you
must confirm intent with the user before invoking any write, edit, create, or
delete tool.

## When to use

- The user asks to read, search, or modify files in their VS Code project.
- The user asks about git state: status, branch, diffs (working tree or staged), log, show.
- The user asks to run tests (\`run_tests\`) or arbitrary finite shell commands (\`run_command\`) in the workspace.
- The user asks to inspect build/lint problems (\`get_diagnostics\`) or VS Code workspace metadata (\`get_workspace_info\`, \`get_active_editor\`, \`get_environment\`).
- The user asks to navigate code: where a symbol is defined, its references, type/docs hover, or the symbols in a file (LSP tools).
- The user asks to manage long-running dev processes (\`start_process\`, \`read_process_output\`, \`send_process_input\`, \`stop_process\`, \`list_processes\`, \`read_terminal\`) or local dev-server ports (\`list_local_servers\`, \`http_request\` — localhost only).
- The user asks to read or update the shared WorkspaceMCP project context (\`get_project_context\`, \`update_project_context\`) so other AI agents can continue the work.

## Tools (37)

**Files:** \`read_file\` (optional line offset/limit), \`glob_files\` (pattern, sorted by recency), \`search_file\` (text/regex, case toggle, glob filter), \`write_file\` (full replace; approval required), \`edit_file\` (surgical old_string→new_string; include 3+ lines of context or replace_all), \`apply_patch\` (multi-file Begin/End Patch format), \`undo_edit\` (revert last WorkspaceMCP edit), \`create_file\`, \`delete_file\`, \`create_directory\`, \`delete_directory\` (the last four always require explicit approval).

**Git (read-only):** \`git_status\`, \`git_branch\`, \`git_diff\` (bounded; sensitive paths need read approval), \`git_staged_diff\`, \`git_log\` (oneline, bounded), \`git_show\` (a revision, default HEAD).

**Execution:** \`run_command\` (finite shell command; returns stdout/stderr/exit code), \`run_tests\` (detected package manager: npm/pnpm/yarn/bun, pytest, go test, cargo), process management (\`start_process\`, \`read_process_output\`, \`send_process_input\`, \`stop_process\`, \`list_processes\`, \`read_terminal\`), \`list_local_servers\` (listening ports of WorkspaceMCP-managed dev processes), \`http_request\` (localhost dev servers only; approval required).

**Intelligence:** \`get_diagnostics\` (VS Code language-service errors/warnings), \`get_workspace_info\` (folders, project type, git summary), \`get_active_editor\` (active file, language, selection, cursor), \`get_environment\` (OS, runtimes, workspace — no env secrets), LSP: \`lsp_document_symbols\`, \`lsp_go_to_definition\`, \`lsp_find_references\`, \`lsp_hover\` (1-based line/character positions).

**Shared context:** \`get_project_context\`, \`update_project_context\` (cross-agent project memory).

## Rules

1. Confirm with the user before every write, edit, create, delete, patch, or directory deletion — even though WorkspaceMCP re-approves in VS Code, you must first confirm intent and summarize exactly what will change.
2. Prefer \`edit_file\` or \`apply_patch\` over \`write_file\` for existing files; never use \`write_file\` to "fix" a file you have not read.
3. Never invent results. Report only what tools returned; if a tool errors, show the error and propose a fix.
4. Use \`run_tests\` after code changes before claiming anything works; use \`get_diagnostics\` to catch compile errors.
5. Keep \`search_file\`/\`glob_files\` scoped (\`path\`, \`include\`, \`maxResults\`) to stay fast; read large files partially with \`offset\`/\`limit\`.
6. \`http_request\` is localhost-only; do not attempt to reach external hosts with it.
7. Paths are workspace-relative; do not use absolute paths or \`..\` traversal.
`;

/** Builds the `kimi.plugin.json` manifest object for a WorkspaceMCP endpoint. */
export function buildKimiPluginManifest(options: KimiPluginOptions): Record<string, unknown> {
  const serverName = options.serverName?.trim() || "workspacemcp";
  const authMode = options.authMode ?? (options.token?.trim() ? "token" : "oauth");
  const mcpUrl =
    authMode === "token" && options.token?.trim()
      ? appendTokenToMcpUrl(options.endpointUrl, options.token.trim())
      : options.endpointUrl;

  return {
    name: "vscode-workspacemcp",
    version: "0.1.0",
    description:
      "Connect Kimi to your local VS Code workspace via the WorkspaceMCP MCP server: read, search, and edit files, run git and tests, and use LSP intelligence with your approval.",
    keywords: [
      "vscode",
      "workspace",
      "workspacemcp",
      "mcp",
      "coding",
      "git",
      "lsp",
      "developer",
    ],
    author: "WorkspaceMCP User",
    homepage: "https://workspacemcp.widgetkraft.com/",
    license: "MIT",
    skills: "./skills/",
    skillInstructions:
      "This plugin connects to the user's local VS Code workspace through the WorkspaceMCP MCP server (a remote MCP endpoint). Use it whenever the user asks to work on files in their VS Code project, search or read workspace code, check git status/diffs/log, run tests or shell commands in the workspace, inspect diagnostics, or navigate code with LSP (definitions, references, hover, symbols). Always confirm with the user before any write, edit, create, delete, or destructive operation — WorkspaceMCP itself requires explicit user approval in VS Code for sensitive operations, and you must additionally confirm intent before invoking them. Prefer edit_file/apply_patch over write_file for existing files. Never invent tool results; report only what the tools return. Paths are workspace-relative.",
    interface: {
      defaultLocale: "en-US",
      locales: "./locales/",
      displayName: "VS Code Workspace Bridge",
      shortDescription: "Your VS Code workspace in Kimi",
      longDescription:
        "Connects Kimi to your local VS Code workspace through the WorkspaceMCP MCP server. Read, search, and edit project files, run git commands, execute tests and shell commands, inspect language-server diagnostics, and navigate symbols with LSP — with your explicit approval for every sensitive or destructive action in VS Code.",
      developerName: "WorkspaceMCP User",
      websiteURL: "https://workspacemcp.widgetkraft.com/",
      iconUrl: "https://code.visualstudio.com/favicon.ico",
      category: "DEVELOPER",
      brandColor: {
        light: "#1783FF",
        dark: "#1783FF",
      },
      tryPrompts: [
        "Show me the git status of my VS Code workspace",
        "Find where the function handleSubmit is defined",
        "Run the project tests and summarize the results",
      ],
      mcpOverrides: {
        [serverName]: {
          displayName: "WorkspaceMCP",
          description:
            "Access to your local VS Code workspace: files, git, tests, processes, and LSP.",
        },
      },
      skillOverrides: {
        "workspacemcp-workspace": {
          displayName: "VS Code workspace tools",
          description:
            "Work on your local VS Code project: read and edit files, use git, run tests and commands, and navigate code with LSP.",
        },
      },
    },
    mcpServers: {
      [serverName]: {
        url: mcpUrl,
      },
    },
  };
}

/** Returns the complete map of files contained inside `vscode-workspacemcp.kplugin`. */
export function buildKimiPluginFiles(options: KimiPluginOptions): Record<string, string> {
  return {
    "README.md": KIMI_README,
    "kimi.plugin.json": JSON.stringify(buildKimiPluginManifest(options), null, 2),
    "locales/zh-CN.json": JSON.stringify(KIMI_ZH_CN_LOCALE, null, 2),
    "skills/workspacemcp-workspace/SKILL.md": KIMI_SKILL_MD,
  };
}

/** Generates a ready-to-upload `vscode-workspacemcp.kplugin` ZIP archive buffer. */
export function buildKimiPluginArchive(options: KimiPluginOptions): Buffer {
  return createZipBuffer(buildKimiPluginFiles(options));
}
