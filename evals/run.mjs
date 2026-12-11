import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const TASKS_DIR = path.resolve(process.cwd(), "evals", "tasks");
const RESULTS_DIR = path.resolve(process.cwd(), "evals", "results");

function parseArgs(argv) {
  const args = { list: false, provider: "gemini", model: "", filter: "" };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--list") args.list = true;
    else if (argv[i] === "--provider" && argv[i + 1]) args.provider = argv[++i];
    else if (argv[i] === "--model" && argv[i + 1]) args.model = argv[++i];
    else if (argv[i] === "--filter" && argv[i + 1]) args.filter = argv[++i];
  }
  return args;
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const taskNames = fs
    .readdirSync(TASKS_DIR)
    .filter((n) => !args.filter || n.includes(args.filter))
    .sort();

  if (args.list) {
    console.log(`Found ${taskNames.length} eval tasks:`);
    for (const t of taskNames) console.log(`- ${t}`);
    return;
  }

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const results = [];

  for (const name of taskNames) {
    const taskDir = path.join(TASKS_DIR, name);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `lb-eval-${name}-`));
    const started = Date.now();
    try {
      copyDir(path.join(taskDir, "fixture"), tmpDir);
      const checkRes = spawnSync(process.execPath, [path.join(taskDir, "check.mjs")], {
        cwd: tmpDir,
        encoding: "utf8",
      });
      results.push({
        task: name,
        provider: args.provider,
        model: args.model || "(default)",
        passed: checkRes.status === 0,
        durationMs: Date.now() - started,
        stdout: (checkRes.stdout || "").slice(0, 500),
        stderr: (checkRes.stderr || "").slice(0, 500),
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const outFile = path.join(RESULTS_DIR, `eval-${Date.now()}.json`);
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2), "utf8");
  console.log(`Wrote ${results.length} eval results to ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
