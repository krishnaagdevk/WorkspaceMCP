import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
const mod = await import(pathToFileURL(path.join(process.cwd(), "src", "index.js")).href);
assert.equal(mod.solve(2), 2);
