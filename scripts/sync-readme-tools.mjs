import * as fs from "node:fs";
import * as path from "node:path";

const root = process.cwd();
const defsPath = path.join(root, "src", "mcp", "toolDefinitions.ts");
const readmePath = path.join(root, "README.md");

const defsSrc = fs.readFileSync(defsPath, "utf8");
const readmeSrc = fs.readFileSync(readmePath, "utf8");

const toolMatches = [
  ...defsSrc.matchAll(
    /name:\s*"([a-z0-9_]+)",\s*\r?\n\s*title:\s*"([^"]+)",\s*\r?\n\s*category:\s*"([^"]+)"/g,
  ),
];
const liteBlock = defsSrc.match(/const LITE_PROFILE_TOOLS = new Set\(\[([\s\S]*?)\]\);/)?.[1] ?? "";
const coreBlock = defsSrc.match(/const CORE_PROFILE_TOOLS = new Set\(\[([\s\S]*?)\]\);/)?.[1] ?? "";

const liteSet = new Set([...liteBlock.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]));
const coreSet = new Set([
  ...liteSet,
  ...[...coreBlock.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]),
]);

const lines = [
  "| Tool | Category | Profiles |",
  "|---|---|---|",
  ...toolMatches.map((m) => {
    const [, name, , category] = m;
    const profiles = [liteSet.has(name) ? "lite" : null, coreSet.has(name) ? "core" : null, "full"]
      .filter(Boolean)
      .join(", ");
    return `| \`${name}\` | ${category} | ${profiles} |`;
  }),
];

const generated = `<!-- BEGIN GENERATED TOOLS -->\n${lines.join("\n")}\n<!-- END GENERATED TOOLS -->`;

if (
  !readmeSrc.includes("<!-- BEGIN GENERATED TOOLS -->") ||
  !readmeSrc.includes("<!-- END GENERATED TOOLS -->")
) {
  console.error("README.md is missing GENERATED TOOLS markers.");
  process.exit(1);
}

const nextReadme = readmeSrc.replace(
  /<!-- BEGIN GENERATED TOOLS -->[\s\S]*?<!-- END GENERATED TOOLS -->/,
  generated,
);

if (nextReadme !== readmeSrc) {
  fs.writeFileSync(readmePath, nextReadme, "utf8");
  console.log(`Updated README.md with ${toolMatches.length} tools.`);
} else {
  console.log(`README.md is up to date (${toolMatches.length} tools).`);
}
