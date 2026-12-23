// Scripted answers and stub commands only: nothing here calls Omega's model, Tirion or SonarQube.
import { describe, expect, it } from "vitest";
import { createEncoreOmega, policyExaminer, policyScout } from "@encore/agents";
import type { EncoreOmega } from "@encore/agents";
import type { GateEvidence } from "@encore/contracts";
import type { ModelProvider } from "@future-agi/omega-core";
import { hideSecrets, omegaOutcome, runOmegaHandoff, sonarOutcome, sponsorSteps } from "../release/sponsors.ts";
import type { SponsorChecks } from "../release/sponsors.ts";
import { exitCode, formatTable, runSteps } from "../release/steps.ts";

const budget = { tryConsume: () => true, remaining: () => 9 };
const scout = {
  ...policyScout({ ordinal: 0, seed: 1, hooks: ["H3"], coverage: [], sourceRefs: [] }),
  hook: "H3" as const,
  deliveryPattern: "duplicate-concurrent" as const,
};
const examiner = policyExaminer({
  caseId: "case_x",
  hook: "H3",
  deliveryPattern: "single",
  verdict: "reproduced",
  violated: [],
  counts: [],
  inputs: [{ orderId: "A" }],
});
function scripted(answers: Record<string, string>): EncoreOmega {
  const innerOverride: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    generate: async (request) => ({ content: answers[request.agent.id] ?? "" }),
  };
  return createEncoreOmega({ model: "policy", budget, timeoutS: 5, env: {}, innerOverride });
}
const good = { scout: JSON.stringify(scout), examiner: JSON.stringify(examiner) };

describe("Omega handoff", () => {
  it("passes the Scout's decision to the Examiner in one workflow", async () => {
    const h = await runOmegaHandoff(scripted(good));
    expect(h.scout).toMatchObject({ decidedBy: "model", decision: scout });
    expect(h.examiner).toMatchObject({ decidedBy: "model", decision: examiner });
    expect(h.examinerPrompt).toContain('"deliveryPattern":"duplicate-concurrent"');
    expect(h.examinerPrompt).toContain('"hook":"H3"');
  });

  it("never reports a scripted model or the policy as a real call", async () => {
    expect((await omegaOutcome(scripted(good))).status).toBe("blocked");
    expect((await omegaOutcome(createEncoreOmega({ model: "policy", budget, timeoutS: 5, env: {} }))).status).toBe("blocked");
  });

  it("fails when a real model gave no valid answer and the policy stood in", async () => {
    const r = await omegaOutcome({ ...scripted({ ...good, examiner: "not json" }), qualifying: true });
    expect(r).toMatchObject({ status: "failed" });
    expect(r.detail).toContain("examiner");
  });
});

const TOKEN = "dummy-sonar-token-value";
const gate = (status: GateEvidence["status"], detail = "detail"): GateEvidence => ({
  status,
  revision: "a".repeat(40),
  projectKey: "p",
  branch: null,
  pullRequest: null,
  analysisId: null,
  url: null,
  conditions: [],
  issues: [],
  checkedAt: "2026-12-22T00:00:00Z",
  detail,
});
const tirionStub = (passed: number, skipped: number) => ({
  bin: process.execPath,
  args: [
    "-e",
    `const f = process.argv.find((a) => a.startsWith("--outputFile.json=")).split("=")[1];
     require("fs").writeFileSync(f, JSON.stringify({ numPassedTests: ${passed}, numFailedTests: 0, numPendingTests: ${skipped} }));`,
    "--",
  ],
  cwd: import.meta.dirname,
});
const checks = (over: Partial<SponsorChecks> = {}): SponsorChecks => ({
  env: { SONAR_TOKEN: TOKEN, SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p" },
  model: { ready: true, detail: "", fix: null },
  tirionInstalled: true,
  omega: async () => ({ status: "passed", detail: "stub" }),
  tirionTest: tirionStub(1, 0),
  sonar: async () => gate("stale"),
  ...over,
});
const run = (over: Partial<SponsorChecks>) => runSteps(sponsorSteps(checks(over)), () => {});

describe("npm run test:sponsors", () => {
  it("exits 0 only when all three checks ran and passed", async () => {
    expect(exitCode(await run({}))).toBe(0);
    const skipped = await run({ tirionTest: tirionStub(0, 1) });
    expect(skipped.map((r) => r.status)).toEqual(["passed", "blocked", "passed"]);
    expect(exitCode(skipped)).toBe(2);
  });

  it("names every missing prerequisite and calls nothing", async () => {
    const never = async () => expect.unreachable("a blocked check was started");
    const rows = await run({
      env: { ENCORE_SKIP_REAL_TIRION: "1", SONAR_ORGANIZATION: "o" },
      model: { ready: false, detail: "claude CLI not usable", fix: "Install Claude Code." },
      tirionInstalled: false,
      omega: never,
      sonar: never,
    });
    expect(rows.map((r) => r.status)).toEqual(["blocked", "blocked", "blocked"]);
    const table = formatTable(rows);
    for (const text of [
      "claude CLI not usable",
      "Tirion binary was not found",
      "ENCORE_SKIP_REAL_TIRION=1",
      "SONAR_TOKEN is not set",
      "SONAR_PROJECT_KEY is not set",
    ])
      expect(table).toContain(text);
    expect(table).not.toContain("SONAR_ORGANIZATION is not set");
  });

  it.each(["http://sonar.example.com", "https://localhost:9000", "https://127.0.0.1", "nonsense"])(
    "does not send the token to %s",
    async (url) => {
      const rows = await run({ env: { ...checks().env, SONAR_HOST_URL: url }, sonar: async () => expect.unreachable("token was sent") });
      expect(rows[2]?.status).toBe("blocked");
    },
  );

  it("separates a lookup that worked from a gate that approves", () => {
    for (const status of ["passed", "failed", "stale", "unverified"] as const) {
      const r = sonarOutcome(gate(status));
      expect(r.status).toBe("passed");
      expect(r.detail).toContain("not an approval");
      expect(r.detail).toContain(status);
    }
    expect(sonarOutcome(gate("unavailable", "SonarQube rejected the token (HTTP 401)")).status).toBe("failed");
    expect(sonarOutcome(gate("pending")).status).toBe("blocked");
  });

  it("removes credential values from everything it prints", () => {
    expect(hideSecrets(`error for ${TOKEN}`, { SONAR_TOKEN: TOKEN, HOME: "/home/x" })).toBe("error for [redacted]");
  });
});
