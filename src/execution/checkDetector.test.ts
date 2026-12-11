import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { detectChecks } from "./checkDetector.js";

describe("detectChecks", () => {
  it("detects node scripts using nearest monorepo package.json and lockfile", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lb-chk-node-"));
    try {
      const pkgDir = path.join(tmp, "packages", "web");
      await fs.mkdir(pkgDir, { recursive: true });
      await fs.writeFile(path.join(pkgDir, "pnpm-lock.yaml"), "");
      await fs.writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          scripts: { typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest run" },
        }),
      );

      const res = await detectChecks(tmp, pkgDir);
      assert.equal(res.kind, "node-pnpm");
      assert.deepEqual(
        res.checks.map((c) => [c.name, c.command]),
        [
          ["typecheck", "pnpm run typecheck"],
          ["lint", "pnpm run lint"],
          ["test", "pnpm test"],
        ],
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("detects python, go, and rust checks", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lb-chk-multi-"));
    try {
      const pyDir = path.join(tmp, "py");
      const goDir = path.join(tmp, "go");
      const rsDir = path.join(tmp, "rs");
      await fs.mkdir(pyDir, { recursive: true });
      await fs.mkdir(goDir, { recursive: true });
      await fs.mkdir(rsDir, { recursive: true });

      await fs.writeFile(path.join(pyDir, "pyproject.toml"), "[tool.mypy]\n[tool.ruff]\n");
      await fs.writeFile(path.join(goDir, "go.mod"), "module example.com/m\n");
      await fs.writeFile(path.join(rsDir, "Cargo.toml"), '[package]\nname = "m"\n');

      const pyRes = await detectChecks(pyDir);
      assert.deepEqual(
        pyRes.checks.map((c) => c.name),
        ["typecheck", "lint", "test"],
      );

      const goRes = await detectChecks(goDir);
      assert.deepEqual(
        goRes.checks.map((c) => c.name),
        ["lint", "test"],
      );

      const rsRes = await detectChecks(rsDir);
      assert.deepEqual(
        rsRes.checks.map((c) => c.name),
        ["typecheck", "lint", "test"],
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
