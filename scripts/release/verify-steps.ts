// The local suites of PRD 10.1, in order, and what each one needs.
import { commandOutcome, vitestOutcome } from "./steps.ts";
import type { Command, Step } from "./steps.ts";

export interface VerifyPrereqs {
  /** From the lab's own lookup: Postgres 17 and Redis 8.12.2. */
  services: { name: string; ok: boolean; detail: string; fix: string | null }[];
  chromium: boolean;
  /** The Tirion binary is present. */
  tirion: boolean;
  skipTirion: boolean;
}

/** `command` maps an npm script to the command that runs it, so that tests can use harmless ones. */
export function verifySteps(p: VerifyPrereqs, command: (script: string) => Command): Step[] {
  const services = p.services
    .filter((s) => !s.ok)
    .map((s) => ({ detail: `${s.name}: ${s.detail}`, fix: s.fix ?? "Run node ops/bootstrap.ts." }));
  const tirion =
    p.skipTirion || p.tirion
      ? []
      : [
          {
            detail: "tirion: not found",
            fix: "Install Tirion or set ENCORE_TIRION_BIN. Set ENCORE_SKIP_REAL_TIRION=1 to leave the real Tirion test out.",
          },
        ];
  const chromium = p.chromium ? [] : [{ detail: "chromium: not installed", fix: "Run npx playwright install chromium." }];

  const plain = (name: string, script: string, missing: Step["missing"] = []): Step => ({
    name,
    missing,
    run: () => commandOutcome(command(script)),
  });
  const vitest = (name: string, missing: Step["missing"] = []): Step => ({
    name,
    missing,
    run: () => vitestOutcome(command(`test:${name}`), { allowSkips: true }),
  });
  return [
    plain("check", "check"),
    plain("build", "build"),
    vitest("unit"),
    vitest("smoke", [...services, ...tirion]),
    vitest("integration", services),
    vitest("recovery"),
    plain("e2e", "test:e2e", chromium),
  ];
}

export function tirionMode(p: Pick<VerifyPrereqs, "skipTirion" | "tirion">): string {
  if (p.skipTirion)
    return "Tirion mode: SKIPPED (ENCORE_SKIP_REAL_TIRION=1). The smoke suite does not call Tirion; npm run test:sponsors does.";
  return p.tirion
    ? "Tirion mode: REAL. The smoke suite makes one real Tirion edit and uses plan quota. Set ENCORE_SKIP_REAL_TIRION=1 to skip it."
    : "Tirion mode: REAL, but no Tirion binary was found.";
}
