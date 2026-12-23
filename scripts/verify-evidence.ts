// npm run verify:evidence -- --run RUN_ID [--expect overnight|recovery] [--runs-dir DIR] [--json]
// Exit codes: 0 verified, 1 evidence rejected, 2 the check could not run.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { verifyRun } from "./evidence/checks.ts";
import type { VerifyResult } from "./evidence/checks.ts";
import { errText, loadRun, resolveRunDir } from "./evidence/load.ts";

const HELP = `Verify the evidence of a finished run.

  npm run verify:evidence -- --run RUN_ID [options]

  --run ID            run ID or "latest"
  --expect KIND       overnight: at least six hours of real, uninterrupted, qualifying agent work
                      recovery: a passed recovery drill
  --runs-dir DIR      directory with the runs (default: ENCORE_RUNS_DIR or ./runs)
  --json              print the full result as JSON
  --help              show this text`;

function print(r: VerifyResult): void {
  for (const c of r.checks) {
    console.log(`${c.problems.length === 0 ? "PASS" : "FAIL"} ${c.id}`);
    for (const p of c.problems.slice(0, 20)) console.log(`     - ${p}`);
    if (c.problems.length > 20) console.log(`     - and ${c.problems.length - 20} more`);
    for (const w of c.warnings) console.log(`     ! ${w}`);
  }
  const hours = (r.elapsedMs / 3_600_000).toFixed(2);
  console.log(`run ${r.runId} (${r.profile}): ${hours} h, longest gap in agent work ${(r.maxWorkGapMs / 60_000).toFixed(1)} min`);
  console.log(`workload ${JSON.stringify(r.workload)}`);
  console.log(`interruptions ${JSON.stringify(r.interruptions)}`);
  console.log(`quality ${r.qualityStatus}; ${r.qualifying ? "qualifying" : "NOT a qualifying run"}`);
  console.log(r.passed ? "verify-evidence: PASSED" : "verify-evidence: REJECTED");
}

function main(): number {
  const { values } = parseArgs({
    options: {
      run: { type: "string" },
      expect: { type: "string" },
      "runs-dir": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.run === undefined) throw new Error("--run is required");
  const { expect } = values;
  if (expect !== undefined && expect !== "overnight" && expect !== "recovery") throw new Error("--expect must be overnight or recovery");
  const root = resolve(values["runs-dir"] ?? (process.env.ENCORE_RUNS_DIR || "runs"));
  const result = verifyRun(loadRun(resolveRunDir(root, values.run)), expect === undefined ? {} : { expect });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else print(result);
  return result.passed ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`verify-evidence: BLOCKED - ${errText(err)}`);
  process.exitCode = 2;
}
