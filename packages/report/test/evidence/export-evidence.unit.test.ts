// The public subset must hold only allowlisted data and must not be written at all when the scan finds something private.
// Every credential below is made up for the test.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@encore/contracts";
import { ExportRefused, SYNTHETIC_RECIPIENT, checkExport, exportRun } from "../../../../scripts/evidence/export.ts";
import { loadRun } from "../../../../scripts/evidence/load.ts";
import { localPrivateTerms, scanFile } from "../../../../scripts/evidence/scan.ts";
import type { PrivateTerms } from "../../../../scripts/evidence/scan.ts";
import { HOME, NOW, coverTracks, editRows, editText, writeSyntheticRun } from "./synthetic-run.ts";

const SLOW = 60_000;
// The synthetic runs are throwaway files, so waiting for the disk on every event only costs time.
vi.mock("node:fs", async (original) => ({ ...(await original<object>()), fsyncSync: () => {} }));
vi.setConfig({ testTimeout: SLOW, hookTimeout: SLOW });

const SCRIPT = fileURLToPath(new URL("../../../../scripts/export-evidence.ts", import.meta.url));
const TERMS: PrivateTerms = { identity: ["janedoe", "Jane Doe", "janes-laptop"], secrets: ["correct-horse-battery"] };
const GITHUB_TOKEN = `ghp_${"a1B2".repeat(9)}`;
let root = "";
let template = "";
let count = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "encore-export-"));
  template = writeSyntheticRun(join(root, "template"));
}, SLOW);
afterAll(() => rmSync(root, { recursive: true, force: true }));

function copy(): string {
  const dir = join(root, `copy-${++count}`, "run_20261201T180000Z_abc123");
  cpSync(template, dir, { recursive: true });
  return dir;
}
const out = (): string => join(root, `out-${++count}`, "overnight");
const run = (dir: string, outDir: string) => exportRun(loadRun(dir), { kind: "overnight", outDir, terms: TERMS, now: NOW });
const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1));

/** Expect a refusal that leaves neither the output nor a staging directory behind. */
function refused(dir: string, rule: RegExp): void {
  const outDir = out();
  let error: unknown = null;
  try {
    run(dir, outDir);
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(ExportRefused);
  const { message, hits } = error as ExportRefused;
  expect([message, ...hits.map((h) => h.rule)].join("\n")).toMatch(rule);
  expect(existsSync(outDir)).toBe(false);
  const parent = join(outDir, "..");
  expect(existsSync(parent) ? readdirSync(parent) : []).toEqual([]);
}

describe("exported subset", () => {
  it("holds the reviewable evidence with matching digests and nothing private", () => {
    const outDir = out();
    const r = run(copy(), outDir);
    expect(r.verification.passed).toBe(true);
    const names = files(outDir);
    for (const need of ["events.jsonl", "manifest.json", "report.json", "report.md", "report.html", "digests.json", "SHA256SUMS"])
      expect(names).toContain(need);
    expect(names).toContain("cases/case_test_0000/observation-exercise-1.json");
    expect(names).toContain("cases/case_test_0000/rows-exercise-1.json");
    expect(names).toContain("repairs/cand_test_0001/patch.diff");
    expect(names.filter((n) => /sqlite|checkpoint|tirion|\.log$|dataset|request|plan\.json|drill/.test(n))).toEqual([]);

    const all = names.map((n) => readFileSync(join(outDir, n), "utf8")).join("\n");
    for (const secret of [HOME, "janedoe", "sess_private", "raw model text", "workerPid", "@example.test", "manifestPath", "pids="])
      expect(all).not.toContain(secret);
    // Replaced, not dropped, so that a reader can see that something was there.
    expect(all).toContain("Edited [local-path]");

    const digests = JSON.parse(readFileSync(join(outDir, "digests.json"), "utf8")) as { files: { path: string; sha256: string }[] };
    expect(digests.files.map((f) => f.path).sort()).toEqual(names.filter((n) => n !== "digests.json" && n !== "SHA256SUMS").sort());
    for (const f of digests.files) expect(sha256(readFileSync(join(outDir, f.path)))).toBe(`sha256:${f.sha256}`);
    expect(checkExport(outDir, TERMS)).toEqual([]);
  });

  it("keeps totals, event sequence and patch digest usable", () => {
    const outDir = out();
    const dir = copy();
    run(dir, outDir);
    const report = (base: string) =>
      JSON.parse(readFileSync(join(base, "report.json"), "utf8")) as { totals: unknown; candidates: { patchHash: string }[]; evidence: { path: string }[] };
    expect(report(outDir).totals).toEqual(report(dir).totals);
    expect(sha256(readFileSync(join(outDir, "repairs/cand_test_0001/patch.diff")))).toBe(report(outDir).candidates[0]?.patchHash);
    for (const e of report(outDir).evidence) expect(existsSync(join(outDir, e.path)), e.path).toBe(true);
    const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).toMatchObject({ elapsedMs: 375 * 60_000, interruptions: { controllerCrashes: 0 } });
  });

  it("drops event details that are not on the allowlist", () => {
    const dir = copy();
    editRows(dir, "events", (e) => void Object.assign(e.detail as object, { newInternalField: "private-by-default" }));
    coverTracks(dir);
    const outDir = out();
    run(dir, outDir);
    expect(readFileSync(join(outDir, "events.jsonl"), "utf8")).not.toContain("newInternalField");
  });
});

