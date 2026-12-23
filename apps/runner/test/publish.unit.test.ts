// FIXTURE: development/test only, never qualifying.
// Publishing a candidate and the gate of its pull request (ENCORE_PUBLISH=true), with a fake GitHub and a fake SonarQube.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Candidate, GateEvidence, GateStatus } from "@encore/contracts";
import type { RunStore } from "@encore/state";
import { resumeRun, startRun } from "../src/index.ts";
import { H2_SINGLE, makeHarness, scriptedScout } from "./helpers/harness.ts";
import type { Harness } from "./helpers/harness.ts";

vi.setConfig({ testTimeout: 30_000 });

const ENV = { ENCORE_PUBLISH: "true" };
let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "encore-publish-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const evidence = (candidate: Candidate, status: GateStatus): GateEvidence => ({
  status,
  revision: candidate.candidateSha,
  projectKey: "p",
  branch: candidate.branch,
  pullRequest: "41",
  analysisId: null,
  url: null,
  conditions: status === "failed" ? [{ metric: "new_coverage", status: "ERROR", actual: "61.0", threshold: "80" }] : [],
  issues:
    status === "failed" ? [{ rule: "typescript:S1854", severity: "MAJOR", message: "Unused value", file: "src/orders.ts", line: 3 }] : [],
  checkedAt: new Date().toISOString(),
  detail: "fake gate",
});

/** One finding, one GitHub that keeps a pull request for each finding, and a gate that gives `answers` in turn. */
function setup(...answers: (GateStatus | Error)[]) {
  const prompts: string[] = [];
  const scout = scriptedScout(H2_SINGLE);
  const h = makeHarness({
    scripted: {
      ...scout,
      generate(request) {
        if (request.agent?.id === "maintainer") prompts.push(JSON.stringify(request.messages));
        return scout.generate(request);
      },
    },
  });
  const pushed: (string | null)[] = [];
  const checked: { sha: string | null; prUrl: string | null }[] = [];
  const prs = new Set<string>();
  h.deps.publish = async (candidate) => {
    pushed.push(candidate.candidateSha);
    prs.add(candidate.findingId);
    return { number: 41, url: "https://github.com/acme/shop/pull/41", branch: `encore/repair/${candidate.findingId}` };
  };
  h.deps.gate = async (candidate) => {
    checked.push({ sha: candidate.candidateSha, prUrl: candidate.prUrl });
    const answer = answers.shift() ?? "passed";
    if (answer instanceof Error) throw answer;
    return evidence(candidate, answer);
  };
  return { h, prompts, pushed, checked, prs };
}

const start = (h: Harness, env: NodeJS.ProcessEnv = ENV, limits: Parameters<typeof startRun>[0]["limits"] = { maxCases: 1 }) =>
  startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env, limits });
const events = (store: RunStore, action: string) => store.events.after(0, 100_000).filter((e) => e.action === action);

