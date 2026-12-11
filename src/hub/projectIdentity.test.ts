import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { makeSlug, resolveProjectRef } from "./projectIdentity.js";

describe("projectIdentity", () => {
  it("normalizes Windows casing, slashes, and trailing slashes", () => {
    const a = makeSlug("C:\\Work\\MyApp\\", undefined, "win32");
    const b = makeSlug("c:/work/myapp", undefined, "win32");
    assert.equal(a, b);
    assert.match(a, /^myapp-[0-9a-f]{4}$/);
  });

  it("keeps POSIX case sensitivity and generates distinct slugs for two folders named app", () => {
    const app1 = makeSlug("/home/user/client-a/app", undefined, "linux");
    const app2 = makeSlug("/home/user/client-b/app", undefined, "linux");
    assert.notEqual(app1, app2);
    assert.match(app1, /^app-[0-9a-f]{4}$/);
    assert.match(app2, /^app-[0-9a-f]{4}$/);
  });

  it("sanitizes unicode names and overrides with invalid characters", () => {
    const u = makeSlug("/tmp/Café App 🚀", undefined, "linux");
    assert.match(u, /^caf-app-[0-9a-f]{4}$/);
    const o = makeSlug("/tmp/app", "  My Custom / Slug!! ");
    assert.equal(o, "my-custom-slug");
  });

  it("resolves by exact slug, case-insensitive name, or unique slug prefix", () => {
    const projects = [
      { slug: "app-1a2b", name: "Frontend" },
      { slug: "app-9c8d", name: "Backend" },
      { slug: "docs-4455", name: "Docs" },
    ];
    assert.equal(resolveProjectRef("app-1a2b", projects).kind, "ok");
    const byName = resolveProjectRef("frontend", projects);
    assert.equal(byName.kind, "ok");
    if (byName.kind === "ok") {
      assert.equal(byName.project.slug, "app-1a2b");
    }
    const byPrefix = resolveProjectRef("docs-", projects);
    assert.equal(byPrefix.kind, "ok");
    const ambig = resolveProjectRef("app-", projects);
    assert.equal(ambig.kind, "ambiguous");
    if (ambig.kind === "ambiguous") {
      assert.equal(ambig.candidates.length, 2);
    }
    assert.equal(resolveProjectRef("", projects).kind, "none");
    assert.equal(resolveProjectRef("nonexistent", projects).kind, "none");
  });
});
