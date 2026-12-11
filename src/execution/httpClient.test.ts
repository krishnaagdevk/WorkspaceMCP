import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { EXECUTION_LIMIT_DEFAULTS } from "../config/executionLimitsDefaults.js";
import { httpRequestLocal, validateLocalHttpUrl, waitForLocalServer } from "./httpClient.js";

describe("validateLocalHttpUrl", () => {
  it("allows localhost", () => {
    const url = validateLocalHttpUrl("http://localhost:3000/api");
    assert.equal(url.hostname, "localhost");
  });

  it("rejects public hosts", () => {
    assert.throws(() => validateLocalHttpUrl("https://example.com"), /localhost/);
  });

  it("blocks metadata host", () => {
    assert.throws(() => validateLocalHttpUrl("http://169.254.169.254/"), /not allowed/);
  });
});

describe("waitForLocalServer", () => {
  it("resolves ready when a localhost server starts listening", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const res = await waitForLocalServer(
        { url: `http://127.0.0.1:${port}/health`, timeoutMs: 3000, intervalMs: 50 },
        EXECUTION_LIMIT_DEFAULTS,
      );
      assert.equal(res.ready, true);
      assert.equal(res.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("httpRequestLocal", () => {
  it("returns instead of hanging on an endless streaming response", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const t = setInterval(() => res.write("data: tick\n\n"), 20);
      res.on("close", () => clearInterval(t));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const started = Date.now();
      const res = await httpRequestLocal(
        { method: "GET", url: `http://127.0.0.1:${port}/`, timeoutMs: 400 },
        EXECUTION_LIMIT_DEFAULTS,
      );
      assert.ok(Date.now() - started < 3000);
      assert.equal(res.error, "Request timed out.");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
