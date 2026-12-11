const assert = require("node:assert/strict");
const vscode = require("vscode");

/** @returns {Promise<void>} */
exports.run = async function run() {
  const ext = vscode.extensions.getExtension("krishnaagarwal.workspacemcp");
  assert.ok(ext, "WorkspaceMCP extension should be loaded in development host");
  await ext.activate();
  assert.equal(ext.isActive, true);

  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes("workspacemcp.start"), "workspacemcp.start command registered");
  assert.ok(commands.includes("workspacemcp.stop"), "workspacemcp.stop command registered");
  assert.ok(
    commands.includes("workspacemcp.approveAllPending"),
    "workspacemcp.approveAllPending command registered",
  );
  assert.ok(
    commands.includes("workspacemcp.history.showForFile"),
    "workspacemcp.history.showForFile command registered",
  );
  assert.ok(
    commands.includes("workspacemcp.history.revertHunk"),
    "workspacemcp.history.revertHunk command registered",
  );
};