describe("planted secrets stop the export", () => {
  it.each<[string, string, RegExp]>([
    ["a GitHub token", `use ${GITHUB_TOKEN} here`, /GitHub token/],
    ["an API key", "key sk-ant-api03-abcdefghijklmnop1234", /API key/],
    ["an assignment", "retry with password=hunter2hunter2", /secret assignment/],
    ["a database URL", "postgres://admin:pa55@db/x", /credentials in a URL/],
    ["an email", "ask jane.doe@corp.example.com", /email address/],
    ["a user name", "run by janedoe last night", /user, host or Git identity/],
    ["a full name", "reviewed by Jane Doe", /user, host or Git identity/],
    ["a known local credential", "saw correct-horse-battery in the log", /value of a local credential/],
  ])("in a case reason: %s", (_name, planted, rule) => {
    const dir = copy();
    editRows(dir, "cases", (c) => void Object.assign(c, { reason: planted }));
    coverTracks(dir);
    refused(dir, rule);
  });

  it.each<[string, string, RegExp]>([
    ["a home path", `+// see ${HOME}/notes\n`, /home or temporary path/],
    ["a token", `+const t = "${GITHUB_TOKEN}";\n`, /GitHub token/],
    ["a real email", "+// jane@corp.example.com\n", /email address/],
  ])("in a patch: %s", (_name, patchExtra, rule) => {
    refused(writeSyntheticRun(join(root, `patch-${++count}`), { patchExtra }), rule);
  });

  it("accepts a patch that uses a reserved test address", () => {
    const dir = writeSyntheticRun(join(root, `patch-${++count}`), { patchExtra: '+const recipient = "cust_001@example.test";\n' });
    const outDir = out();
    run(dir, outDir);
    expect(readFileSync(join(outDir, "repairs/cand_test_0001/patch.diff"), "utf8")).toContain("cust_001@example.test");
  });

  it("names the rule and place, but does not repeat the secret", () => {
    const hits = scanFile("events.jsonl", Buffer.from(`ok\n{"a":"${GITHUB_TOKEN}"}\n`), TERMS);
    expect(hits).toEqual([{ file: "events.jsonl", line: 2, rule: "GitHub token" }]);
  });
});

