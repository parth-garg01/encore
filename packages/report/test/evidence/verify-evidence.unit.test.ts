// verify:evidence must accept a consistent run and reject every kind of tampering (PRD 10.1, T25).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compareVerifiedRepairs, verifyRun } from "../../../../scripts/evidence/checks.ts";
import type { VerifyOptions, VerifyResult } from "../../../../scripts/evidence/checks.ts";
import { loadRun } from "../../../../scripts/evidence/load.ts";
import { BASE_SHA, NOW, coverTracks, editDb, editRows, editText, writeSyntheticRun } from "./synthetic-run.ts";
import type { SyntheticOptions } from "./synthetic-run.ts";

const SLOW = 60_000;
const SCRIPT = fileURLToPath(new URL("../../../../scripts/verify-evidence.ts", import.meta.url));
// A synthetic run commits several hundred durable events.
// The synthetic runs are throwaway files, so waiting for the disk on every event only costs time.
vi.mock("node:fs", async (original) => ({ ...(await original<object>()), fsyncSync: () => {} }));
vi.setConfig({ testTimeout: SLOW, hookTimeout: SLOW });

let root = "";
let template = "";
let count = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "encore-verify-"));
  template = writeSyntheticRun(join(root, "template"));
}, SLOW);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A private copy of the good run; the directory name must stay the run ID. */
function copy(): string {
  const dir = join(root, `copy-${++count}`, "run_20261201T180000Z_abc123");
  cpSync(template, dir, { recursive: true });
  return dir;
}
const verify = (dir: string, opts: VerifyOptions = {}): VerifyResult => verifyRun(loadRun(dir), { now: NOW, ...opts });
const build = (opts: SyntheticOptions): string => writeSyntheticRun(join(root, `built-${++count}`), opts);
const failed = (r: VerifyResult): string[] => r.checks.filter((c) => c.problems.length > 0).map((c) => c.id);
const text = (r: VerifyResult): string => r.checks.flatMap((c) => [...c.problems, ...c.warnings]).join("\n");

/** Expect rejection by one named check, with a matching reason. */
function rejects(r: VerifyResult, check: string, reason: RegExp): void {
  expect(r.passed).toBe(false);
  expect(r.checks.find((c) => c.id === check)?.problems.join("\n") ?? "").toMatch(reason);
}

const caseDir = (dir: string, n = 0): string => join(dir, "cases", readdirSync(join(dir, "cases")).sort()[n] as string);

describe("a consistent overnight run", () => {
  it("passes, qualifies and leaves the run directory unchanged", () => {
    const dir = copy();
    const before = readdirSync(dir).sort();
    const r = verify(dir, { expect: "overnight" });
    expect(failed(r), text(r)).toEqual([]);
    expect(r).toMatchObject({ passed: true, qualifying: true, qualityStatus: "verified" });
    expect(r.elapsedMs).toBe(375 * 60_000);
    expect(r.maxWorkGapMs).toBeLessThan(15 * 60_000);
    expect(readdirSync(dir).sort()).toEqual(before);
  });

  it("warns, but passes, when manifest.json has no summary and the ticks have no monotonic value", () => {
    const r = verify(copy());
    expect(text(r)).toMatch(/manifest.json has no endedAt, elapsedMs, workload, interruptions/);
    expect(text(r)).toMatch(/no monotonic clock value/);
  });

  it("reports quality as unverified, without failing, when the gate is unavailable", () => {
    const r = verify(build({ gate: "unavailable" }), { expect: "overnight" });
    expect(r).toMatchObject({ passed: true, qualityStatus: "unverified" });
    expect(text(r)).toMatch(/quality is unverified/);
  });
});

