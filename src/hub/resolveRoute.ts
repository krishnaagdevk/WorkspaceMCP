import { resolveProjectRef } from "./projectIdentity.js";
import type { RegisteredWindowEntry } from "./registry.js";

export type RoutePathInfo =
  | { mode: "single" }
  | { mode: "locked"; slug: string };

export type ProjectRouteErrorCode =
  | "PROJECT_REQUIRED"
  | "PROJECT_NOT_FOUND"
  | "PROJECT_AMBIGUOUS"
  | "PROJECT_MISMATCH"
  | "PROJECT_UNAVAILABLE"
  | "INVALID_REQUEST";

export interface PublicProjectSummary {
  slug: string;
  name: string;
  folder: string;
  branch?: string;
  dirty?: boolean;
  exposed: boolean;
}

export type RouteDecision =
  | { kind: "forward"; target: RegisteredWindowEntry }
  | {
      kind: "error";
      code: ProjectRouteErrorCode;
      jsonRpcCode: number;
      message: string;
      projects: PublicProjectSummary[];
      id: string | number | null;
    };

export function toPublicProjectSummary(entry: RegisteredWindowEntry): PublicProjectSummary {
  return {
    slug: entry.slug,
    name: entry.name,
    folder: entry.folder,
    branch: entry.branch,
    dirty: entry.dirty,
    exposed: entry.exposed,
  };
}

function formatOpenProjectsList(exposed: readonly RegisteredWindowEntry[]): string {
  if (exposed.length === 0) {
    return "(none)";
  }
  return exposed.map((e) => `${e.slug} (${e.name})`).join(", ");
}

function resolveSingleRpcObject(
  rpc: unknown,
  registryEntries: readonly RegisteredWindowEntry[],
  exposedEntries: readonly RegisteredWindowEntry[],
  pathInfo: RoutePathInfo
): RouteDecision {
  if (!rpc || typeof rpc !== "object" || Array.isArray(rpc)) {
    return {
      kind: "error",
      code: "INVALID_REQUEST",
      jsonRpcCode: -32600,
      message: "Invalid JSON-RPC request object.",
      projects: exposedEntries.map(toPublicProjectSummary),
      id: null,
    };
  }
  const obj = rpc as Record<string, unknown>;
  const id =
    typeof obj.id === "string" || typeof obj.id === "number" ? obj.id : null;
  const method = obj.method;
  if (obj.jsonrpc !== "2.0" || typeof method !== "string" || !method.trim()) {
    return {
      kind: "error",
      code: "INVALID_REQUEST",
      jsonRpcCode: -32600,
      message: "Invalid JSON-RPC 2.0 payload: missing 'jsonrpc: \"2.0\"' or 'method'.",
      projects: exposedEntries.map(toPublicProjectSummary),
      id,
    };
  }

  const params =
    obj.params && typeof obj.params === "object" && !Array.isArray(obj.params)
      ? (obj.params as Record<string, unknown>)
      : undefined;
  const args =
    params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : undefined;
  const projectArg = typeof args?.project === "string" ? args.project.trim() : undefined;
  const toolName = typeof params?.name === "string" ? params.name : undefined;

  if (pathInfo.mode === "locked") {
    const locked = registryEntries.find((e) => e.slug === pathInfo.slug);
    if (!locked || !locked.exposed) {
      return {
        kind: "error",
        code: "PROJECT_NOT_FOUND",
        jsonRpcCode: -32001,
        message: `Project "${pathInfo.slug}" is not open or not exposed. Open projects: ${formatOpenProjectsList(exposedEntries)}.`,
        projects: exposedEntries.map(toPublicProjectSummary),
        id,
      };
    }
    if (method === "tools/call" && projectArg) {
      const check = resolveProjectRef(projectArg, [locked]);
      if (check.kind !== "ok") {
        return {
          kind: "error",
          code: "PROJECT_MISMATCH",
          jsonRpcCode: -32602,
          message: `This endpoint is locked to project "${locked.slug}" (${locked.name}). Call again with project="${locked.slug}" or omit project.`,
          projects: [toPublicProjectSummary(locked)],
          id,
        };
      }
    }
    return { kind: "forward", target: locked };
  }

  // Single-connector mode (/mcp)
  if (exposedEntries.length === 0) {
    return {
      kind: "error",
      code: "PROJECT_UNAVAILABLE",
      jsonRpcCode: -32002,
      message: "No VS Code / Antigravity projects are currently open and exposed.",
      projects: [],
      id,
    };
  }

  // Stable primary window for initialize / tools/list / list_projects:
  // earliest registered (startedAt ascending, tie-break slug) so tool lists never flip-flop on heartbeats.
  const stableTarget = [...exposedEntries].sort((a, b) => {
    const sa = a.startedAt ? Date.parse(a.startedAt) : Number.MAX_SAFE_INTEGER;
    const sb = b.startedAt ? Date.parse(b.startedAt) : Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return a.slug.localeCompare(b.slug);
  })[0]!;

  if (method !== "tools/call") {
    return { kind: "forward", target: stableTarget };
  }

  if (toolName === "list_projects" && !projectArg) {
    return { kind: "forward", target: stableTarget };
  }

  if (projectArg) {
    const resolved = resolveProjectRef(projectArg, exposedEntries);
    if (resolved.kind === "ok") {
      return { kind: "forward", target: resolved.project };
    }
    if (resolved.kind === "ambiguous") {
      const candList = resolved.candidates.map((c) => `${c.slug} (${c.name})`).join(", ");
      const firstSlug = resolved.candidates[0]?.slug ?? "";
      return {
        kind: "error",
        code: "PROJECT_AMBIGUOUS",
        jsonRpcCode: -32602,
        message: `Project "${projectArg}" matches multiple open projects: ${candList}. Call again with project="${firstSlug}" (an exact slug).`,
        projects: resolved.candidates.map(toPublicProjectSummary),
        id,
      };
    }
    const firstSlug = exposedEntries[0]?.slug;
    const retryHint = firstSlug
      ? ` Call again with project="${firstSlug}" or call list_projects. Open projects: ${formatOpenProjectsList(exposedEntries)}.`
      : "";
    return {
      kind: "error",
      code: "PROJECT_NOT_FOUND",
      jsonRpcCode: -32001,
      message: `Project "${projectArg}" was not found among open exposed projects.${retryHint}`,
      projects: exposedEntries.map(toPublicProjectSummary),
      id,
    };
  }

  // No project argument supplied
  if (exposedEntries.length === 1) {
    return { kind: "forward", target: exposedEntries[0]! };
  }

  const exampleSlug = stableTarget.slug;
  return {
    kind: "error",
    code: "PROJECT_REQUIRED",
    jsonRpcCode: -32602,
    message: `Multiple projects are open. Call again with project="${exampleSlug}". Open projects: ${formatOpenProjectsList(exposedEntries)}.`,
    projects: exposedEntries.map(toPublicProjectSummary),
    id,
  };
}

