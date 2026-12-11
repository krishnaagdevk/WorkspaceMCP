import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WorkspaceFilesystem, WorkspacePathError } from "./filesystem.js";

describe("WorkspaceFilesystem", () => {
  let tmpRoot: string;
  let fsApi: WorkspaceFilesystem;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "workspacemcp-test-"));
    await fs.writeFile(path.join(tmpRoot, "hello.js"), 'return "Hello";', "utf8");
    await fs.mkdir(path.join(tmpRoot, "src"), { recursive: true });
    fsApi = await WorkspaceFilesystem.create(tmpRoot);
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("reads normal files", async () => {
    const content = await fsApi.readFile("hello.js");
    assert.match(content, /Hello/);
  });

  it("rejects path traversal", async () => {
    await assert.rejects(() => fsApi.readFile("../../outside.txt"), WorkspacePathError);
  });

  it("createFileOnly refuses existing files", async () => {
    await assert.rejects(() => fsApi.createFileOnly("hello.js", "x"), /File already exists/);
  });

  it("writeFileAtomic rejects stale snapshot after concurrent change", async () => {
    const snapshot = await fsApi.readFile("hello.js");
    await fs.writeFile(path.join(tmpRoot, "hello.js"), "changed", "utf8");
    await assert.rejects(
      () => fsApi.writeFileAtomic("hello.js", "new", { expectedPrevious: snapshot }),
      /File changed while the operation was awaiting approval/,
    );
  });

  it("deleteFile rejects directories", async () => {
    await assert.rejects(() => fsApi.deleteFile("src"), /delete_file cannot delete directories/);
  });

  it("lists directory entries sorted with directories first", async () => {
    await fs.mkdir(path.join(fsApi.root, "zdir"), { recursive: true });
    await fs.mkdir(path.join(fsApi.root, "adir"), { recursive: true });
    await fs.writeFile(path.join(fsApi.root, "b.txt"), "hello", "utf8");
    const listed = await fsApi.listDirectory(".");
    const names = listed.entries.map((e) => `${e.type}:${e.name}`);
    assert.ok(names.indexOf("directory:adir") < names.indexOf("directory:zdir"));
    assert.ok(names.indexOf("directory:zdir") < names.indexOf("file:b.txt"));
  });

  it("copies and moves binary files atomically", async () => {
    const bin = Buffer.from([0x00, 0x01, 0xff, 0x42, 0x10]);
    await fs.writeFile(path.join(fsApi.root, "src", "blob.bin"), bin);
    await fsApi.copyFileAtomic("src/blob.bin", "assets/copy.bin", ["assets"]);
    const copied = await fs.readFile(path.join(fsApi.root, "assets", "copy.bin"));
    assert.deepEqual(copied, bin);

    await fsApi.moveFileAtomic("assets/copy.bin", "moved/final.bin", ["moved"]);
    assert.equal(await fsApi.fileExists("assets/copy.bin"), false);
    const moved = await fs.readFile(path.join(fsApi.root, "moved", "final.bin"));
    assert.deepEqual(moved, bin);
  });
});

describe("WorkspaceFilesystem dot-prefixed names", () => {
  it("allows files whose names start with two dots", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsmcp-dots-"));
    await fs.writeFile(path.join(root, "..notes.txt"), "hi");
    const api = await WorkspaceFilesystem.create(root);
    assert.equal(await api.readFile("..notes.txt"), "hi");
    await fs.rm(root, { recursive: true, force: true });
  });
});
