// FIXTURE: development/test only, never qualifying.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiRunResponse, ReportRecord } from "@encore/contracts";
import { openRunStore } from "@encore/state";
import { EXIT } from "../src/cli.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
// In the runtime branch @encore/lab and @encore/repair are stubs. After integration they are real, and the
// "not available in this build" path can no longer be observed through the CLI, so those checks are skipped then.
const labModule = (await import("@encore/lab")) as Record<string, unknown>;
const repairModule = (await import("@encore/repair")) as Record<string, unknown>;
const labIsStub = typeof labModule["createCheckoutLab"] !== "function";
const repairIsStub = typeof repairModule["runRepair"] !== "function";
const COMMANDS = ["doctor", "lab up", "lab down", "run", "status", "replay", "resume", "drill", "dashboard", "report"];

let tmp = "";
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "encore-cli-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** The parent environment without any ENCORE_ setting, then the policy model and a temporary runs directory. */
function environment(runs: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("ENCORE_")) env[name] = value;
  return { ...env, ENCORE_RUNS_DIR: join(tmp, runs), ENCORE_MODEL: "policy", ...extra };
}

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

function cli(args: string[], env: NodeJS.ProcessEnv = environment("empty")): Promise<Result> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, timeout: 90_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

const lines = (stdout: string): unknown[] =>
  stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);

const runDirs = (runs: string): string[] => (existsSync(join(tmp, runs)) ? readdirSync(join(tmp, runs)) : []);

// Each test starts many CLI processes, most of a second each and slower while the other test files run.
describe("cli usage", { timeout: 30_000 }, () => {
  it("prints help with the exit codes, only for implemented commands", async () => {
    const top = await cli(["--help"]);
    expect(top.code).toBe(EXIT.ok);
    expect(top.stdout).toContain("Exit codes:");
    for (const code of Object.values(EXIT)) expect(top.stdout).toMatch(new RegExp(`^  ${code}  \\S`, "m"));
    for (const name of COMMANDS) expect(top.stdout).toContain(name);
  });

  it("has --help on every command", async () => {
    const results = await Promise.all(COMMANDS.map((name) => cli([...name.split(" "), "--help"])));
    for (const [i, result] of results.entries()) {
      expect(result.code, COMMANDS[i]).toBe(EXIT.ok);
      expect(result.stdout, COMMANDS[i]).toContain(`Usage: encore ${COMMANDS[i]}`);
      expect(result.stdout, COMMANDS[i]).toContain("Exit codes:");
    }
  });

  it("exits 2 on usage and configuration errors", async () => {
    const cases: [string[], NodeJS.ProcessEnv?][] = [
      [[]],
      [["nonsense"]],
      [["drill", "--kill-after", "nonsense"]],
      [["drill", "--kill-after", "pr-create"]],
      [["lab", "sideways"]],
      [["run", "--profile", "nope"]],
      [["run", "--bogus"]],
      [["run", "extra"]],
      [["run", "--seed", "abc"]],
      [["run", "--seed"]],
      [["run", "--duration", "soon", "--dry-run", "--lab", "fixture"]],
      [["run", "--dry-run", "--lab", "fixture", "--manifest", join(tmp, "no-manifest.json")]],
      [["run", "--dry-run", "--lab", "fixture"], environment("empty", { ENCORE_MODEL: "not a model" })],
      [["replay"]],
      [["resume"]],
      [["report", "--formats", "pdf"]],
      [["dashboard", "--port", "70000"]],
    ];
    const results = await Promise.all(cases.map(([args, env]) => cli(args, env)));
    for (const [i, result] of results.entries()) expect(result.code, `${cases[i]?.[0].join(" ")}: ${result.stderr}`).toBe(EXIT.usage);
    expect(runDirs("empty")).toEqual([]);
  });

  it("plans a dry run without creating anything", async () => {
    const result = await cli(["run", "--dry-run", "--lab", "fixture", "--seed", "7", "--max-repairs", "1", "--json"], environment("dry"));
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(lines(result.stdout)[0]).toMatchObject({
      dryRun: true,
      profile: "smoke",
      seed: 7,
      lab: "fixture",
      model: "policy",
      limits: { maxRepairs: 1 },
    });
    expect(runDirs("dry")).toEqual([]);
  });

  it.skipIf(!labIsStub)("refuses the real lab when this build has none, and creates nothing", async () => {
    for (const args of [["run"], ["run", "--lab", "real"], ["lab", "up"]]) {
      const result = await cli(args, environment("real"));
      expect(result.code, args.join(" ")).toBe(EXIT.capability);
      expect(result.stderr).toContain("lab is not available in this build");
      expect(result.stdout).toBe("");
    }
    expect(runDirs("real")).toEqual([]);
  });

  it("exits 6 for runs that do not exist", async () => {
    for (const args of [
      ["resume", "--run", "run_unknown_0000"],
      ["status"],
      ["status", "--run", "run_unknown_0000"],
      ["status", "--run", "../etc"],
      ["report", "--run", "run_unknown_0000"],
      ["replay", "--run", "run_unknown_0000", "--case", "case_unknown_0000"],
      ["dashboard", "--run", "run_unknown_0000"],
    ]) {
      expect((await cli(args)).code, args.join(" ")).toBe(EXIT.notFound);
    }
  });

  it("reports capabilities and environment presence, never values", async () => {
    const sentinel = "dummy-value-that-must-not-be-printed";
    const env = environment("doctor", { ANTHROPIC_API_KEY: sentinel, SONAR_TOKEN: sentinel, ENCORE_TIRION_BIN: sentinel });
    for (const args of [["doctor", "--json"], ["doctor"]]) {
      const result = await cli(args, env);
      expect(result.code, result.stderr).toBe(EXIT.ok);
      expect(`${result.stdout}${result.stderr}`).not.toContain(sentinel);
    }
    const report = lines((await cli(["doctor", "--json"], env)).stdout)[0] as {
      capabilities: { name: string; status: string }[];
      environment: Record<string, string>;
    };
    const status = Object.fromEntries(report.capabilities.map((c) => [c.name, c.status]));
    expect(status).toMatchObject({ node: "ready", sqlite: "ready", omega: "ready" });
    if (labIsStub) expect(status["lab"]).toBe("unavailable");
    if (repairIsStub) expect(status["repair"]).toBe("unavailable");
    for (const name of ["model", "claude", "api-keys", "report", "postgres", "redis", "tirion", "sonar", "publish", "web"]) {
      expect(status[name], name).toBeDefined();
    }
    expect(report.environment["SONAR_TOKEN"]).toBe("set");
    expect(report.environment["ENCORE_PG_BIN"]).toBe("not set");
  });
});