export function resolveRoute(
  jsonRpcBody: unknown,
  registryEntries: readonly RegisteredWindowEntry[],
  pathInfo: RoutePathInfo
): RouteDecision {
  const exposedEntries = registryEntries.filter((e) => e.exposed);

  if (Array.isArray(jsonRpcBody)) {
    if (jsonRpcBody.length === 0) {
      return {
        kind: "error",
        code: "INVALID_REQUEST",
        jsonRpcCode: -32600,
        message: "Empty JSON-RPC batch is invalid.",
        projects: exposedEntries.map(toPublicProjectSummary),
        id: null,
      };
    }
    let chosenToolTarget: RegisteredWindowEntry | undefined;
    let fallbackTarget: RegisteredWindowEntry | undefined;
    for (const item of jsonRpcBody) {
      const dec = resolveSingleRpcObject(item, registryEntries, exposedEntries, pathInfo);
      if (dec.kind === "error") {
        return dec;
      }
      const itemObj = item as { method?: string; params?: { name?: string } };
      const isProjectBound =
        itemObj.method === "tools/call" && itemObj.params?.name !== "list_projects";
      if (isProjectBound) {
        if (chosenToolTarget && chosenToolTarget.slug !== dec.target.slug) {
          return {
            kind: "error",
            code: "PROJECT_AMBIGUOUS",
            jsonRpcCode: -32602,
            message: `JSON-RPC batch mixes multiple projects ("${chosenToolTarget.slug}" and "${dec.target.slug}"). Send separate requests per project.`,
            projects: exposedEntries.map(toPublicProjectSummary),
            id: null,
          };
        }
        chosenToolTarget = dec.target;
      } else if (!fallbackTarget) {
        fallbackTarget = dec.target;
      }
    }
    return { kind: "forward", target: (chosenToolTarget ?? fallbackTarget)! };
  }

  return resolveSingleRpcObject(jsonRpcBody, registryEntries, exposedEntries, pathInfo);
}
