import { runExtensionUninstallCleanup } from "./lifecycle/uninstallCleanup.js";

void runExtensionUninstallCleanup().catch((err) => {
  console.error("[WorkspaceMCP] Uninstall cleanup failed:", err);
});
