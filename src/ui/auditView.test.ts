import test from "node:test";
import assert from "node:assert/strict";
import { filterAuditRecords, formatAuditSentence, renderAuditViewHtml } from "./auditView.js";
import type { AuditRecord } from "../audit/auditEngine.js";

test("LB-P3-T05: formats audit sentence, filters 5000 records quickly, and escapes hostile paths", () => {
  const sample: AuditRecord = {
    timestamp: "2026-12-10T14:32:00.000Z",
    operation: "run_command",
    command: "npm test",
    client: "Claude",
    result: "ALLOWED",
    decision: "user-allow",
    durationMs: 12000,
    sessionId: "ses_1",
  };
  const sentence = formatAuditSentence(sample);
  assert.ok(sentence.includes("Claude ran npm test · you allowed it · passed in 12 s"));

  const hostile: AuditRecord = {
    timestamp: "2026-12-10T14:33:00.000Z",
    operation: "read_file",
    path: "<script>alert(1)</script>",
    client: "Grok",
    result: "DENIED",
    decision: "user-deny",
    risk: "high",
  };
  const html = renderAuditViewHtml([hostile], "nonce123");
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

  const bulk: AuditRecord[] = Array.from({ length: 5000 }, (_, i) => ({
    ...sample,
    path: `src/f${i}.ts`,
    result: i % 2 === 0 ? "ALLOWED" : "DENIED",
  }));
  const t0 = Date.now();
  const filtered = filterAuditRecords(bulk, { result: "DENIED", search: "f4999" });
  assert.equal(filtered.length, 1);
  assert.ok(Date.now() - t0 < 500, "Filtering 5000 records should be fast");
});