describe("publishing a candidate for its quality gate", () => {
  it("publishes after replay, checks the gate of the pull request, and marks a pass ready for review", async () => {
    const s = setup("passed");
    const { store } = await start(s.h);
    const cand = store.candidates.list()[0];
    expect(cand?.state).toBe("ready_for_review");
    expect(cand?.prUrl).toBe("https://github.com/acme/shop/pull/41");
    expect(s.pushed).toEqual([cand?.candidateSha]);
    expect(s.checked).toEqual([{ sha: cand?.candidateSha, prUrl: cand?.prUrl }]);
    expect(events(store, "pr.published").map((e) => e.detail["candidateSha"])).toEqual([cand?.candidateSha]);
  });

  it("a failed gate goes to the Maintainer and to Tirion, and attempt 2 uses the same pull request", async () => {
    const s = setup("failed", "passed");
    const { store } = await start(s.h);
    const cand = store.candidates.list()[0];
    expect(cand?.state).toBe("ready_for_review");
    expect(cand?.attempt).toBe(2);
    expect(cand?.gateHistory.map((g) => g.status)).toEqual(["failed", "passed"]);

    expect(s.prompts.at(-1)).toContain("new_coverage");
    expect(s.prompts.at(-1)).toContain("typescript:S1854");
    expect(s.prompts[0]).not.toContain("new_coverage");
    const { previousFailures } = JSON.parse(s.h.repairCalls[1]?.evidencePacket ?? "{}") as { previousFailures: string[] };
    expect(previousFailures).toHaveLength(1);
    expect(previousFailures[0]).toMatch(/new_coverage[\s\S]*61\.0[\s\S]*80[\s\S]*typescript:S1854[\s\S]*src\/orders\.ts:3/);

    expect(new Set(s.pushed).size).toBe(2);
    expect(s.pushed[1]).toBe(cand?.candidateSha);
    expect(s.prs.size).toBe(1);
  });

  it("two failed gates go to a person", async () => {
    const { store } = await start(setup("failed", "failed").h);
    expect(store.candidates.list()[0]?.state).toBe("needs_human");
  });

  it("a gate without a result in time leaves the candidate at quality_pending", async () => {
    const { store } = await start(setup("pending").h);
    expect(store.candidates.list()[0]).toMatchObject({ state: "quality_pending", attempt: 1, gate: { status: "pending" } });
  });

  it("a refused publish gives an unavailable gate with the reason, and no gate check", async () => {
    const s = setup();
    s.h.deps.publish = async () => {
      throw new Error("the pull request is closed");
    };
    const { store } = await start(s.h);
    const cand = store.candidates.list()[0];
    expect(cand).toMatchObject({ state: "quality_pending", prUrl: null, gate: { status: "unavailable" } });
    expect(cand?.gate?.detail).toBe("not published: the pull request is closed");
    expect(s.checked).toEqual([]);
    expect(events(store, "pr.refused")).toHaveLength(1);
  });

  it("publishes nothing without ENCORE_PUBLISH=true", async () => {
    for (const env of [{}, { ENCORE_PUBLISH: "1" }]) {
      const s = setup("passed");
      const { store } = await start(s.h, env);
      expect(s.pushed).toEqual([]);
      expect(store.candidates.list()[0]?.prUrl).toBeNull();
    }
  });
});

describe("resuming while the gate is pending", () => {
  const stopped = async () => {
    const s = setup(new Error("the controller stopped during the poll"));
    await expect(start(s.h)).rejects.toThrow();
    expect(s.pushed).toHaveLength(1);
    return { s, runId: readdirSync(root)[0] ?? "" };
  };

  it("polls again for the same pull request and does not publish again", async () => {
    const { s, runId } = await stopped();
    const { store } = await resumeRun({ runId, deps: s.h.deps, runsRoot: root, env: ENV });
    expect(store.candidates.list()[0]?.state).toBe("ready_for_review");
    expect(s.pushed).toHaveLength(1);
    expect(s.checked).toHaveLength(2);
    expect(s.checked[1]).toEqual(s.checked[0]);
    expect(s.h.repairCalls).toHaveLength(1);
  });

  it("a publish without a recorded result runs again, for the same commit", async () => {
    const { s, runId } = await stopped();
    // What a kill during the publish leaves: the intent, and no result.
    const db = new DatabaseSync(join(root, runId, "state.sqlite"));
    const changed = db.prepare("UPDATE journal SET status='begun', result=NULL, digest=NULL WHERE operation='pr.publish'").run();
    db.close();
    expect(changed.changes).toBe(1);
    const { store } = await resumeRun({ runId, deps: s.h.deps, runsRoot: root, env: ENV });
    expect(store.candidates.list()[0]?.state).toBe("ready_for_review");
    expect(s.pushed).toHaveLength(2);
    expect(s.pushed[1]).toBe(s.pushed[0]);
    expect(s.prs.size).toBe(1);
  });
});

describe("the repair limit", () => {
  it("repairs one finding, gives it its second attempt, and leaves the others open", async () => {
    const s = setup("failed", "passed");
    const h = makeHarness();
    Object.assign(h.deps, { publish: s.h.deps.publish, gate: s.h.deps.gate });
    const { store, status } = await start(h, ENV, { maxRepairs: 1 });
    expect(status).toBe("completed");
    expect(store.findings.list().length).toBeGreaterThan(1);
    expect(store.candidates.list()).toHaveLength(1);
    expect(store.candidates.list()[0]).toMatchObject({ attempt: 2, state: "ready_for_review" });
    expect(s.prs.size).toBe(1);
    const skipped = events(store, "repair.skipped");
    expect(skipped).toHaveLength(store.findings.list().length - 1);
    expect(skipped[0]?.detail["reason"]).toContain("repair limit");
    expect(store.runs.get()?.limits.maxRepairs).toBe(1);
  });
});
