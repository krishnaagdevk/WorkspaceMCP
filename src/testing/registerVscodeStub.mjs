import { register } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Module from "node:module";

register("./vscodeLoader.mjs", import.meta.url);

const stubPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "vscodeStub.ts");
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === "vscode") {
    return stubPath;
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};
