import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveRoute, type RoutePathInfo } from "./resolveRoute.js";
import type { RegisteredWindowEntry } from "./registry.js";

function makeWin(
  slug: string,
  name: string,
  port: number,
  exposed = true,
  lastHeartbeat = 1000,
): RegisteredWindowEntry {
  return {
    slug,
    name,
    folder: name,
    port,
    pid: process.pid,
    exposed,
    startedAt: "2026-01-01T00:00:00.000Z",
    lastHeartbeat,
  };
}

describe("resolveRoute (30+ table-driven cases)", () => {
  const winA = makeWin("app-1111", "Frontend", 41001, true, 1000);
  const winB = makeWin("app-2222", "Backend", 41002, true, 2000);
  const winHidden = makeWin("secret-3333", "Secret", 41003, false, 3000);

  const single: RoutePathInfo = { mode: "single" };
  const lockedA: RoutePathInfo = { mode: "locked", slug: "app-1111" };
  const lockedHidden: RoutePathInfo = { mode: "locked", slug: "secret-3333" };

  const rpc = (method: string, params?: unknown, id: string | number | null = 1) => ({
    jsonrpc: "2.0",
    id,
    method,
    ...(params !== undefined ? { params } : {}),
  });
  const toolCall = (name: string, args?: Record<string, unknown>) =>
    rpc("tools/call", { name, arguments: args ?? {} });

  const cases: Array<{
    label: string;
    body: unknown;
    entries: RegisteredWindowEntry[];
    path: RoutePathInfo;
    expectKind: "forward" | "error";
    expectTarget?: string;
    expectCode?: string;
  }> = [
    // 0 windows
    {
      label: "0 windows tools/call",
      body: toolCall("read_file"),
      entries: [],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_UNAVAILABLE",
    },
    {
      label: "0 windows initialize",
      body: rpc("initialize"),
      entries: [],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_UNAVAILABLE",
    },
    {
      label: "only hidden window",
      body: toolCall("read_file"),
      entries: [winHidden],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_UNAVAILABLE",
    },

    // 1 exposed window (+ optional hidden)
    {
      label: "1 window tools/call without project",
      body: toolCall("read_file"),
      entries: [winA],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "1 window + hidden without project",
      body: toolCall("read_file"),
      entries: [winA, winHidden],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "1 window matching project slug",
      body: toolCall("read_file", { project: "app-1111" }),
      entries: [winA],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "1 window matching project name",
      body: toolCall("read_file", { project: "frontend" }),
      entries: [winA],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "1 window wrong project",
      body: toolCall("read_file", { project: "other" }),
      entries: [winA],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_NOT_FOUND",
    },
    {
      label: "1 window targeting hidden project",
      body: toolCall("read_file", { project: "secret-3333" }),
      entries: [winA, winHidden],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_NOT_FOUND",
    },

    // 2+ exposed windows
    {
      label: "2 windows tools/call without project -> PROJECT_REQUIRED",
      body: toolCall("read_file"),
      entries: [winA, winB],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_REQUIRED",
    },
    {
      label: "2 windows tools/call with empty project -> PROJECT_REQUIRED",
      body: toolCall("read_file", { project: "   " }),
      entries: [winA, winB],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_REQUIRED",
    },
    {
      label: "2 windows list_projects without project",
      body: toolCall("list_projects"),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "2 windows exact slug A",
      body: toolCall("read_file", { project: "app-1111" }),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "2 windows exact slug B",
      body: toolCall("read_file", { project: "app-2222" }),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-2222",
    },
    {
      label: "2 windows exact name B",
      body: toolCall("read_file", { project: "Backend" }),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-2222",
    },
    {
      label: "2 windows unique prefix app-1",
      body: toolCall("read_file", { project: "app-1" }),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "2 windows ambiguous prefix app-",
      body: toolCall("read_file", { project: "app-" }),
      entries: [winA, winB],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_AMBIGUOUS",
    },
    {
      label: "2 windows unknown project",
      body: toolCall("read_file", { project: "nope" }),
      entries: [winA, winB],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_NOT_FOUND",
    },

    // Non-tools/call methods pick stable earliest-registered exposed window
    {
      label: "initialize picks most recent exposed",
      body: rpc("initialize"),
      entries: [winA, winB, winHidden],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "tools/list picks most recent exposed",
      body: rpc("tools/list"),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "prompts/list picks most recent exposed",
      body: rpc("prompts/list"),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "resources/list picks most recent exposed",
      body: rpc("resources/list"),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "ping picks most recent exposed",
      body: rpc("ping"),
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "notification without id",
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },

    // Locked /p/<slug>/mcp mode
    {
      label: "locked mode without project",
      body: toolCall("read_file"),
      entries: [winA, winB],
      path: lockedA,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "locked mode matching project",
      body: toolCall("read_file", { project: "app-1111" }),
      entries: [winA, winB],
      path: lockedA,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "locked mode mismatching project",
      body: toolCall("read_file", { project: "app-2222" }),
      entries: [winA, winB],
      path: lockedA,
      expectKind: "error",
      expectCode: "PROJECT_MISMATCH",
    },
    {
      label: "locked mode hidden project -> PROJECT_NOT_FOUND",
      body: toolCall("read_file"),
      entries: [winA, winHidden],
      path: lockedHidden,
      expectKind: "error",
      expectCode: "PROJECT_NOT_FOUND",
    },

    // Batch & malformed payloads
    {
      label: "batch same project",
      body: [rpc("ping"), toolCall("read_file", { project: "app-1111" })],
      entries: [winA, winB],
      path: single,
      expectKind: "forward",
      expectTarget: "app-1111",
    },
    {
      label: "batch mixed projects -> error",
      body: [
        toolCall("read_file", { project: "app-1111" }),
        toolCall("read_file", { project: "app-2222" }),
      ],
      entries: [winA, winB],
      path: single,
      expectKind: "error",
      expectCode: "PROJECT_AMBIGUOUS",
    },
    {
      label: "empty batch -> INVALID_REQUEST",
      body: [],
      entries: [winA],
      path: single,
      expectKind: "error",
      expectCode: "INVALID_REQUEST",
    },
    {
      label: "malformed body -> INVALID_REQUEST",
      body: "not-an-object",
      entries: [winA],
      path: single,
      expectKind: "error",
      expectCode: "INVALID_REQUEST",
    },
  ];

  for (const tc of cases) {
    it(tc.label, () => {
      const res = resolveRoute(tc.body, tc.entries, tc.path);
      assert.equal(res.kind, tc.expectKind);
      if (tc.expectKind === "forward" && res.kind === "forward") {
        assert.equal(res.target.slug, tc.expectTarget);
      }
      if (tc.expectKind === "error" && res.kind === "error") {
        assert.equal(res.code, tc.expectCode);
      }
    });
  }

  it("LB-P4-T02: routes 10 tools/list calls to the same stable window despite alternating heartbeats", () => {
    const slugs: string[] = [];
    for (let i = 0; i < 10; i++) {
      const a = {
        ...winA,
        startedAt: "2026-12-10T00:00:01Z",
        lastHeartbeat: i % 2 === 0 ? 5000 : 1000,
      };
      const b = {
        ...winB,
        startedAt: "2026-12-10T00:00:02Z",
        lastHeartbeat: i % 2 === 0 ? 1000 : 5000,
      };
      const res = resolveRoute(rpc("tools/list"), [a, b], single);
      assert.equal(res.kind, "forward");
      if (res.kind === "forward") {
        slugs.push(res.target.slug);
      }
    }
    assert.deepEqual(new Set(slugs), new Set(["app-1111"]));
  });
});
