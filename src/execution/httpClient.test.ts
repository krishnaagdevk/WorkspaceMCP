import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { EXECUTION_LIMIT_DEFAULTS } from "../config/executionLimitsDefaults.js";
import { validateLocalHttpUrl, waitForLocalServer } from "./httpClient.js";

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
        EXECUTION_LIMIT_DEFAULTS
      );
      assert.equal(res.ready, true);
      assert.equal(res.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
