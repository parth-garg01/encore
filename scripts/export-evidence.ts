// npm run export:evidence -- --kind overnight|recovery --run RUN_ID [--out DIR] [--runs-dir DIR]
// npm run export:evidence -- --check DIR
// Writes a sanitized public subset. It never commits, pushes or publishes. Exit codes: 0 done, 1 refused, 2 usage or read error.
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ExportRefused, checkExport, exportRun } from "./evidence/export.ts";
import { errText, loadRun, resolveRunDir } from "./evidence/load.ts";
import { localPrivateTerms } from "./evidence/scan.ts";

const HELP = `Export the sanitized public subset of a verified run.

  npm run export:evidence -- --kind overnight --run RUN_ID
  npm run export:evidence -- --kind recovery --run RUN_ID
  npm run export:evidence -- --check evidence/overnight

  --kind KIND       overnight or recovery; the run must pass verify:evidence with the same --expect
  --run ID          run ID or "latest"
  --out DIR         default: evidence/overnight, or evidence/recovery/RUN_ID
  --runs-dir DIR    directory with the runs (default: ENCORE_RUNS_DIR or ./runs)
  --env-file FILE   more credentials to search for in the output (repeatable; ./.env is always read)
  --check DIR       check digests and scan an exported directory again
  --help            show this text

The output stays local. Read it before you commit it.`;

function main(): number {
  const { values } = parseArgs({
    options: {
      kind: { type: "string" },
      run: { type: "string" },
      out: { type: "string" },
      "runs-dir": { type: "string" },
      "env-file": { type: "string", multiple: true, default: [] },
      check: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const envFiles = [".env", ...values["env-file"]].map((f) => resolve(f));
  if (values.check !== undefined) {
    const problems = checkExport(resolve(values.check), localPrivateTerms(process.env, envFiles));
    for (const p of problems) console.error(`  - ${p}`);
    console.log(`export-evidence: check ${problems.length === 0 ? "PASSED" : "FAILED"}`);
    return problems.length === 0 ? 0 : 1;
  }
  const { kind } = values;
  if (kind !== "overnight" && kind !== "recovery") throw new Error("--kind must be overnight or recovery");
  if (values.run === undefined) throw new Error("--run is required");
  const run = loadRun(resolveRunDir(resolve(values["runs-dir"] ?? (process.env.ENCORE_RUNS_DIR || "runs")), values.run));
  const runId = run.snapshot.run.runId;
  const outDir = resolve(values.out ?? (kind === "overnight" ? "evidence/overnight" : join("evidence/recovery", runId)));
  const r = exportRun(run, { kind, outDir, terms: localPrivateTerms(process.env, envFiles, run.lease ? [run.lease.host] : []) });
  console.log(`export-evidence: wrote ${r.files} files (${Math.round(r.bytes / 1024)} KiB) to ${r.outDir}`);
  console.log(
    `run ${runId}: quality ${r.verification.qualityStatus}; ${r.verification.qualifying ? "qualifying" : "not a qualifying run"}`,
  );
  console.log("Not committed or published. Read the files first.");
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  if (err instanceof ExportRefused) {
    console.error(`export-evidence: REFUSED - ${err.message}`);
    for (const h of err.hits.slice(0, 50)) console.error(`  - ${h.file}:${h.line}: ${h.rule}`);
    process.exitCode = 1;
  } else {
    console.error(`export-evidence: BLOCKED - ${errText(err)}`);
    process.exitCode = 2;
  }
}
