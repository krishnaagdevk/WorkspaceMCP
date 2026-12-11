import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { probeMcpEndpoint } from "./selfTest.js";

test("LB-P3-T02: probeMcpEndpoint fails when tools/call returns isError=true or 0 tools", async (t) => {
  let mode: "isError" | "emptyTools" | "ok" = "isError";
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id: number;
        method: string;
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.method === "initialize") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26" },
          }),
        );
      } else if (body.method === "tools/list") {
        const tools = mode === "emptyTools" ? [] : [{ name: "start_session" }];
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools } }));
      } else if (body.method === "tools/call") {
        if (mode === "isError") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { isError: true, content: [{ type: "text", text: "boom" }] },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { isError: false, content: [{ type: "text", text: "{}" }] },
            }),
          );
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  const r1 = await probeMcpEndpoint(url, { "Content-Type": "application/json" });
  assert.equal(r1.ok, false);
  assert.equal(r1.layer, "tool");

  mode = "emptyTools";
  const r2 = await probeMcpEndpoint(url, { "Content-Type": "application/json" });
  assert.equal(r2.ok, false);

  mode = "ok";
  const r3 = await probeMcpEndpoint(url, { "Content-Type": "application/json" });
  assert.equal(r3.ok, true);
  assert.equal(r3.toolCount, 1);
});