describe("generic machine accounts", () => {
  const account = { user: "", home: "" };
  beforeEach(() => {
    vi.spyOn(os, "userInfo").mockImplementation(() => ({ username: account.user }) as ReturnType<typeof os.userInfo>);
    vi.spyOn(os, "homedir").mockImplementation(() => account.home);
    syncBuiltinESMExports();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });
  const rules = (text: string, extra: string[] = []): string[] =>
    scanFile("report.md", Buffer.from(text), localPrivateTerms({}, [], extra)).map((h) => h.rule);

  it("a CI account name does not stop a clean export, but its home path does", () => {
    Object.assign(account, { user: "runner", home: "/home/runner" });
    expect(rules("The runner resumed the run.")).toEqual([]);
    expect(rules("log at /home/runner/x")).toContain("home or temporary path");
    const terms = localPrivateTerms({}, []);
    expect(() => exportRun(loadRun(copy()), { kind: "overnight", outDir: out(), terms, now: NOW })).not.toThrow();
  });

  it("a real account name still stops it, and so does a generic word from the lease host", () => {
    Object.assign(account, { user: "janedoe", home: "/home/jdoe-home" });
    expect(rules("by janedoe")).toContain("user, host or Git identity");
    expect(rules("in jdoe-home")).toContain("user, host or Git identity");
    expect(rules("The runner resumed.", ["runner"])).toContain("user, host or Git identity");
  });
});

describe("fail closed", () => {
  it("refuses evidence that does not verify", () => {
    const dir = copy();
    editText(join(dir, "report.md"), (t) => `${t}x`);
    refused(dir, /does not verify \(report\)/);
  });

  it("refuses to write over an earlier export or into the run", () => {
    const outDir = out();
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "reviewed.txt"), "keep");
    const dir = copy();
    expect(() => run(dir, outDir)).toThrow(/is not empty/);
    expect(files(outDir)).toEqual(["reviewed.txt"]);
    expect(() => run(dir, join(dir, "public"))).toThrow(/inside the run/);
  });

  it.each<[string, string, string | Buffer, RegExp]>([
    ["a SQLite file under an allowed name", "report.md", Buffer.from("SQLite format 3\0"), /SQLite/],
    ["a database", "state.sqlite", "x", /not on the allowlist/],
    ["a checkpoint", "checkpoints/gen-1.json", "{}", /not on the allowlist/],
    ["a provider payload", "repairs/c/candidate.json", '{"final_text": "hello"}', /raw provider/],
    ["a worker log", "cases/c/logs/worker.log", "x", /not on the allowlist/],
    ["a path that leaves the export", "cases/../../x.json", "{}", /not on the allowlist/],
  ])("the scan rejects %s", (_name, file, content, rule) => {
    const hits = scanFile(file, Buffer.from(content), TERMS);
    expect(hits.map((h) => h.rule).join("\n")).toMatch(rule);
  });

  it("the later check finds changed, added, removed and linked files", () => {
    const outDir = out();
    run(copy(), outDir);
    const tampered = (name: string, change: (dir: string) => void): string => {
      const dir = join(root, `tampered-${name}`);
      cpSync(outDir, dir, { recursive: true });
      change(dir);
      return checkExport(dir, TERMS).join("\n");
    };
    expect(tampered("changed", (d) => editText(join(d, "report.md"), (t) => `${t}x`))).toMatch(/report.md does not match/);
    expect(tampered("added", (d) => writeFileSync(join(d, "notes.txt"), "x"))).toMatch(/notes.txt is not in the digest list/);
    expect(tampered("removed", (d) => rmSync(join(d, "cases/case_test_0000/case.json")))).toMatch(/case.json is listed, but missing/);
    expect(tampered("linked", (d) => symlinkSync("report.md", join(d, "link.md")))).toMatch(/link.md is not in the digest list/);
  });
});