describe("candidate replays", () => {
  const short = (opts: SyntheticOptions): VerifyResult => verify(build({ durationMin: 30, run: { profile: "smoke" }, ...opts }));

  it("accepts several passing replays in their own directories", () => {
    const r = short({ replays: [{ twin: false }, { dir: "case_extra_1" }, { dir: "case_extra_2" }] });
    expect(failed(r), text(r)).toEqual([]);
    expect(r.workload.candidateExecutions).toBe(6);
  });

  it.each([
    ["replay", { dir: "extra", replay: "fail" as const }],
    ["control", { dir: "extra", control: "fail" as const }],
  ])("rejects one failed extra %s", (kind, extra) => {
    rejects(short({ replays: [{}, extra] }), "repairs-and-quality", new RegExp(`extra/observation-${kind}-1.json has verdict fail`));
  });

  it("rejects a replay with the baseline SHA in an overnight run, and only warns otherwise", () => {
    const dir = build({ replaySha: "baseline" });
    const r = verify(dir);
    expect(failed(r), text(r)).toEqual([]);
    expect(text(r)).toMatch(/records the baseline SHA; only its source directory/);
    rejects(verify(dir, { expect: "overnight" }), "repairs-and-quality", /observation-replay-1.json records the baseline SHA, not the candidate/);
  });

  it("rejects replays that never include twin orders", () => {
    rejects(short({ replays: [{ twin: false }, { twin: false, dir: "extra" }] }), "repairs-and-quality", /no replay has two orders with the same/);
  });

  it("only warns about missing twin orders in a run from before the candidate SHA was recorded", () => {
    const r = short({ replays: [{ twin: false }], replaySha: "baseline" });
    expect(failed(r), text(r)).toEqual([]);
    expect(text(r)).toMatch(/no replay has two orders with the same/);
  });

  it("recounts the orders that a replay added to its case", () => {
    const dir = build({ durationMin: 30, run: { profile: "smoke" } });
    editRows(dir, "observations", (o) => {
      if (o.revision !== "candidate") return;
      const counts = o.counts as { orderId: string; orders: number }[];
      for (const n of counts) if (n.orderId === "A2") n.orders = 0;
      writeFileSync(join(dir, `repairs/cand_test_0001/replay/1/observation-${String(o.kind)}-1.json`), JSON.stringify(o));
    });
    coverTracks(dir);
    rejects(verify(dir), "cases", /verdict pass, but order A2 has 1\/0\/1/);
  });

  it("rejects a verification without a replay behind it", () => {
    const dir = copy();
    editRows(dir, "candidates", (x) => void (x.verification as object[]).unshift({ caseId: "case_test_0002", verdict: "pass" }));
    coverTracks(dir);
    rejects(verify(dir), "repairs-and-quality", /verification of case_test_0002 has no replay observation/);
  });
});

describe("differences that are warnings", () => {
  it("allows a clock step of a few milliseconds, but shows it", () => {
    const dir = copy();
    editRows(dir, "events", (e) => {
      if (e.action !== "control.passed") return;
      Object.assign(e, { at: new Date(Date.parse(String(e.at)) - 3).toISOString(), elapsedMs: Number(e.elapsedMs) - 3 });
    });
    coverTracks(dir);
    const r = verify(dir);
    expect(failed(r), text(r)).toEqual([]);
    expect(text(r)).toMatch(/3 ms earlier than the event before it \(clock step\)/);
  });

  it("accepts a report that counts a second-attempt repair, and warns about one that does not", () => {
    const dir = copy();
    editRows(dir, "candidates", (x) => {
      const [passed] = x.verification as object[];
      Object.assign(x, { verification: [{ ...passed, verdict: "fail" }, passed] });
    });
    coverTracks(dir);
    // The whole run verifies with either version of the report code.
    const r = verify(dir);
    expect(failed(r), text(r)).toEqual([]);
    const run = loadRun(dir);
    expect(compareVerifiedRepairs(run, 1)).toEqual({ problems: [], warnings: [] });
    expect(compareVerifiedRepairs(run, 0)).toMatchObject({ problems: [], warnings: [expect.stringMatching(/1 repair\(s\) that passed after/)] });
    expect(compareVerifiedRepairs(run, 2).problems).toEqual(["report total verifiedRepairs is 2, the records give 1"]);
  });

  it("does not accept a missing first-attempt repair as an old count", () => {
    expect(compareVerifiedRepairs(loadRun(copy()), 0).problems).toEqual(["report total verifiedRepairs is 0, the records give 1"]);
  });

  it("does not count a repair with a failed replay or a gate for another revision", () => {
    const failing = build({ durationMin: 30, run: { profile: "smoke" }, replays: [{}, { dir: "extra", replay: "fail" }] });
    expect(compareVerifiedRepairs(loadRun(failing), 1).problems).toHaveLength(1);
    const stale = copy();
    editRows(stale, "candidates", (x) => void Object.assign(x.gate as object, { revision: BASE_SHA }));
    expect(compareVerifiedRepairs(loadRun(stale), 1).problems).toHaveLength(1);
  });
});

