import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildProviderOrder } from "./providerOrder.js";

describe("buildProviderOrder", () => {
  it("leads with the configured provider and falls back to the other", () => {
    assert.deepEqual(buildProviderOrder("ngrok", true), ["ngrok", "cloudflare"]);
    assert.deepEqual(buildProviderOrder("cloudflare", true), ["cloudflare", "ngrok"]);
  });

  it("skips ngrok when there is no authtoken so Cloudflare is used instead", () => {
    assert.deepEqual(buildProviderOrder("ngrok", false), ["cloudflare"]);
    assert.deepEqual(buildProviderOrder("cloudflare", false), ["cloudflare"]);
  });
});