describe("cli with a fixture run", { timeout: 30_000 }, () => {
  const env = (): NodeJS.ProcessEnv => environment("fixture");
  let runId = "";
  let runDir = "";

  beforeAll(async () => {
    const result = await cli(["run", "--profile", "smoke", "--seed", "42", "--lab", "fixture", "--json"], env());
    expect(result.code, result.stderr).toBe(EXIT.ok);
    const output = lines(result.stdout) as { runId: string; status?: string }[];
    runId = output[0]?.runId ?? "";
    expect(Object.keys(output[0] ?? {})).toEqual(["runId"]);
    expect(output.at(-1)).toMatchObject({ runId, status: "completed" });
    runDir = join(tmp, "fixture", runId);
  }, 120_000);

  const status = async (): Promise<ApiRunResponse> => {
    const result = await cli(["status", "--run", "latest", "--json"], env());
    expect(result.code, result.stderr).toBe(EXIT.ok);
    return lines(result.stdout)[0] as ApiRunResponse;
  };

  it("shows the completed, non-qualifying run", async () => {
    const view = await status();
    expect(view.run).toMatchObject({ runId, status: "completed", profile: "smoke", qualifying: false });
    expect(view.cases).toHaveLength(3);
    const text = await cli(["status"], env());
    expect(text.code).toBe(EXIT.ok);
    for (const part of [
      `run ${runId}`,
      "status completed",
      "qualifying no",
      "cases 3",
      "last event #",
      "lease released",
      "labExecutions=",
    ]) {
      expect(text.stdout).toContain(part);
    }
  });

  it("rebuilds the report from the snapshot with identical totals", async () => {
    const read = (): ReportRecord => JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")) as ReportRecord;
    const before = read();
    rmSync(join(runDir, "report.json"));
    rmSync(join(runDir, "report.md"));
    rmSync(join(runDir, "report.html"));
    const result = await cli(["report", "--run", runId, "--formats", "md,json"], env());
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(read().totals).toEqual(before.totals);
    expect(readFileSync(join(runDir, "report.md"), "utf8")).toContain("FIXTURE");
    expect(existsSync(join(runDir, "report.html"))).toBe(false);
  });

  it("replays a reproduced case on the baseline and on the candidate", async () => {
    const view = await status();
    const caseId = view.cases.find((c) => c.phase === "reproduced")?.caseId ?? "";
    const replay = async (revision: string): Promise<{ verdict: string; counts: { orderId: string; charges: number }[] }> => {
      const result = await cli(["replay", "--run", "latest", "--case", caseId, "--revision", revision, "--json"], env());
      expect(result.code, result.stderr).toBe(EXIT.ok);
      return lines(result.stdout)[0] as { verdict: string; counts: { orderId: string; charges: number }[] };
    };
    // The repair's own replays share the repair attempt number, so only the replays made here are compared.
    const replayAttempts = (): number[] => {
      const store = openRunStore(runDir, { readOnly: true });
      const attempts = store.observations
        .list(caseId)
        .filter((o) => o.kind === "replay")
        .map((o) => o.attempt);
      store.close();
      return attempts;
    };
    const earlier = replayAttempts();
    const baseline = await replay("baseline");
    expect(baseline.verdict).toBe("fail");
    expect(baseline.counts.find((c) => c.orderId === "A")?.charges).toBe(2);
    const candidate = await replay("candidate");
    expect(candidate.verdict).toBe("pass");
    expect(candidate.counts.find((c) => c.orderId === "A")?.charges).toBe(1);

    const text = await cli(["replay", "--case", caseId], env());
    expect(text.stdout).toContain("verdict fail");
    expect(text.stdout).toContain("order A: charges=2");

    // Each replay is stored under its own fresh attempt.
    const made = replayAttempts().slice(earlier.length);
    expect(made).toHaveLength(3);
    expect(new Set([...made, ...earlier]).size).toBe(made.length + new Set(earlier).size);
  });

  it("records the candidate SHA on a candidate replay and refuses a candidate with no commit", async () => {
    const view = await status();
    const caseId = view.cases.find((c) => c.phase === "reproduced")?.caseId ?? "";
    const args = ["replay", "--run", runId, "--case", caseId, "--revision", "candidate"];
    const read = () => {
      const store = openRunStore(runDir, { readOnly: true });
      const finding = store.findings.list().find((f) => f.reproductionCaseIds.includes(caseId));
      const candidate = store.candidates.list(finding?.findingId).at(-1);
      const observations = store.observations.list(caseId);
      const baseSha = store.runs.get()?.baseSha;
      store.close();
      if (!candidate) throw new Error("no candidate");
      return { candidate, observations, baseSha };
    };

    expect((await cli(args, env())).code).toBe(EXIT.ok);
    const { candidate, observations, baseSha } = read();
    const latest = observations.filter((o) => o.kind === "replay" && o.revision === "candidate").sort((a, b) => b.attempt - a.attempt)[0];
    expect(candidate.candidateSha).not.toBe(baseSha);
    expect(latest?.sourceSha).toBe(candidate.candidateSha);

    const put = (next: typeof candidate): void => {
      const store = openRunStore(runDir);
      store.lease.acquire({ owner: "cli-test", ttlMs: 60_000 });
      store.candidates.put(next);
      store.lease.release();
      store.close();
    };
    put({ ...candidate, candidateSha: null });
    try {
      const refused = await cli(args, env());
      expect(refused.code).toBe(EXIT.refused);
      expect(refused.stderr).toContain("candidate has no commit to replay");
      const after = read();
      expect(after.observations).toHaveLength(observations.length);
      expect(after.candidate.state).toBe("needs_human");
    } finally {
      put(candidate);
    }
  });

  it("exits 6 for an unknown case and 4 while another controller holds the lease", async () => {
    expect((await cli(["replay", "--case", "case_unknown_0000"], env())).code).toBe(EXIT.notFound);
    expect((await cli(["replay", "--case", "nonsense"], env())).code).toBe(EXIT.notFound);
    const caseId = (await status()).cases[0]?.caseId ?? "";
    const store = openRunStore(runDir);
    store.lease.acquire({ owner: "cli-test", ttlMs: 60_000 });
    try {
      expect((await cli(["replay", "--case", caseId], env())).code).toBe(EXIT.leaseHeld);
      expect((await cli(["resume", "--run", runId], env())).code).toBe(EXIT.leaseHeld);
    } finally {
      store.lease.release();
      store.close();
    }
  });

  it("resumes a completed run without new work and takes its lab down", async () => {
    const before = await status();
    const resumed = await cli(["resume", "--run", runId, "--json"], env());
    expect(resumed.code, resumed.stderr).toBe(EXIT.ok);
    expect(lines(resumed.stdout).at(-1)).toMatchObject({ runId, status: "completed" });
    expect((await status()).cases).toEqual(before.cases);
    expect((await cli(["lab", "down", "--run", runId], env())).code).toBe(EXIT.ok);
  });

  it("serves the dashboard on loopback until interrupted", async () => {
    const child = spawn(process.execPath, [CLI, "dashboard", "--run", "latest", "--port", "0"], {
      env: env(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
      const url = await new Promise<string>((done, fail) => {
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("\n")) done(out.split("\n")[0] ?? "");
        });
        child.once("exit", () => fail(new Error("dashboard exited early")));
      });
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      const res = await fetch(`${url}api/runs/${runId}`);
      expect(res.status).toBe(200);
      child.kill("SIGINT");
      expect(await exited).toBe(EXIT.ok);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
