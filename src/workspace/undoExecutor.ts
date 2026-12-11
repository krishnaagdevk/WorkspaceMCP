import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { WorkspaceMCPError } from "../core/errors.js";
import { contentSha256 } from "../filesystem/contentHash.js";
import type { SecurityEngine } from "../security/securityEngine.js";
import type { WorkspaceFilesystem } from "./filesystem.js";
import type { DeletedDirectoryFile, EditSnapshot } from "./editing.js";
import { directoryExists, missingDirectoryChain } from "./directories.js";

const MAX_DIR_SNAPSHOT_FILES = 200;
const MAX_DIR_SNAPSHOT_BYTES = 5 * 1024 * 1024;

export async function captureDirectorySnapshot(
  fsApi: WorkspaceFilesystem,
  relativeDirPath: string,
): Promise<{ deletedDirectories: string[]; deletedFiles: DeletedDirectoryFile[] } | undefined> {
  const rootAbs = await fsApi.resolveRelativePath(relativeDirPath);
  const deletedDirectories: string[] = [relativeDirPath];
  const deletedFiles: DeletedDirectoryFile[] = [];
  let totalBytes = 0;

  async function walk(absDir: string, relDir: string): Promise<boolean> {
    const entries = await fsp.readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const childAbs = path.join(absDir, entry.name);
      const childRel = relDir === "." ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        deletedDirectories.push(childRel);
        if (!(await walk(childAbs, childRel))) {
          return false;
        }
      } else if (entry.isFile()) {
        if (deletedFiles.length >= MAX_DIR_SNAPSHOT_FILES) {
          return false;
        }
        const buf = await fsp.readFile(childAbs);
        totalBytes += buf.length;
        if (totalBytes > MAX_DIR_SNAPSHOT_BYTES) {
          return false;
        }
        deletedFiles.push({
          relativePath: childRel,
          contentBase64: buf.toString("base64"),
        });
      }
    }
    return true;
  }

  const ok = await walk(rootAbs, relativeDirPath);
  if (!ok) {
    return undefined;
  }
  return { deletedDirectories, deletedFiles };
}

export interface RevertBatchResult {
  summaries: string[];
  inverseSnapshots: EditSnapshot[];
}

