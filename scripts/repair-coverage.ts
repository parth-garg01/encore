// Turns the raw V8 coverage of the checkout processes into LCOV: node scripts/repair-coverage.ts <NODE_V8_COVERAGE dir> <output file>
// The worker and the API run as child processes, where Vitest cannot measure them. Node passes NODE_V8_COVERAGE on to each child,
// and a process writes its file when it exits. A worker that the lab kills writes nothing, so its lines count only if another ran them.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { convert } from "ast-v8-to-istanbul";
import { parseAstAsync } from "vite";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE = join(ROOT, "examples", "checkout", "src");

interface Script {
  scriptId: string;
  url: string;
  functions: { functionName: string; isBlockCoverage: boolean; ranges: { startOffset: number; endOffset: number; count: number }[] }[];
}
interface Totals {
  lines: Map<number, number>;
  branches: Map<string, number>;
}

const [dir, output] = process.argv.slice(2);
if (!dir || !output) {
  console.error("usage: node scripts/repair-coverage.ts <NODE_V8_COVERAGE dir> <output file>");
  process.exit(2);
}

const files = new Map<string, Totals>();
for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
  const { result } = JSON.parse(readFileSync(join(dir, name), "utf8")) as { result: Script[] };
  for (const script of result) {
    if (!script.url.startsWith("file:")) continue;
    const file = fileURLToPath(script.url);
    if (dirname(file) !== SOURCE) continue;
    // Node ran the same text: it replaces the types with spaces, so the offsets and lines are those of the source.
    const code = stripTypeScriptTypes(readFileSync(file, "utf8"));
    const data = await convert({ code, ast: parseAstAsync(code), coverage: script, wrapperLength: 0 });
    const totals = files.get(file) ?? { lines: new Map<number, number>(), branches: new Map<string, number>() };
    files.set(file, totals);
    for (const one of Object.values(data)) {
      const own = new Map<number, number>();
      for (const [id, at] of Object.entries(one.statementMap))
        own.set(at.start.line, Math.max(own.get(at.start.line) ?? 0, one.s[id] ?? 0));
      for (const [line, hits] of own) totals.lines.set(line, (totals.lines.get(line) ?? 0) + hits);
      for (const [id, at] of Object.entries(one.branchMap))
        for (const [n, hits] of (one.b[id] ?? []).entries()) {
          const key = `${at.loc.start.line},${id},${n}`;
          totals.branches.set(key, (totals.branches.get(key) ?? 0) + hits);
        }
    }
  }
}
if (files.size === 0) {
  console.error(`no process that ran ${relative(ROOT, SOURCE)} left coverage in ${dir}`);
  process.exit(1);
}

const report = [...files].map(([file, { lines, branches }]) =>
  [
    "TN:",
    `SF:${relative(ROOT, file)}`,
    ...[...branches].map(([key, hits]) => `BRDA:${key},${hits}`),
    ...[...lines].sort(([a], [b]) => a - b).map(([line, hits]) => `DA:${line},${hits}`),
    "end_of_record",
    "",
  ].join("\n"),
);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, report.join(""));
for (const [file, { lines }] of files) {
  const hit = [...lines.values()].filter((n) => n > 0).length;
  console.log(`${relative(ROOT, file)}: ${hit} of ${lines.size} lines`);
}
