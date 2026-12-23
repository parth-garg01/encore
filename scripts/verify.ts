// npm run verify: every local suite, one after the other (PRD 10.1).
// Exit codes: 0 all passed, 1 a suite failed, 2 a suite was blocked by a missing prerequisite, 64 usage error.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPrerequisites } from "@encore/lab";
import { defaultTirionBin } from "@encore/repair";
import { chromiumInstalled } from "../tests/e2e/chromium.ts";
import { exitCode, formatTable, runSteps, summary } from "./release/steps.ts";
import { tirionMode, verifySteps } from "./release/verify-steps.ts";

const args = process.argv.slice(2);
if (args.some((a) => a !== "--plan")) {
  console.error("Usage: npm run verify [-- --plan]\n  --plan   check the prerequisites and list the suites, but run nothing");
  process.exit(64);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const services = await checkPrerequisites({ cwd: root });
const prereqs = {
  services,
  chromium: chromiumInstalled(),
  tirion: existsSync(defaultTirionBin()),
  skipTirion: process.env.ENCORE_SKIP_REAL_TIRION === "1",
};

console.log("Prerequisites");
for (const s of services) console.log(`  ${s.ok ? "ok     " : "MISSING"} ${s.name}: ${s.version?.split(" sha=")[0] ?? s.detail}`);
console.log(`  ${prereqs.chromium ? "ok     " : "MISSING"} chromium`);
console.log(tirionMode(prereqs));

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const steps = verifySteps(prereqs, (script) => ({ bin: npm, args: ["run", script, "--"], cwd: root }));
if (args.includes("--plan")) {
  console.log("\nPlan (nothing was run)");
  for (const s of steps)
    console.log(
      `  ${s.name}: ${s.missing.length === 0 ? "can run" : `BLOCKED, ${s.missing.map((m) => `${m.detail}. ${m.fix}`).join(" ")}`}`,
    );
  process.exitCode = steps.some((s) => s.missing.length > 0) ? 2 : 0;
} else {
  const rows = await runSteps(steps, console.log);
  console.log(`\n${formatTable(rows)}\n\n${summary("verify", rows)}`);
  process.exitCode = exitCode(rows);
}
