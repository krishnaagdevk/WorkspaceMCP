import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { NamedAuthTokenSummary } from "./authenticationManager.js";
import {
  describeToken,
  expiryIso,
  formatAgo,
  sortTokens,
  staleTokens,
  tokenStatus,
} from "./tokenView.js";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const iso = (daysAgo: number): string => new Date(NOW - daysAgo * 86_400_000).toISOString();

function tok(over: Partial<NamedAuthTokenSummary>): NamedAuthTokenSummary {
  return {
    id: "id",
    name: "Claude",
    kind: "header",
    scope: "full",
    createdAt: iso(10),
    preview: "local_ab…wxyz",
    ...over,
  };
}

describe("tokenView", () => {
  it("formats relative times", () => {
    assert.equal(formatAgo(undefined, NOW), "never");
    assert.equal(formatAgo(iso(0), NOW), "just now");
    assert.equal(formatAgo(new Date(NOW - 5 * 3_600_000).toISOString(), NOW), "5h ago");
    assert.equal(formatAgo(iso(3), NOW), "3d ago");
  });

  it("classifies status", () => {
    assert.equal(tokenStatus(tok({ expiresAt: iso(1) }), NOW), "expired");
    assert.equal(tokenStatus(tok({}), NOW), "never-used");
    assert.equal(tokenStatus(tok({ lastUsedAt: iso(1) }), NOW), "active");
  });

  it("describes kind, scope and OAuth grants", () => {
    const url = describeToken(tok({ kind: "url", scope: "read", profile: "lite" }), NOW);
    assert.match(url.description, /URL token · read-only · lite tools/);
    const oauth = describeToken(tok({ isOAuthGrant: true, redirectHost: "claude.ai" }), NOW);
    assert.match(oauth.description, /OAuth sign-in \(claude\.ai\)/);
    assert.ok(oauth.isOAuthGrant);
  });

  it("sorts expired, then never-used, then recently used", () => {
    const sorted = sortTokens(
      [
        tok({ id: "a", lastUsedAt: iso(5) }),
        tok({ id: "b", lastUsedAt: iso(1) }),
        tok({ id: "c" }),
        tok({ id: "d", expiresAt: iso(1) }),
      ],
      NOW,
    ).map((t) => t.id);
    assert.deepEqual(sorted, ["d", "c", "b", "a"]);
  });

  it("finds stale tokens and computes expiry", () => {
    const stale = staleTokens(
      [
        tok({ id: "old", lastUsedAt: iso(40) }),
        tok({ id: "fresh", lastUsedAt: iso(2) }),
        tok({ id: "unused-old", createdAt: iso(60) }),
      ],
      30,
      NOW,
    ).map((t) => t.id);
    assert.deepEqual(stale.sort(), ["old", "unused-old"]);
    assert.equal(expiryIso(undefined, NOW), undefined);
    assert.equal(expiryIso(7, NOW), new Date(NOW + 7 * 86_400_000).toISOString());
  });
});
