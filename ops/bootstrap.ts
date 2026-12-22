// Checks that the lab's prerequisites (Postgres 17 binaries, Redis 8.12.2) are present.
// Usage: node ops/bootstrap.ts [--build-redis] [--json]
// Installs nothing system-wide and never uses sudo.
import { fileURLToPath } from "node:url";
import { checkPrerequisites, REDIS_VERSION, withStdoutRedirectedToStderr } from "../packages/lab/src/bootstrap.ts";

const args = new Set(process.argv.slice(2));
const known = new Set(["--build-redis", "--json"]);
for (const a of args) {
  if (!known.has(a)) {
    console.error(`unknown argument: ${a}\nusage: node ops/bootstrap.ts [--build-redis] [--json]`);
    process.exit(2);
  }
}

const build = args.has("--build-redis");
if (build && !process.env.REDISMS_VERSION) process.env.REDISMS_VERSION = REDIS_VERSION;

const json = args.has("--json");
const check = () => checkPrerequisites({ build, cwd: fileURLToPath(new URL("..", import.meta.url)) });
// With --json, stdout must hold only the JSON; building Redis prints progress text.
const results = json ? await withStdoutRedirectedToStderr(check) : await check();

if (json) {
  console.log(JSON.stringify(results, null, 2));
} else {
  for (const r of results) {
    console.log(`${r.ok ? "ok     " : "MISSING"} ${r.name.padEnd(9)} ${r.version ?? "-"}`);
    console.log(`         path:   ${r.path ?? "-"}`);
    console.log(`         detail: ${r.detail}`);
    if (r.fix) console.log(`         fix:    ${r.fix}`);
  }
}

if (results.some((r) => !r.ok)) process.exitCode = 1;
