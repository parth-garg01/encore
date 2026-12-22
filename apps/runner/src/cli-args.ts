// Hand-written argv parser, exit codes and output helpers for the CLI.
import { plainText } from "@encore/contracts";
import { ConfigError } from "./errors.ts";

export const EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  capability: 3,
  leaseHeld: 4,
  refused: 5,
  notFound: 6,
} as const;

export const EXIT_HELP = `Exit codes:
  0  ok
  1  runtime failure
  2  usage or configuration error (bad flag, invalid manifest)
  3  capability unavailable (lab, repair or report not in this build, model required)
  4  another controller holds the run lease
  5  refused: source or workflow mismatch, or no valid checkpoint (artifacts preserved)
  6  run, case or finding not found`;

/** A required capability is missing from this build or machine. */
export class CapabilityError extends Error {
  override name = "CapabilityError";
}

export interface FlagSpec {
  /** Placeholder of the value in help. Absent for boolean flags. */
  value?: string;
  help: string;
  required?: boolean;
}

export type Flags = ReadonlyMap<string, string | true>;

export interface CommandSpec {
  summary: string;
  flags: Record<string, FlagSpec>;
  run(flags: Flags): Promise<number>;
}

/** `--name value`, `--name=value` or a boolean `--name`. Anything else is a usage error. */
export function parseFlags(spec: CommandSpec, argv: readonly string[]): Flags {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) throw new ConfigError(`unexpected argument ${JSON.stringify(arg)}`);
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const flag = Object.hasOwn(spec.flags, name) ? spec.flags[name] : undefined;
    if (!flag) throw new ConfigError(`unknown flag --${name}`);
    if (flags.has(name)) throw new ConfigError(`flag --${name} given twice`);
    if (flag.value === undefined) {
      if (eq >= 0) throw new ConfigError(`flag --${name} takes no value`);
      flags.set(name, true);
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined || value === "" || (eq < 0 && value.startsWith("--"))) throw new ConfigError(`flag --${name} needs a value`);
    flags.set(name, value);
  }
  for (const [name, flag] of Object.entries(spec.flags)) {
    if (flag.required && !flags.has(name)) throw new ConfigError(`flag --${name} is required`);
  }
  return flags;
}

export function text(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function integer(flags: Flags, name: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const value = text(flags, name);
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n > max) throw new ConfigError(`flag --${name} must be an integer between 0 and ${max}`);
  return n;
}

export function oneOf<T extends string>(flags: Flags, name: string, allowed: readonly T[], fallback: T): T {
  const value = text(flags, name) ?? fallback;
  const found = allowed.find((a) => a === value);
  if (found === undefined) throw new ConfigError(`flag --${name} must be one of ${allowed.join(", ")}`);
  return found;
}

export function commandHelp(name: string, spec: CommandSpec): string {
  const rows = Object.entries(spec.flags).map(([flag, f]): [string, string] => [
    `--${flag}${f.value === undefined ? "" : ` ${f.value}`}`,
    `${f.help}${f.required ? " (required)" : ""}`,
  ]);
  rows.push(["--help", "show this help"]);
  const width = Math.max(...rows.map(([left]) => left.length));
  return [
    `Usage: encore ${name} [flags]`,
    "",
    spec.summary,
    "",
    "Flags:",
    ...rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`),
    "",
    EXIT_HELP,
  ].join("\n");
}

export function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

export function printJson(value: unknown): void {
  print(JSON.stringify(value));
}

export function warn(line: string): void {
  process.stderr.write(`${plainText(line)}\n`);
}
