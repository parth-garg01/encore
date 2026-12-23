// npm run test:sponsors: one real Omega handoff, one real restricted Tirion edit in a disposable repository and one
// real SonarQube lookup (PRD 10.1). It uses Claude plan quota. A missing prerequisite blocks its own check only.
// Exit codes: 0 all passed, 1 a check failed, 2 a check was blocked, 64 usage error.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkModelCapability, createEncoreOmega } from "@encore/agents";
import { createSonarClient, defaultTirionBin, sonarConfigFromEnv } from "@encore/repair";
import { hideSecrets, omegaOutcome, sponsorSteps } from "./release/sponsors.ts";
import { exitCode, formatTable, runSteps, summary } from "./release/steps.ts";

const args = process.argv.slice(2);
if (args.some((a) => a !== "--plan")) {
  console.error("Usage: npm run test:sponsors [-- --plan]\n  --plan   list what is missing, but call nothing");
  process.exit(64);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const env = process.env;
const print = (text: string): void => console.log(hideSecrets(text, env));
// Only the SonarQube lookup gets the token.
const { SONAR_TOKEN: _token, ...withoutToken } = env;

const model = `claude-code:${env.ENCORE_SMOKE_MODEL || "claude-haiku-4-5"}`;
const capability = await checkModelCapability(model, env);
const MAX_CALLS = 4;

const steps = sponsorSteps({
  env,
  model: { ready: capability.status === "ready", detail: capability.detail, fix: capability.fix?.replace(/, or choose.*$/, ".") ?? null },
  tirionInstalled: existsSync(defaultTirionBin(env)),
  omega: () => {
    let used = 0;
    const budget = { tryConsume: () => ++used <= MAX_CALLS, remaining: () => Math.max(0, MAX_CALLS - used) };
    return omegaOutcome(createEncoreOmega({ model, budget, timeoutS: 120, env: withoutToken }));
  },
  tirionTest: {
    bin: process.platform === "win32" ? "npm.cmd" : "npm",
    // The edit itself may take ENCORE_TIRION_TIMEOUT_S (600 s by default), so the test needs more than its usual limit.
    args: ["run", "test:smoke", "--", "packages/repair/test/tirion.smoke.test.ts", "--testTimeout=900000"],
    cwd: root,
    env: withoutToken,
  },
  sonar: () => {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    return createSonarClient(sonarConfigFromEnv(env)).lookup({ sha });
  },
});

if (args.includes("--plan")) {
  print("Plan (nothing was called)");
  for (const s of steps) {
    print(`  ${s.name}: ${s.missing.length === 0 ? "can run" : "BLOCKED"}`);
    for (const m of s.missing) print(`    ${m.detail}. Fix: ${m.fix}`);
  }
  process.exitCode = steps.some((s) => s.missing.length > 0) ? 2 : 0;
} else {
  const rows = await runSteps(steps, print);
  print(`\n${formatTable(rows)}\n\n${summary("test:sponsors", rows)}`);
  process.exitCode = exitCode(rows);
}