describe("overnight rules", () => {
  it("rejects less than six hours", () => {
    rejects(verify(build({ durationMin: 355 })), "overnight", /lasted 355.0 min, less than 360/);
  });

  it("rejects a six-hour record whose agent work stopped early", () => {
    rejects(verify(build({ idle: [200, 999] })), "overnight", /agent work spans/);
  });

  it("does not count health ticks as work", () => {
    const dir = build({ idle: [100, 130] });
    const r = verify(dir);
    rejects(r, "overnight", /no agent work for .* min after .* \(limit 15.0 min\)/);
    // The ticks went on through the gap, so only the work rule can have found it.
    expect(text(r)).not.toMatch(/no health tick/);
  });

  it("does not count checkpoints or batch markers that fill a gap", () => {
    const dir = build({ idle: [100, 130] });
    editRows(dir, "events", (e) => {
      if (e.action === "health.tick") Object.assign(e, { actor: "controller", action: "checkpoint.saved" });
    });
    coverTracks(dir);
    rejects(verify(dir), "overnight", /no agent work for/);
  });

  it("rejects a suspended process", () => {
    rejects(verify(build({ silent: [100, 120] })), "overnight", /no health tick for 20.0 min/);
  });

  it("rejects a crash and resume inside the window", () => {
    rejects(verify(build({ resumeAtMin: 200 })), "overnight", /runner.resumed: a qualifying window runs without interruption/);
  });

  it("rejects a short run of another profile that is offered as the overnight run", () => {
    const r = verify(build({ run: { profile: "smoke" }, durationMin: 30 }), { expect: "overnight" });
    rejects(r, "overnight", /the profile is smoke/);
  });

  it("rejects an honest policy rehearsal of the overnight profile", () => {
    const r = verify(build({ run: { qualifying: false, modelProfile: "policy" }, decidedBy: "policy" }));
    rejects(r, "overnight", /not marked as qualifying/);
    expect(r.qualifying).toBe(false);
  });
});

describe("runs presented as qualifying", () => {
  it.each<[string, SyntheticOptions, RegExp]>([
    ["a policy model", { run: { modelProfile: "policy" } }, /model profile is policy/],
    ["policy decisions behind a real model name", { decidedBy: "policy" }, /policy decisions or fallbacks/],
    ["a fixture lab", { manifest: { lab: "fixture" } }, /lab is fixture/],
  ])("rejects %s", (_name, opts, reason) => {
    const r = verify(build({ durationMin: 30, ...opts, run: { profile: "smoke", ...opts.run } }));
    rejects(r, "qualifying", reason);
    expect(r.qualifying).toBe(false);
  });

  it("rejects a qualifying run that has a disqualification event", () => {
    const dir = copy();
    editRows(dir, "events", (e) => {
      if (e.action === "plan.proposed") Object.assign(e, { action: "run.disqualified", detail: { reason: "policy fallback", role: "scout" } });
    });
    coverTracks(dir);
    rejects(verify(dir), "qualifying", /disqualified the run/);
  });

  it("rejects one fallback among model decisions", () => {
    const dir = copy();
    let done = false;
    editRows(dir, "events", (e) => {
      if (done || e.action !== "control.passed") return;
      done = true;
      Object.assign(e, { action: "model.fallback", status: "failed" });
    });
    coverTracks(dir);
    rejects(verify(dir), "qualifying", /1 policy decisions or fallbacks/);
  });

  it("rejects fixture events", () => {
    const dir = copy();
    editRows(dir, "events", (e) => void Object.assign(e, { fixture: e.seq === 5 }));
    coverTracks(dir);
    rejects(verify(dir), "qualifying", /1 fixture events/);
  });

  it("accepts a policy run that does not claim to qualify", () => {
    const r = verify(build({ durationMin: 30, decidedBy: "policy", run: { profile: "smoke", qualifying: false, modelProfile: "policy" } }));
    expect(failed(r), text(r)).toEqual([]);
    expect(r.qualifying).toBe(false);
  });
});

