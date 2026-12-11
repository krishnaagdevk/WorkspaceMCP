import { spawn, type ChildProcess } from "node:child_process";

/**
 * Terminates a child process and its descendant process tree.
 * On Windows uses `taskkill /pid <pid> /T /F`; on POSIX kills the detached process group.
 */
export function killProcessTreeAsync(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    return Promise.resolve();
  }

  if (process.platform === "win32") {
    return new Promise((resolve) => {
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("close", () => resolve());
        killer.on("error", () => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        });
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }
    });
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, 1_500).unref?.();
  return Promise.resolve();
}

export function killProcessTree(child: ChildProcess): void {
  void killProcessTreeAsync(child);
}