describe("command line", () => {
  it("exports, checks, and refuses with exit code 1 without printing the secret", () => {
    const cli = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
    const outDir = out();
    const args = ["--kind", "overnight", "--run", "latest", "--runs-dir", join(root, "template"), "--out", outDir];
    // The text of a local credential happens to be in the evidence: only its value can reveal that.
    const refusal = cli(args, { MY_SERVICE_TOKEN: "cover H1 with single delivery" });
    expect(refusal.status).toBe(1);
    expect(refusal.stderr).toMatch(/REFUSED[\s\S]*value of a local credential/);
    expect(refusal.stderr).not.toContain("cover H1");
    expect(existsSync(outDir)).toBe(false);

    const good = cli(args);
    expect(good.status, good.stderr).toBe(0);
    expect(cli(["--check", outDir]).status).toBe(0);
    editText(join(outDir, "report.html"), (t) => `${t}x`);
    expect(cli(["--check", outDir]).status).toBe(1);
    expect(cli(["--kind", "other"]).status).toBe(2);
  });
});

describe("the scanner patterns", () => {
  // The patterns before they were made linear. The scanner may find more than these, never less.
  const OLD_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@"']*:[^\s/@"']+@/i;
  const OLD_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
  const OLD_RECIPIENT = /[A-Za-z0-9._-]+@example\.test\b/g;
  const NONE: PrivateTerms = { identity: [], secrets: [] };
  const rules = (file: string, text: string): string[] => scanFile(file, Buffer.from(text), NONE).map((h) => h.rule);
  const oldEmail = (file: string, text: string): boolean =>
    (text.match(OLD_EMAIL) ?? []).some((e) => !(file.endsWith(".diff") && e.endsWith("@example.test")));

  const texts = [
    "postgres://postgres:pw@127.0.0.1/x",
    "9redis://:pw@host",
    "a+b.c-9://u:p:q@h",
    "://u:p@h",
    "9://u:p@h",
    "https://example.test/a:b@c",
    "a@example.test-b@evil.com",
    "a@example.test+x@evil.com",
    "a@example.test.b@example.test",
    "a@example.test-b@example.test",
    "@example.test-b@example.test",
    "a@example.testing b@example.test",
    "a@b@c.org",
    "x%y@sub.domain.co.uk.",
  ];
  let seed = 7;
  const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
  const parts = ["a", "Z", "9", ".", "-", "+", "%", "_", ":", "/", "://", "@", " ", '"', "example", "@example.test", ".test", ".com", "https", "'"];
  const some = (max: number): string => Array.from({ length: next(max + 1) }, () => parts[next(parts.length)]).join("");
  for (let i = 0; i < 10_000; i++) texts.push(some(10), `${some(2)}://${some(2)}:${some(2)}@${some(2)}`);

  it("find every credential and address that the earlier patterns found", () => {
    const found = { url: 0, email: 0 };
    for (const text of texts) {
      expect(rules("report.md", text).includes("credentials in a URL"), text).toBe(OLD_URL.test(text));
      if (OLD_URL.test(text)) found.url += 1;
      for (const file of ["report.md", "repairs/c/patch.diff"]) {
        if (!oldEmail(file, text)) continue;
        found.email += 1;
        expect(rules(file, text), `${file}: ${text}`).toContain("email address");
      }
      expect(text.replace(SYNTHETIC_RECIPIENT, "[r]"), text).toBe(text.replace(OLD_RECIPIENT, "[r]"));
    }
    expect(found.url).toBeGreaterThan(50);
    expect(found.email).toBeGreaterThan(500);
  });

  it("do not report an ordinary text", () => {
    expect(rules("report.md", "see @team, a @ b, npm i pkg@1.2.3 and https://example.test:8080/path")).toEqual([]);
  });

  it("read a very long line in linear time", () => {
    const line = "a".repeat(200_000);
    const started = performance.now();
    expect(rules("report.md", line)).toEqual([]);
    expect(line.replace(SYNTHETIC_RECIPIENT, "")).toBe(line);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