describe("tampered evidence", () => {
  it.each<[string, (dir: string) => void, string, RegExp]>([
    [
      "an event removed from the log only",
      (d) => editText(join(d, "events.jsonl"), (t) => t.split("\n").toSpliced(10, 1).join("\n")),
      "event-log",
      /has \d+ events, the store has/,
    ],
    [
      "an edited event in the log",
      (d) => editText(join(d, "events.jsonl"), (t) => t.replace('"verdict":"fail"', '"verdict":"pass"')),
      "event-log",
      /line \d+ differs/,
    ],
    [
      "an event removed everywhere",
      (d) => {
        editRows(d, "events", (e) => (e.seq === 20 ? false : undefined));
        coverTracks(d);
      },
      "event-log",
      /sequence gap/,
    ],
    [
      "events out of time order",
      (d) => {
        editRows(d, "events", (e) => {
          if (e.seq === 50) Object.assign(e, { at: "2026-12-01T18:00:01.000Z", elapsedMs: 1000 });
        });
        coverTracks(d);
      },
      "time",
      /event 50 is earlier/,
    ],
    [
      "elapsed time that does not match the timestamps",
      (d) => {
        editRows(d, "events", (e) => void (e.seq === 50 && Object.assign(e, { elapsedMs: 9 })));
        coverTracks(d);
      },
      "time",
      /event 50 has elapsedMs 9/,
    ],
    [
      "a stretched end time",
      (d) => {
        editRows(d, "run", (r) => void Object.assign(r, { endedAt: "2026-12-02T02:00:00.000Z" }));
        coverTracks(d);
      },
      "time",
      /run.completed is at/,
    ],
    ["another run ID", (d) => editText(join(d, "manifest.json"), (t) => t.replace("abc123", "abc999")), "identity", /manifest.json runId/],
    [
      "another source revision",
      (d) => editText(join(d, "manifest.json"), (t) => t.replace(BASE_SHA, "d".repeat(40))),
      "identity",
      /manifest.json sourceSha/,
    ],
    [
      "a changed configuration",
      (d) => {
        editRows(d, "run", (r) => void Object.assign(r, { seed: 43 }));
        coverTracks(d);
      },
      "identity",
      /configDigest/,
    ],
    [
      "a deleted case",
      (d) => {
        editDb(d, (db) => db.exec("DELETE FROM cases WHERE ordinal=3"));
        coverTracks(d);
      },
      "identity",
      /unknown case|not a case of this run/,
    ],
    [
      "a failure rewritten as a pass",
      (d) => {
        editRows(d, "observations", (o) => {
          if (o.verdict !== "fail") return;
          Object.assign(o, { verdict: "pass" });
          writeFileSync(join(d, "cases", String(o.caseId), `observation-exercise-${String(o.attempt)}.json`), JSON.stringify(o));
        });
        coverTracks(d);
      },
      "cases",
      /verdict pass with 1 violated invariants/,
    ],
    [
      "a pass whose counts show two charges",
      (d) => {
        editRows(d, "observations", (o) => {
          if (o.kind !== "exercise" || o.verdict !== "pass") return;
          for (const n of o.counts as { successfulCharges: number }[]) n.successfulCharges = 2;
          writeFileSync(join(d, "cases", String(o.caseId), "observation-exercise-1.json"), JSON.stringify(o));
        });
        coverTracks(d);
      },
      "cases",
      /verdict pass, but order A has 2\/1\/1/,
    ],
    [
      "copied evidence",
      (d) => {
        let charges: unknown = null;
        editRows(d, "observations", (o) => {
          const ids = o.persistedRowIds as { charges: unknown };
          charges ??= ids.charges;
          ids.charges = charges;
        });
        coverTracks(d);
      },
      "cases",
      /charge ch_\d+ appears in/,
    ],
    ["a changed artifact", (d) => editText(join(caseDir(d), "exec/exercise-1/rows.json"), (t) => t.replace("50000", "50001")), "hashes", /rows.json has changed/],
    [
      "a stored row ID that only looks right as text",
      (d) => editText(join(caseDir(d), "exec/exercise-1/rows.json"), (t) => t.replace(/"id": ("ch_[^"]*")/, '"id": [$1]')),
      "hashes",
      /charges do not match the stored rows/,
    ],
    ["a deleted artifact", (d) => unlinkSync(join(caseDir(d), "logs/exercise-1-worker-1.log")), "hashes", /is missing or outside/],
    [
      "a changed observation file",
      (d) => editText(join(caseDir(d), "observation-exercise-1.json"), (t) => t.replace('"elapsedMs": 2500', '"elapsedMs": 1')),
      "hashes",
      /differs from the store/,
    ],
    ["a changed patch", (d) => editText(join(d, "repairs/cand_test_0001/patch.diff"), (t) => `${t}+x\n`), "hashes", /patch does not match its digest/],
    ["a changed checkpoint", (d) => editText(join(d, "checkpoints/gen-1.json"), (t) => t.replace("raw model", "other")), "hashes", /checkpoint 1/],
    [
      "a changed operation result",
      (d) => editDb(d, (db) => db.exec("UPDATE journal SET result='{}' WHERE rowid=1")),
      "hashes",
      /does not match its digest/,
    ],
    ["missing evidence behind a finding", (d) => unlinkSync(join(caseDir(d), "evidence.json")), "references", /which is missing or outside/],
    [
      "evidence that points outside the run",
      (d) => {
        const target = join(d, "..", "outside.json");
        writeFileSync(target, "{}");
        const link = join(caseDir(d), "evidence.json");
        unlinkSync(link);
        symlinkSync(target, link);
      },
      "references",
      /outside the run/,
    ],
    [
      "a quality result of another revision",
      (d) => {
        editRows(d, "candidates", (x) => void Object.assign(x.gate as object, { revision: BASE_SHA }));
        coverTracks(d);
      },
      "repairs-and-quality",
      /passed gate is for a+, the candidate is c+/,
    ],
    [
      "a repair marked ready without a quality result",
      (d) => {
        editRows(d, "candidates", (x) => void Object.assign(x.gate as object, { status: "unavailable" }));
        coverTracks(d);
      },
      "repairs-and-quality",
      /ready for review without a quality result/,
    ],
    [
      "a replay of the baseline offered as the candidate",
      (d) => {
        const dir = join(d, "repairs/cand_test_0001/replay/1");
        editText(join(dir, "observation-replay-1.json"), (t) => t.replace("c".repeat(40), BASE_SHA));
        editText(join(dir, "exec/replay-1/dataset.json"), (t) => t.replace(/runs\/.*-a1\//, ""));
      },
      "repairs-and-quality",
      /ran the baseline source, not the candidate/,
    ],
    ["a changed total in report.json", (d) => editText(join(d, "report.json"), (t) => t.replace(/"casesPassed": \d+/, '"casesPassed": 99')), "report", /report.json is not/],
    ["a changed headline in report.md only", (d) => editText(join(d, "report.md"), (t) => t.replace("distinct defect", "minor defect")), "report", /report.md is not/],
    [
      "a hidden failure in the report totals",
      (d) => {
        editDb(d, (db) => db.exec("DELETE FROM observations WHERE kind='exercise' AND attempt=3"));
        coverTracks(d);
      },
      "report",
      /report total failedAttempts/,
    ],
    [
      "a manifest summary that disagrees",
      (d) => editText(join(d, "manifest.json"), (t) => t.replace("{", '{\n  "elapsedMs": 99,\n  "workload": { "cases": 500 },')),
      "manifest-summary",
      /elapsedMs is 99[\s\S]*workload.cases is 500/,
    ],
  ])("rejects %s", (_name, tamper, check, reason) => {
    const dir = copy();
    tamper(dir);
    rejects(verify(dir), check, reason);
  });

  it("rejects a wall clock that moved while the monotonic clock did not", () => {
    const steady = verify(build({ durationMin: 60, monotonic: (t) => t + 1234 }));
    expect(steady.checks.find((c) => c.id === "time")).toMatchObject({ problems: [], warnings: [] });
    const bent = verify(build({ durationMin: 60, monotonic: (t) => (t > 30 * 60_000 ? t - 20 * 60_000 : t) }));
    rejects(bent, "time", /wall clock moved 60000 ms, the monotonic clock -1140000 ms/);
  });

  it("rejects a run that is still going", () => {
    const dir = copy();
    editRows(dir, "run", (r) => void Object.assign(r, { status: "running", endedAt: null }));
    coverTracks(dir);
    const r = verify(dir);
    rejects(r, "event-log", /run status is running/);
    rejects(r, "report", /partial/);
  });
});

describe("recovery drill", () => {
  function drillRun(): string {
    const dir = build({ durationMin: 45, resumeAtMin: 25, decidedBy: "policy", run: { profile: "drill", qualifying: false, modelProfile: "policy" } });
    const { snapshot, journal } = loadRun(dir);
    const state = {
      cases: snapshot.cases.map(({ caseId, phase }) => ({ caseId, phase })),
      journal: journal.map(({ key, operation, status, beginCount, digest }) => ({ key, operation, status, beginCount, digest })),
    };
    writeFileSync(
      join(dir, "drill.json"),
      JSON.stringify({ runId: snapshot.run.runId, passed: true, before: state, after: state, assertions: [{ name: "resume", pass: true, detail: "" }] }),
    );
    return dir;
  }

  it("accepts a drill whose completed operations were reused", () => {
    const r = verify(drillRun(), { expect: "recovery" });
    expect(failed(r), text(r)).toEqual([]);
  });

  it("rejects repeated work even when drill.json says passed", () => {
    const dir = drillRun();
    editDb(dir, (db) => db.exec("UPDATE journal SET begin_count=2 WHERE rowid=1"));
    rejects(verify(dir, { expect: "recovery" }), "recovery-drill", /was repeated/);
  });

  it("rejects a run without a drill and a drill that failed", () => {
    rejects(verify(copy(), { expect: "recovery" }), "recovery-drill", /drill.json is missing/);
    const dir = drillRun();
    editText(join(dir, "drill.json"), (t) => t.replace('"passed":true', '"passed":false'));
    rejects(verify(dir), "recovery-drill", /did not pass/);
  });
});

describe("command line", () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

  it("exits 0 for good evidence, 1 for rejected evidence and 2 when it cannot check", () => {
    const good = cli("--run", "latest", "--runs-dir", join(root, "template"), "--expect", "overnight", "--json");
    expect(good.status, good.stderr).toBe(0);
    expect(JSON.parse(good.stdout)).toMatchObject({ passed: true, qualifying: true });
    const bad = copy();
    editText(join(bad, "report.md"), (t) => `${t}\nextra\n`);
    expect(cli("--run", "latest", "--runs-dir", join(bad, "..")).status).toBe(1);
    expect(cli("--run", "run_missing_1", "--runs-dir", root).status).toBe(2);
    expect(cli("--run", "../../etc", "--runs-dir", root).status).toBe(2);
    expect(cli().status).toBe(2);
    expect(readFileSync(join(bad, "report.md"), "utf8")).toContain("extra");
  });
});
