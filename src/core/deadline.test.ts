import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withDeadline } from "./deadline.js";
import { WorkspaceMCPError } from "./errors.js";

describe("withDeadline", () => {
  it("resolves when operation finishes before deadline", async () => {
    const res = await withDeadline("read_file", 500, async () => "ok");
    assert.equal(res, "ok");
  });

  it("rejects with TIMEOUT WorkspaceMCPError when operation exceeds deadline", async () => {
    await assert.rejects(
      () =>
        withDeadline("git_status", 25, async () => {
          await new Promise((r) => setTimeout(r, 200));
          return "late";
        }),
      (err: unknown) => {
        assert.ok(err instanceof WorkspaceMCPError);
        assert.equal(err.code, "TIMEOUT");
        assert.match(err.message, /Tool git_status timed out after/);
        return true;
      },
    );
  });
});
