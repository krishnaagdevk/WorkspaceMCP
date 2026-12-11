import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { UsageMeter, estimateTokens, usageLevel } from "./usageMeter.js";

describe("UsageMeter", () => {
  it("counts calls and approximate tokens per client", () => {
    const m = new UsageMeter();
    m.record({ client: "Claude", sessionId: "s1", outputChars: 400 });
    m.record({ client: "Claude", sessionId: "s1", outputChars: 40 });
    m.record({ client: "Gemini", sessionId: "g1", outputChars: 8 });
    const claude = m.snapshot().find((c) => c.client === "Claude");
    assert.equal(claude?.callsToday, 2);
    assert.equal(claude?.tokensToday, 110);
    assert.equal(claude?.sessionTokens, 110);
    assert.equal(m.snapshot().length, 2);
  });

  it("resets session counters on a new session but keeps daily totals", () => {
    const m = new UsageMeter();
    m.record({ client: "Kimi", sessionId: "a", outputChars: 400 });
    m.record({ client: "Kimi", sessionId: "b", outputChars: 40 });
    const kimi = m.snapshot()[0];
    assert.equal(kimi.sessionCalls, 1);
    assert.equal(kimi.sessionTokens, 10);
    assert.equal(kimi.callsToday, 2);
    assert.equal(kimi.tokensToday, 110);
  });

  it("rolls the daily counters over at midnight", () => {
    const m = new UsageMeter();
    const day1 = new Date(2026, 0, 1, 12).getTime();
    const day2 = new Date(2026, 0, 2, 12).getTime();
    m.record({ client: "Grok", sessionId: "x", outputChars: 400, now: day1 });
    m.record({ client: "Grok", sessionId: "x", outputChars: 40, now: day2 });
    const grok = m.snapshot(day2)[0];
    assert.equal(grok.callsToday, 1);
    assert.equal(grok.tokensToday, 10);
  });

  it("notifies listeners and resets", () => {
    const m = new UsageMeter();
    let n = 0;
    m.onDidChange(() => n++);
    m.record({ client: "A", outputChars: 4 });
    m.reset();
    assert.equal(n, 2);
    assert.equal(m.snapshot().length, 0);
  });
});

describe("usageLevel / estimateTokens", () => {
  it("applies 80% and 100% thresholds and treats 0 as no budget", () => {
    assert.equal(usageLevel(79, 100), "ok");
    assert.equal(usageLevel(80, 100), "warn");
    assert.equal(usageLevel(100, 100), "over");
    assert.equal(usageLevel(10_000, 0), "ok");
    assert.equal(estimateTokens(9), 3);
  });
});