export async function revertEditBatch(
  security: SecurityEngine,
  snapshots: EditSnapshot[],
  authorize?: (snap: EditSnapshot, currentContent: string) => Promise<void>,
): Promise<RevertBatchResult> {
  // Pre-validate EVERY snapshot before changing anything on disk
  for (const snap of snapshots) {
    const resolved = await security.resolvePath(snap.path);
    if (snap.kind !== "directory" && snap.expectedHashAfter) {
      const abs = resolved.fs.absolutePathForRelative(resolved.relativePath);
      const currentBuf = await fsp.readFile(abs).catch(() => undefined);
      if (currentBuf !== undefined && contentSha256(currentBuf) !== snap.expectedHashAfter) {
        throw new WorkspaceMCPError(
          "FILE_CHANGED_DURING_APPROVAL",
          `Cannot undo ${resolved.displayPath}: file was modified after the AI edit.`,
        );
      }
    }
    if (authorize) {
      const current =
        snap.kind !== "directory" && snap.existed && snap.previousContent !== null
          ? ((await resolved.fs.readFileIfExists(resolved.relativePath)) ?? "")
          : "";
      await authorize(snap, current);
    }
  }

  const summaries: string[] = [];
  const inverseSnapshots: EditSnapshot[] = [];
  const now = Date.now();

  for (const snap of snapshots) {
    const resolved = await security.resolvePath(snap.path);
    if (snap.kind === "directory") {
      if (!snap.existed) {
        if (snap.tool === "delete_directory") {
          const captured = await captureDirectorySnapshot(resolved.fs, resolved.relativePath).catch(
            () => undefined,
          );
          await resolved.fs.deleteDirectoryRecursive(resolved.relativePath);
          if (captured) {
            inverseSnapshots.push({
              kind: "directory",
              path: snap.path,
              previousContent: null,
              existed: true,
              tool: snap.tool,
              timestamp: now,
              batchId: snap.batchId,
              deletedDirectories: captured.deletedDirectories,
              deletedFiles: captured.deletedFiles,
            });
          }
          summaries.push(`Removed directory ${resolved.displayPath} (from ${snap.tool})`);
          continue;
        }
        const dirs = [...(snap.createdDirectories ?? [resolved.relativePath])].reverse();
        const removedDirs: string[] = [];
        for (const dir of dirs) {
          const abs = resolved.fs.absolutePathForRelative(dir);
          try {
            await fsp.rmdir(abs);
            removedDirs.unshift(dir);
          } catch {
            // Stop if directory is non-empty or already removed
            break;
          }
        }
        if (removedDirs.length > 0) {
          inverseSnapshots.push({
            kind: "directory",
            path: snap.path,
            previousContent: null,
            existed: true,
            tool: snap.tool,
            timestamp: now,
            batchId: snap.batchId,
            deletedDirectories: removedDirs,
            deletedFiles: [],
          });
        }
        summaries.push(
          removedDirs.length > 0
            ? `Removed directory ${resolved.displayPath} (from ${snap.tool})`
            : `Directory ${resolved.displayPath} not empty or already removed`,
        );
      } else {
        const dirs = snap.deletedDirectories ?? [resolved.relativePath];
        for (const dir of dirs) {
          const missing = await missingDirectoryChain(resolved.fs, dir);
          if (missing.length > 0) {
            await resolved.fs.createDirectoriesAtomic(missing);
          }
        }
        for (const file of snap.deletedFiles ?? []) {
          const abs = resolved.fs.absolutePathForRelative(file.relativePath);
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          await fsp.writeFile(abs, Buffer.from(file.contentBase64, "base64"));
        }
        inverseSnapshots.push({
          kind: "directory",
          path: snap.path,
          previousContent: null,
          existed: false,
          tool: snap.tool,
          timestamp: now,
          batchId: snap.batchId,
          createdDirectories: dirs,
        });
        summaries.push(
          `Restored directory ${resolved.displayPath} (${snap.deletedFiles?.length ?? 0} file(s), from ${snap.tool})`,
        );
      }
      continue;
    }

    if (
      snap.existed &&
      (snap.previousContent !== null || snap.previousContentBase64 !== undefined)
    ) {
      const abs = resolved.fs.absolutePathForRelative(resolved.relativePath);
      const currentBuf = await fsp.readFile(abs).catch(() => undefined);
      if (snap.expectedHashAfter && currentBuf !== undefined) {
        const currentHash = contentSha256(currentBuf);
        if (currentHash !== snap.expectedHashAfter) {
          throw new WorkspaceMCPError(
            "FILE_CHANGED_DURING_APPROVAL",
            `Cannot undo ${resolved.displayPath}: file was modified after the AI edit.`,
          );
        }
      }
      const slash = resolved.relativePath.lastIndexOf("/");
      if (slash > 0) {
        const parent = resolved.relativePath.slice(0, slash);
        if (!(await directoryExists(resolved.fs, parent))) {
          const missing = await missingDirectoryChain(resolved.fs, parent);
          if (missing.length > 0) {
            await resolved.fs.createDirectoriesAtomic(missing);
          }
        }
      }
      if (snap.previousContentBase64 !== undefined) {
        await fsp.writeFile(abs, Buffer.from(snap.previousContentBase64, "base64"));
      } else {
        await resolved.fs.writeFileAtomic(resolved.relativePath, snap.previousContent!, {});
      }
      const nextHash =
        snap.previousContentBase64 !== undefined
          ? contentSha256(Buffer.from(snap.previousContentBase64, "base64"))
          : contentSha256(snap.previousContent!);
      inverseSnapshots.push({
        kind: "file",
        path: snap.path,
        previousContent:
          currentBuf !== undefined && snap.previousContentBase64 === undefined
            ? currentBuf.toString("utf8")
            : null,
        ...(currentBuf !== undefined && snap.previousContentBase64 !== undefined
          ? { previousContentBase64: currentBuf.toString("base64") }
          : {}),
        expectedHashAfter: nextHash,
        existed: currentBuf !== undefined,
        tool: snap.tool,
        timestamp: now,
        batchId: snap.batchId,
      });
      summaries.push(`Reverted ${resolved.displayPath} (from ${snap.tool})`);
    } else if (await resolved.fs.fileExists(resolved.relativePath)) {
      const abs = resolved.fs.absolutePathForRelative(resolved.relativePath);
      const currentBuf = await fsp.readFile(abs);
      if (snap.expectedHashAfter && contentSha256(currentBuf) !== snap.expectedHashAfter) {
        throw new WorkspaceMCPError(
          "FILE_CHANGED_DURING_APPROVAL",
          `Cannot undo ${resolved.displayPath}: file was modified after the AI edit.`,
        );
      }
      const isBinary = currentBuf.includes(0);
      await resolved.fs.deleteFile(resolved.relativePath);
      inverseSnapshots.push({
        kind: "file",
        path: snap.path,
        previousContent: isBinary ? null : currentBuf.toString("utf8"),
        ...(isBinary ? { previousContentBase64: currentBuf.toString("base64") } : {}),
        existed: true,
        tool: snap.tool,
        timestamp: now,
        batchId: snap.batchId,
      });
      summaries.push(`Removed newly created ${resolved.displayPath} (from ${snap.tool})`);
    } else {
      summaries.push(`Nothing to revert for ${resolved.displayPath}`);
    }
  }
  return { summaries, inverseSnapshots };
}
