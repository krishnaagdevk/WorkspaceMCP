import * as path from "node:path";
import * as vscode from "vscode";
import { WorkspaceMCPError } from "../core/errors.js";

function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * If `absPath` is currently open in VS Code, applies `newContent` via WorkspaceEdit
 * and saves it so native undo works and "changed on disk" conflicts are avoided.
 * Returns `true` if handled via open editor, `false` if the file is not open.
 */
export async function applyContentThroughEditorIfOpen(
  absPath: string,
  newContent: string,
  expectedContent?: string,
): Promise<boolean> {
  const target = normalizeFsPath(absPath);
  const doc = vscode.workspace.textDocuments.find(
    (d) => d.uri.scheme === "file" && normalizeFsPath(d.uri.fsPath) === target,
  );
  if (!doc) {
    return false;
  }

  if (doc.isDirty) {
    throw new WorkspaceMCPError(
      "FILE_CHANGED_DURING_APPROVAL",
      "Document has unsaved user changes in VS Code. Please save or discard them first.",
    );
  }

  const docText = doc.getText();
  if (expectedContent !== undefined && docText !== expectedContent) {
    throw new WorkspaceMCPError(
      "FILE_CHANGED_DURING_APPROVAL",
      "Open document changed while awaiting approval.",
    );
  }

  const lastLine = Math.max(0, doc.lineCount - 1);
  const lastChar = doc.lineAt(lastLine).text.length;
  const fullRange = new vscode.Range(0, 0, lastLine, lastChar);

  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, fullRange, newContent);
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    throw new WorkspaceMCPError(
      "OPERATION_NOT_SUPPORTED",
      "VS Code rejected the WorkspaceEdit for the open document.",
    );
  }
  await doc.save();
  return true;
}
