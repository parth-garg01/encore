// FIXTURE: a real controller process killed in the middle of the candidate replays and resumed.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cli, environment, readStore, startCli } from "./helpers/recovery.ts";

const root = mkdtempSync(join(tmpdir(), "encore-replay-kill-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const list = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);

/** Every replay case directory of the run. */
function replayDirs(runDir: string): string[] {
  return list(join(runDir, "repairs")).flatMap((candidateId) => {
    const replay = join(runDir, "repairs", candidateId, "replay");
    return list(replay).flatMap((attempt) => list(join(replay, attempt)).map((label) => join(replay, attempt, label)));
  });
}

/** `<directory> <kind>` of every execution that had written its observation. */
function finished(runDir: string): string[] {
  return replayDirs(runDir).flatMap((dir) =>
    list(dir).flatMap((name) => {
      const kind = /^observation-(replay|control)-\d+\.json$/.exec(name)?.[1];
      return kind ? [`${dir} ${kind}`] : [];
    }),
  );
}

function executed(runDir: string): string[] {
  return replayDirs(runDir).flatMap((dir) => {
    const path = join(dir, "executions.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => `${dir} ${(JSON.parse(line) as { kind: string }).kind}`);
  });
}

describe("kill during the candidate replays", () => {
  it("resumes without running a completed replay again or repeating a verification entry", async () => {
    const env = environment(root);
    const child = startCli(["run", "--profile", "drill", "--seed", "7", "--lab", "fixture", "--json"], env);
    let runDir = "";
    for (;;) {
      const lines = child.stdout().split("\n");
      if (runDir === "" && lines.length > 1) runDir = join(root, (JSON.parse(lines[0] ?? "") as { runId: string }).runId);
      if (runDir !== "" && finished(runDir).length >= 2) break;
      if (!child.isRunning()) throw new Error(`the run ended before two replays: ${(await child.done).stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    child.proc.kill("SIGKILL");
    await child.done;
    const done = finished(runDir);

    const resumed = await cli(["resume", "--run", runDir.slice(root.length + 1)], env);
    expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);

    const after = executed(runDir);
    for (const entry of done)
      expect(
        after.filter((e) => e === entry),
        entry,
      ).toHaveLength(1);
    readStore(runDir, (store) => {
      expect(store.runs.get()?.status).toBe("completed");
      for (const cand of store.candidates.list()) {
        const labels = list(join(runDir, "repairs", cand.candidateId, "replay", "1"));
        expect(cand.verification).toHaveLength(labels.length);
        expect(cand.verification.every((v) => v.attempt === 1 && v.verdict === "pass")).toBe(true);
      }
    });
  });
});
