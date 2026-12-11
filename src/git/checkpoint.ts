import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { WorkspaceMCPError } from "../core/errors.js";
import { isSensitivePath } from "../security/sensitivePathDetector.js";

const execFileAsync = promisify(execFile);
const MAX_CHECKPOINT_REFS = 30;

export interface GitCheckpoint {
  id: string;
  ref: string;
  commit: string;
  label: string;
  timestamp: number;
  excludedSensitive?: string[];
}

export interface RestorePreview {
  id: string;
  commit: string;
  restored: string[];
  modified: string[];
  removed: string[];
}

async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      ...extraEnv,
    },
  });
  return stdout.trim();
}

async function runGitRaw(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      ...extraEnv,
    },
  });
  return stdout;
}

async function assertGitRepo(cwd: string): Promise<void> {
  try {
    const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") {
      throw new Error("not inside work tree");
    }
  } catch {
    throw new WorkspaceMCPError(
      "NOT_A_GIT_REPO",
      "Workspace is not a git repository. Use undo_edit to revert recent file changes.",
    );
  }
}

async function listNonIgnoredFiles(cwd: string): Promise<string[]> {
  const raw = await runGitRaw(cwd, ["ls-files", "-co", "--exclude-standard", "-z"]);
  if (!raw) {
    return [];
  }
  return raw
    .split("\0")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function pruneOldCheckpoints(cwd: string): Promise<void> {
  const all = await listCheckpoints(cwd, 100);
  if (all.length <= MAX_CHECKPOINT_REFS) {
    return;
  }
  const toDelete = all.slice(MAX_CHECKPOINT_REFS);
  for (const ckpt of toDelete) {
    await runGit(cwd, ["update-ref", "-d", ckpt.ref]).catch(() => undefined);
  }
}

/**
 * Creates a non-destructive git checkpoint under `refs/workspacemcp/checkpoints/<ts>-<label>`
 * using a temporary GIT_INDEX_FILE so the user's index and stash are never touched.
 * Captures untracked non-ignored files and excludes sensitive paths.
 */
export async function createCheckpoint(cwd: string, label: string): Promise<GitCheckpoint> {
  await assertGitRepo(cwd);
  const cleanLabel = label.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40) || "checkpoint";
  const ts = Date.now();
  const id = `${ts}-${cleanLabel}`;
  const ref = `refs/workspacemcp/checkpoints/${id}`;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lb-ckpt-idx-"));
  const tmpIndex = path.join(tmpDir, "index");
  const env = { GIT_INDEX_FILE: tmpIndex };

  try {
    const hasHead = await runGit(cwd, ["rev-parse", "--verify", "HEAD"]).then(
      () => true,
      () => false,
    );
    if (hasHead) {
      await runGit(cwd, ["read-tree", "HEAD"], env);
    }

    const allFiles = await listNonIgnoredFiles(cwd);
    const excludedSensitive: string[] = [];
    const included: string[] = [];
    for (const rel of allFiles) {
      if (isSensitivePath(rel)) {
        excludedSensitive.push(rel);
      } else {
        included.push(rel);
      }
    }

    // Add all workspace files into the temporary index, then remove any sensitive paths from it
    await runGit(cwd, ["add", "-A"], env);
    if (excludedSensitive.length > 0) {
      for (let i = 0; i < excludedSensitive.length; i += 50) {
        const chunk = excludedSensitive.slice(i, i + 50);
        await runGit(cwd, ["rm", "--cached", "--ignore-unmatch", "--", ...chunk], env).catch(
          () => undefined,
        );
      }
    }

    const tree = await runGit(cwd, ["write-tree"], env);
    const commitArgs = hasHead
      ? ["commit-tree", tree, "-p", "HEAD", "-m", `workspacemcp checkpoint: ${cleanLabel}`]
      : ["commit-tree", tree, "-m", `workspacemcp checkpoint: ${cleanLabel}`];
    const commit = await runGit(cwd, commitArgs, env);
    await runGit(cwd, ["update-ref", ref, commit]);
    await pruneOldCheckpoints(cwd);

    return {
      id,
      ref,
      commit,
      label: cleanLabel,
      timestamp: ts,
      ...(excludedSensitive.length > 0 ? { excludedSensitive } : {}),
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function listCheckpoints(cwd: string, limit = 20): Promise<GitCheckpoint[]> {
  await assertGitRepo(cwd);
  const raw = await runGit(cwd, [
    "for-each-ref",
    "--sort=-creatordate",
    "--format=%(refname) %(objectname)",
    "refs/workspacemcp/checkpoints",
  ]).catch(() => "");
  if (!raw) {
    return [];
  }
  const out: GitCheckpoint[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const [ref, commit] = line.trim().split(/\s+/);
    const id = ref.replace("refs/workspacemcp/checkpoints/", "");
    const dash = id.indexOf("-");
    const ts = dash > 0 ? Number(id.slice(0, dash)) : 0;
    const label = dash > 0 ? id.slice(dash + 1) : id;
    out.push({ id, ref, commit, label, timestamp: Number.isFinite(ts) ? ts : 0 });
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

export async function getCheckpointChangedFiles(cwd: string, commit: string): Promise<string[]> {
  const raw = await runGit(cwd, ["diff", "--name-only", commit]).catch(() => "");
  return raw ? raw.split(/\r?\n/).filter(Boolean) : [];
}

async function listCommitTreeFiles(cwd: string, commit: string): Promise<Set<string>> {
  const raw = await runGitRaw(cwd, ["ls-tree", "-r", "--name-only", "-z", commit]);
  const set = new Set<string>();
  for (const entry of raw.split("\0")) {
    if (entry.trim()) {
      set.add(entry.trim());
    }
  }
  return set;
}

export async function previewRestoreCheckpoint(cwd: string, id: string): Promise<RestorePreview> {
  await assertGitRepo(cwd);
  const checkpoints = await listCheckpoints(cwd, 50);
  const found = checkpoints.find((c) => c.id === id);
  if (!found) {
    throw new WorkspaceMCPError("INVALID_ARGUMENT", `Checkpoint '${id}' not found.`);
  }
  const targetFiles = await listCommitTreeFiles(cwd, found.commit);
  const currentFiles = await listNonIgnoredFiles(cwd);
  const currentSet = new Set(currentFiles);

  const removed: string[] = [];
  for (const f of currentFiles) {
    if (!targetFiles.has(f) && !isSensitivePath(f)) {
      removed.push(f);
    }
  }

  const diffRaw = await runGitRaw(cwd, ["diff", "--name-status", "-z", found.commit]).catch(
    () => "",
  );
  const modified: string[] = [];
  const restored: string[] = [];
  if (diffRaw) {
    const parts = diffRaw.split("\0").filter(Boolean);
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i];
      const file = parts[i + 1];
      if (!file || isSensitivePath(file)) continue;
      if (status.startsWith("D")) {
        restored.push(file);
      } else if (status.startsWith("M")) {
        modified.push(file);
      }
    }
  }
  // Any file in targetFiles that does not exist in currentSet is also restored
  for (const tf of targetFiles) {
    if (!currentSet.has(tf) && !isSensitivePath(tf) && !restored.includes(tf)) {
      restored.push(tf);
    }
  }

  return {
    id,
    commit: found.commit,
    restored,
    modified,
    removed,
  };
}

export async function restoreCheckpoint(
  cwd: string,
  id: string,
): Promise<{ restoredCommit: string; beforeRestoreCheckpointId: string; preview: RestorePreview }> {
  const preview = await previewRestoreCheckpoint(cwd, id);
  const beforeCkpt = await createCheckpoint(cwd, "before-restore");

  // Restore worktree files from the checkpoint commit without touching user's staged index
  await runGit(cwd, ["restore", `--source=${preview.commit}`, "--worktree", "--", "."]);

  // Remove non-ignored, non-sensitive files created after the checkpoint
  for (const rel of preview.removed) {
    const abs = path.resolve(cwd, rel);
    await fs.unlink(abs).catch(() => undefined);
  }

  return {
    restoredCommit: preview.commit,
    beforeRestoreCheckpointId: beforeCkpt.id,
    preview,
  };
}
