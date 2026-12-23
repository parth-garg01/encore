// Encore command line. `node apps/runner/src/cli.ts <command> [flags]`
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CheckpointCorruptError, CheckpointMismatchError, LeaseHeldError } from "@encore/state";
import { CapabilityError, EXIT, EXIT_HELP, commandHelp, parseFlags, print, warn } from "./cli-args.ts";
import type { CommandSpec, FlagSpec } from "./cli-args.ts";
import { dashboardCommand, replayCommand, reportCommand, statusCommand } from "./cli-inspect.ts";
import { labDownCommand, labUpCommand, resumeCommand, runCommand } from "./cli-run.ts";
import { doctorCommand } from "./doctor.ts";
import { drillCommand } from "./drill.ts";
import { DRILL_POINTS } from "./drill-barrier.ts";
import { ConfigError, RunNotFoundError, SourceMismatchError } from "./errors.ts";

export { EXIT };

const json: FlagSpec = { help: "print JSON lines only" };
const target: FlagSpec = { value: "checkout", help: "target application (default checkout)" };
const manifest: FlagSpec = { value: "PATH", help: "target manifest (default: the checkout example)" };
const runOrLatest: FlagSpec = { value: "latest|ID", help: "run to use (default latest)" };

const COMMANDS = new Map<string, CommandSpec>([
  ["doctor", { summary: "Check the capabilities of this build and machine.", flags: { json }, run: doctorCommand }],
  ["lab up", { summary: "Start the lab services.", flags: { target, manifest }, run: labUpCommand }],
  [
    "lab down",
    {
      summary: "Remove the lab resources of one run. Evidence is preserved.",
      flags: { run: { value: "latest|ID", help: "run whose resources are removed", required: true } },
      run: labDownCommand,
    },
  ],
  [
    "run",
    {
      summary: "Start a run and work through it. The first output line is the run ID.",
      flags: {
        target,
        profile: { value: "smoke|standard|overnight|drill", help: "run profile (default smoke)" },
        seed: { value: "N", help: "scenario seed (default 1)" },
        duration: { value: "6h15m", help: "deadline for admitting cases (overnight default 6h15m)" },
        "max-repairs": { value: "N", help: "give at most N findings a repair; the others stay open (default no limit)" },
        manifest,
        lab: { value: "real|fixture", help: "lab (default real); fixture runs are never qualifying" },
        "dry-run": { help: "validate, print the plan and create nothing" },
        json,
      },
      run: runCommand,
    },
  ],
  ["status", { summary: "Show the state of a run.", flags: { run: runOrLatest, json }, run: statusCommand }],
  [
    "replay",
    {
      summary: "Run one stored case again and record the observation.",
      flags: {
        run: runOrLatest,
        case: { value: "ID", help: "case to replay", required: true },
        revision: { value: "baseline|candidate", help: "source to replay on (default baseline)" },
        json,
      },
      run: replayCommand,
    },
  ],
  [
    "resume",
    {
      summary: "Continue an interrupted run.",
      flags: { run: { value: "latest|ID", help: "run to resume", required: true }, json },
      run: resumeCommand,
    },
  ],
  [
    "drill",
    {
      summary: "Kill a drill run at one point, resume it and check the recovery. Exit 1 when a check fails.",
      flags: {
        "kill-after": { value: DRILL_POINTS.join("|"), help: "where the controller is killed (default case-active)" },
        seed: { value: "N", help: "scenario seed (default 1)" },
        lab: { value: "real|fixture", help: "lab (default real); pr-create needs fixture" },
        json,
      },
      run: drillCommand,
    },
  ],
  [
    "dashboard",
    {
      summary: "Serve the read-only API and dashboard on 127.0.0.1 until interrupted.",
      flags: {
        run: { value: "latest|ID", help: "also print the URL of this run" },
        port: { value: "N", help: "port (default ENCORE_PORT_BASE+20, else 4173; 0 picks a free one)" },
      },
      run: dashboardCommand,
    },
  ],
  [
    "report",
    {
      summary: "Rebuild the report and the morning note of a run from its stored state.",
      flags: {
        run: runOrLatest,
        formats: { value: "html,md,json", help: "formats to write (default all)" },
        voice: { help: "also read the morning note out into morning.m4a (macOS)" },
        json,
      },
      run: reportCommand,
    },
  ],
]);

function topHelp(): string {
  const width = Math.max(...[...COMMANDS.keys()].map((n) => n.length));
  return [
    "Usage: encore <command> [flags]",
    "",
    "Commands:",
    ...[...COMMANDS].map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`),
    "",
    "Run `encore <command> --help` for the flags of a command.",
    "",
    EXIT_HELP,
  ].join("\n");
}

function exitCodeFor(err: unknown): number {
  if (err instanceof ConfigError) return EXIT.usage;
  if (err instanceof CapabilityError) return EXIT.capability;
  if (err instanceof LeaseHeldError) return EXIT.leaseHeld;
  if (err instanceof SourceMismatchError || err instanceof CheckpointMismatchError || err instanceof CheckpointCorruptError) {
    return EXIT.refused;
  }
  if (err instanceof RunNotFoundError) return EXIT.notFound;
  return EXIT.failure;
}

/** Runs one command and returns its exit code; never throws. */
export async function main(argv: string[]): Promise<number> {
  const [first, second] = argv;
  if (first === "--help" || first === "-h" || first === "help") {
    print(topHelp());
    return EXIT.ok;
  }
  const words = first === "lab" && second !== undefined && !second.startsWith("-") ? 2 : 1;
  const name = argv.slice(0, words).join(" ");
  const rest = argv.slice(words);
  if (name === "lab" && rest.includes("--help")) {
    print(topHelp());
    return EXIT.ok;
  }
  const command = COMMANDS.get(name);
  if (!command) {
    warn(first === undefined ? topHelp() : `unknown command ${JSON.stringify(name.slice(0, 60))}\n\n${topHelp()}`);
    return EXIT.usage;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    print(commandHelp(name, command));
    return EXIT.ok;
  }
  try {
    return await command.run(parseFlags(command, rest));
  } catch (err) {
    const code = exitCodeFor(err);
    warn(`encore ${name}: ${err instanceof Error ? err.message : String(err)}`);
    if (code === EXIT.usage) warn(`Run \`encore ${name} --help\` for usage.`);
    return code;
  }
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (invokedDirectly()) process.exitCode = await main(process.argv.slice(2));
