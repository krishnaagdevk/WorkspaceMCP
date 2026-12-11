import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const stubUrl = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "vscodeStub.ts")
).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "vscode") {
    return {
      url: stubUrl,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
