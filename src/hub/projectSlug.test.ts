import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildProjectSlug, sanitizeSlugSegment } from "./projectSlug.js";

describe("projectSlug", () => {
  it("sanitizes arbitrary folder names into URL-safe slugs", () => {
    assert.equal(sanitizeSlugSegment("My Cool App!"), "my-cool-app");
    assert.equal(sanitizeSlugSegment("___"), "project");
  });

  it("produces distinct slugs for two folders with the same basename", () => {
    const slugA = buildProjectSlug("C:\\work\\client-a\\app", "app", undefined, "win32");
    const slugB = buildProjectSlug("C:\\work\\client-b\\app", "app", undefined, "win32");
    assert.notEqual(slugA, slugB);
    assert.ok(slugA.startsWith("app-"));
    assert.ok(slugB.startsWith("app-"));
  });

  it("normalizes Windows path casing and slashes deterministically", () => {
    const slug1 = buildProjectSlug("C:\\Users\\Dev\\Repo", "Repo", undefined, "win32");
    const slug2 = buildProjectSlug("c:/users/dev/repo/", "Repo", undefined, "win32");
    assert.equal(slug1, slug2);
  });

  it("uses sanitized user override when provided", () => {
    const slug = buildProjectSlug("C:\\work\\app", "app", "Frontend Main", "win32");
    assert.equal(slug, "frontend-main");
  });
});
