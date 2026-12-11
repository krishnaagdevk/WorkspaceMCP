import * as fs from "node:fs/promises";
import * as path from "node:path";
import { detectProject, type ProjectKind } from "./testRunner.js";

export type CheckName = "typecheck" | "lint" | "build" | "test";

export interface DetectedCheck {
  name: CheckName;
  command: string;
  source: string;
}

export interface DetectedChecksResult {
  kind: ProjectKind;
  checks: DetectedCheck[];
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function findNearestPackageDir(
  startDir: string,
  rootDir: string,
): Promise<string | undefined> {
  let cur = path.resolve(startDir);
  const root = path.resolve(rootDir);
  while (true) {
    if (await fileExists(path.join(cur, "package.json"))) {
      return cur;
    }
    if (cur === root) {
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  return undefined;
}

/**
 * Detects available typecheck, lint, build, and test checks for a workspace or monorepo package.
 */
export async function detectChecks(root: string, cwd?: string): Promise<DetectedChecksResult> {
  const effectiveCwd = cwd ? path.resolve(cwd) : path.resolve(root);
  const pkgDir = await findNearestPackageDir(effectiveCwd, root);
  const targetDir = pkgDir ?? effectiveCwd;

  const project = await detectProject(targetDir);
  const checks: DetectedCheck[] = [];

  // Optional .workspacemcp/checks.json override
  const overridePath = path.join(root, ".workspacemcp", "checks.json");
  const localOverridePath = path.join(targetDir, ".workspacemcp", "checks.json");
  const overrides: Partial<Record<CheckName, string>> = {};
  for (const candidate of [overridePath, localOverridePath]) {
    try {
      const raw = await fs.readFile(candidate, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const key of ["typecheck", "lint", "build", "test"] as CheckName[]) {
        if (typeof parsed[key] === "string" && parsed[key].trim()) {
          overrides[key] = parsed[key].trim();
        }
      }
    } catch {
      // ignore missing or invalid overrides
    }
  }

  if (project.kind.startsWith("node-")) {
    const pm = project.packageManager ?? "npm";
    try {
      const raw = await fs.readFile(path.join(targetDir, "package.json"), "utf8");
      const parsed = JSON.parse(raw) as { scripts?: Record<string, string> };
      const scripts = parsed.scripts ?? {};
      const runPrefix = pm === "npm" ? "npm run" : `${pm} run`;

      const typecheckScript = scripts.typecheck
        ? "typecheck"
        : scripts["type-check"]
          ? "type-check"
          : scripts.tsc
            ? "tsc"
            : scripts.check
              ? "check"
              : undefined;
      if (overrides.typecheck) {
        checks.push({
          name: "typecheck",
          command: overrides.typecheck,
          source: ".workspacemcp/checks.json",
        });
      } else if (typecheckScript) {
        checks.push({
          name: "typecheck",
          command: `${runPrefix} ${typecheckScript}`,
          source: "package.json",
        });
      }

      if (overrides.lint) {
        checks.push({ name: "lint", command: overrides.lint, source: ".workspacemcp/checks.json" });
      } else if (scripts.lint) {
        checks.push({ name: "lint", command: `${runPrefix} lint`, source: "package.json" });
      }

      if (overrides.build) {
        checks.push({
          name: "build",
          command: overrides.build,
          source: ".workspacemcp/checks.json",
        });
      } else if (scripts.build) {
        checks.push({ name: "build", command: `${runPrefix} build`, source: "package.json" });
      }

      if (overrides.test) {
        checks.push({ name: "test", command: overrides.test, source: ".workspacemcp/checks.json" });
      } else if (scripts.test) {
        checks.push({
          name: "test",
          command: pm === "npm" ? "npm test" : `${pm} test`,
          source: "package.json",
        });
      } else if (scripts["test:unit"]) {
        checks.push({
          name: "test",
          command: `${runPrefix} test:unit`,
          source: "package.json",
        });
      }
    } catch {
      // ignore invalid package.json
    }
    return { kind: project.kind, checks };
  }

  for (const key of ["typecheck", "lint", "build", "test"] as CheckName[]) {
    if (overrides[key]) {
      checks.push({ name: key, command: overrides[key]!, source: ".workspacemcp/checks.json" });
    }
  }

  if (project.kind === "python-pytest") {
    let pyRaw = "";
    try {
      pyRaw = await fs.readFile(path.join(targetDir, "pyproject.toml"), "utf8");
    } catch {
      // optional
    }
    if (/\[tool\.mypy\]/i.test(pyRaw) || (await fileExists(path.join(targetDir, "mypy.ini")))) {
      checks.push({ name: "typecheck", command: "python -m mypy .", source: "pyproject.toml" });
    }
    if (/\[tool\.ruff\]/i.test(pyRaw) || (await fileExists(path.join(targetDir, "ruff.toml")))) {
      checks.push({ name: "lint", command: "ruff check .", source: "pyproject.toml" });
    }
    checks.push({ name: "test", command: "python -m pytest", source: "pyproject" });
    return { kind: project.kind, checks };
  }

  if (project.kind === "go") {
    checks.push({ name: "lint", command: "go vet ./...", source: "go.mod" });
    checks.push({ name: "test", command: "go test ./...", source: "go.mod" });
    return { kind: project.kind, checks };
  }

  if (project.kind === "rust") {
    checks.push({ name: "typecheck", command: "cargo check", source: "Cargo.toml" });
    checks.push({ name: "lint", command: "cargo clippy --all-targets", source: "Cargo.toml" });
    checks.push({ name: "test", command: "cargo test", source: "Cargo.toml" });
    return { kind: project.kind, checks };
  }

  return { kind: project.kind, checks };
}
