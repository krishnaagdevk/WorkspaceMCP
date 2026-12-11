import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WorkspaceFilesystem } from "./filesystem.js";
import { searchInWorkspace } from "./search.js";

describe("searchInWorkspace", () => {
  let tmpRoot: string;
  let fsApi: WorkspaceFilesystem;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "workspacemcp-search-"));
    await fs.mkdir(path.join(tmpRoot, "src"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, "src", "auth.js"), "function authenticate() {}", "utf8");
    await fs.writeFile(path.join(tmpRoot, ".env"), "DATABASE_URL=secret", "utf8");
    fsApi = await WorkspaceFilesystem.create(tmpRoot);
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("searches normal files without including .env in repo-wide search", async () => {
    const matches = await searchInWorkspace(fsApi, "DATABASE_URL");
    assert.equal(matches.length, 0);
  });

  it("finds matches in normal source files", async () => {
    const matches = await searchInWorkspace(fsApi, "authenticate");
    assert.equal(matches.length, 1);
    assert.equal(matches[0].file, "src/auth.js");
  });

  it("searches sensitive file when explicitly allowed", async () => {
    const matches = await searchInWorkspace(fsApi, "DATABASE_URL", ".env", {
      allowSensitiveTargets: true,
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].file, ".env");
  });

  it("respects .gitignore when respectGitignore is true and rejects ReDoS regexes", async () => {
    await fs.writeFile(path.join(fsApi.root, ".gitignore"), "*.log\nignored_dir/\n", "utf8");
    await fs.mkdir(path.join(fsApi.root, "ignored_dir"), { recursive: true });
    await fs.writeFile(path.join(fsApi.root, "ignored_dir", "secret.ts"), "findme_123", "utf8");
    await fs.writeFile(path.join(fsApi.root, "app.log"), "findme_123", "utf8");
    await fs.writeFile(path.join(fsApi.root, "src", "keep.ts"), "line1\nfindme_123\nline3", "utf8");

    const matches = await searchInWorkspace(fsApi, "findme_123", undefined, {
      respectGitignore: true,
      contextLines: 1,
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].file, "src/keep.ts");
    assert.equal(matches[0].context?.length, 3);

    await assert.rejects(
      () => searchInWorkspace(fsApi, "(a+)+", undefined, { isRegex: true }),
      /too complex/,
    );
  });
});
