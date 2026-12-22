// Clean replay command: re-runs a recorded case on fresh services, independent of the coordinator.
// Usage: node packages/lab/src/cli.ts replay --case <case.json> --source <target dir> [--kind replay|control|exercise] [--out <dir>] [--json]
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CaseRecord, parseRecord } from "@encore/contracts";
import type { Observation } from "@encore/contracts";
import { createCheckoutLab } from "./lab.ts";
import { resolveManifest } from "./manifest.ts";

const USAGE = `Usage:
  node packages/lab/src/cli.ts replay --case <path to case.json> --source <target dir> [--kind replay|control|exercise] [--out <artifact dir>] [--json]

Re-runs one recorded case on a fresh database, Redis prefix and provider ledger.
Services: a private Postgres and Redis on ENCORE_PORT_BASE+0/+1 (default 14000), or ENCORE_CI_PG_URL / ENCORE_CI_REDIS_URL.
Exit codes: 0 pass, 1 fail, 2 inconclusive, 3 blocked, 64 usage error.`;

export const EXIT_CODES: Record<Observation["verdict"], number> = { pass: 0, fail: 1, inconclusive: 2, blocked: 3 };

export function formatObservation(obs: Observation, path: string): string {
  const lines = [
    `case ${obs.caseId} · ${obs.kind} · attempt ${obs.attempt} · ${obs.revision} ${obs.sourceSha.slice(0, 12)}`,
    "order        charges  successful  orders  receipts  attempts",
    ...obs.counts.map(
      (c) =>
        `${c.orderId.padEnd(12)} ${String(c.charges).padStart(7)}  ${String(c.successfulCharges).padStart(10)}  ${String(c.orders).padStart(6)}  ${String(c.receipts).padStart(8)}  ${String(c.attempts).padStart(8)}`,
    ),
    `hook reached: ${obs.hookReached === null ? "no hook scheduled" : String(obs.hookReached)}`,
    `verdict: ${obs.verdict} — ${obs.verdictReason}`,
    `observation: ${path}`,
  ];
  return lines.join("\n");
}

function readOwners(path: string): string[] {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h" || command === undefined) {
    console.log(USAGE);
    return command === undefined ? 64 : 0;
  }
  if (command !== "replay") {
    console.error(`unknown command ${JSON.stringify(command)}\n${USAGE}`);
    return 64;
  }
  let values: { case?: string; source?: string; kind?: string; out?: string; json?: boolean; help?: boolean };
  try {
    values = parseArgs({
      args: rest,
      options: {
        case: { type: "string" },
        source: { type: "string" },
        kind: { type: "string", default: "replay" },
        out: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
      strict: true,
    }).values;
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 64;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (!values.case || !values.source) {
    console.error(`--case and --source are required\n${USAGE}`);
    return 64;
  }
  const kind = values.kind;
  if (kind !== "replay" && kind !== "control" && kind !== "exercise") {
    console.error(`--kind must be replay, control or exercise\n${USAGE}`);
    return 64;
  }
  const casePath = resolve(values.case);
  let rec: CaseRecord;
  try {
    rec = parseRecord(CaseRecord, JSON.parse(readFileSync(casePath, "utf8")));
  } catch (err) {
    console.error(`cannot read case record ${casePath}: ${(err as Error).message}`);
    return 64;
  }
  const sourceDir = resolve(values.source);
  const manifest = await resolveManifest(join(sourceDir, "encore.manifest.json"));
  const artifactDir = resolve(values.out ?? dirname(casePath));
  const lab = createCheckoutLab();
  const runId = rec.runId;
  // If the original run is still active in this lab, leave its services and ownership alone.
  const ownersBefore = readOwners(join(lab.labRoot, "owners.json"));
  await lab.up({ runId, manifest });
  let obs: Observation;
  try {
    obs = await lab.runCase({ runId, caseRecord: rec, kind, sourceDir: manifest.sourceDir, artifactDir });
  } finally {
    if (!ownersBefore.includes(runId)) await lab.down({ runId });
  }
  const path = join(artifactDir, `observation-${kind}-${rec.attempt}.json`);
  console.log(values.json ? JSON.stringify(obs, null, 2) : formatObservation(obs, path));
  return EXIT_CODES[obs.verdict];
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(3);
    },
  );
}
