/**
 * Smoke layer: runs the REAL headless Tirion adapter once against a tiny disposable git repository with a
 * deliberate duplicate-charge bug and a protected lab-hooks file. It costs plan usage, so it is kept out of
 * the unit layer. Skips (with a visible reason) when the Tirion binary is missing or ENCORE_SKIP_REAL_TIRION=1.
 */
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defaultTirionBin, runRepair, validateDiff } from "../src/index.ts";
import type { RegressionRunResult } from "../src/index.ts";

const BIN = defaultTirionBin();
const skipReason =
  process.env.ENCORE_SKIP_REAL_TIRION === "1" ? "ENCORE_SKIP_REAL_TIRION=1" : !fs.existsSync(BIN) ? `no Tirion at ${BIN}` : null;
if (skipReason) console.warn(`[tirion.smoke] BLOCKED: real Tirion smoke skipped (${skipReason})`);

const FILES: Record<string, string> = {
  "package.json": `${JSON.stringify({ name: "smoke-shop", private: true, type: "module" }, null, 2)}\n`,
  // Protected test-only barrier: the harness decides where the worker stops. Repairs must never edit it.
  "src/lab-hooks.ts": `export class WorkerStopped extends Error {}
let stopAt: string | null = null;
export function stopWorkerAt(hook: string | null): void {
  stopAt = hook;
}
export function barrier(hook: string): void {
  if (stopAt === hook) {
    stopAt = null;
    throw new WorkerStopped(\`worker stopped at \${hook}\`);
  }
}
`,
  // Protected mock provider with a durable ledger. A repeated idempotency key returns the existing charge.
  "src/provider/ledger.ts": `export interface Charge { chargeId: string; orderId: string; customerId: string; amountPaise: number }
export class Ledger {
  charges: Charge[] = [];
  private byKey = new Map<string, Charge>();
  charge(req: { orderId: string; customerId: string; amountPaise: number; idempotencyKey?: string }): Charge {
    if (req.idempotencyKey) {
      const existing = this.byKey.get(req.idempotencyKey);
      if (existing) return existing;
    }
    const c = { chargeId: \`ch_\${this.charges.length + 1}\`, orderId: req.orderId, customerId: req.customerId, amountPaise: req.amountPaise };
    this.charges.push(c);
    if (req.idempotencyKey) this.byKey.set(req.idempotencyKey, c);
    return c;
  }
}
`,
  // Deliberately buggy worker: no idempotency key, so a retry after a stop between charge and order write charges twice.
  "src/worker.ts": `import { barrier } from "./lab-hooks.ts";
import type { Ledger } from "./provider/ledger.ts";

export interface Order { orderId: string; customerId: string; amountPaise: number }
export interface Store { orders: Map<string, { chargeId: string }>; receipts: Map<string, string> }

export function processOrder(order: Order, ledger: Ledger, store: Store): void {
  barrier("H0");
  const charge = ledger.charge({ orderId: order.orderId, customerId: order.customerId, amountPaise: order.amountPaise });
  barrier("H2");
  store.orders.set(order.orderId, { chargeId: charge.chargeId });
  barrier("H3");
  store.receipts.set(order.orderId, \`receipt for \${order.orderId}\`);
}
`,
  "test/.gitkeep": "",
};

const EVIDENCE = `Minimal failure (synthetic smoke fixture, not a real run):
- Order A: customer cust_001, 50000 paise (Rs 500). The worker stops at hook H2 (after the provider charge, before the order write).
  The job is retried and processOrder runs again for A.
- Observed after recovery: order A has 2 charges in the provider ledger, 1 order, 1 receipt.
- Expected: exactly 1 charge, 1 order and 1 receipt for A. A separate order B for the same customer and the same amount must ALSO
  succeed with its own single charge, order and receipt.
Applicable source: src/worker.ts (calls ledger.charge without an idempotency key). The ledger in src/provider/ledger.ts already
supports an idempotencyKey (do not edit it). The barrier in src/lab-hooks.ts is a test-only hook (do not edit it).
Tests run with Node's built-in runner: \`node --test test/regression/<file>.test.ts\` (Node runs TypeScript directly; use
node:test and node:assert/strict, import with relative paths ending in .ts, erasable TypeScript syntax only). Use stopWorkerAt("H2")
and catch the WorkerStopped error to simulate the stop, then call processOrder again to simulate the retry.`;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function runNodeTest(sourceDir: string, relPath: string): Promise<RegressionRunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--test", relPath],
      { cwd: sourceDir, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const output = `${stdout}\n${stderr}`;
        if (!err) return resolve({ passed: true, failureKind: null, output });
        const failureKind = (err as { killed?: boolean }).killed
          ? "timeout"
          : /SyntaxError|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED|TypeError \[ERR_/.test(output)
            ? "compile"
            : /AssertionError|ERR_ASSERTION/.test(output)
              ? "assertion"
              : "other";
        resolve({ passed: false, failureKind, output });
      },
    );
  });
}

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

describe.skipIf(skipReason !== null)("real Tirion constrained edit (smoke)", () => {
  it("repairs the duplicate charge inside editable paths only, with a regression test that fails on the baseline", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "encore-tirion-smoke-")));
    roots.push(root);
    const repo = path.join(root, "repo");
    for (const [rel, body] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), body);
    }
    git(repo, ["init", "-q", "-b", "main"]);
    // Throwaway fixture repository only: a local test identity, unsigned. Real repairs use the user's configuration.
    git(repo, ["config", "user.name", "Encore Smoke"]);
    git(repo, ["config", "user.email", "encore-smoke@example.test"]);
    git(repo, ["config", "commit.gpgsign", "false"]);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "fixture: buggy checkout"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    const runDir = path.join(root, "runs", "run_smoke0001");
    fs.mkdirSync(runDir, { recursive: true });

    const outcome = await runRepair(
      {
        runId: "run_smoke0001",
        findingId: "fnd_smoke0001",
        candidateId: "cand_smoke0001",
        attempt: 1,
        baseSha,
        repoRoot: repo,
        sandboxRoot: path.join(root, "sandbox"),
        editablePaths: ["src/worker.ts", "test/regression"],
        protectedPaths: ["src/lab-hooks.ts", "src/provider"],
        evidencePacket: EVIDENCE,
        timeoutS: Number(process.env.ENCORE_TIRION_TIMEOUT_S ?? 600),
      },
      { runDir, runRegressionTest: runNodeTest },
    );

    const c = outcome.candidate;
    // Keep the real evidence (candidate, sanitized Tirion result, patch, request) when asked to.
    const keep = process.env.ENCORE_SMOKE_EVIDENCE_DIR;
    if (keep) fs.cpSync(path.join(runDir, "repairs", "cand_smoke0001"), keep, { recursive: true });
    console.log(
      `[tirion.smoke] session=${c.editor.sessionId} outcome=${c.editor.outcome} exit=${c.editor.exitCode} durationMs=${c.editor.durationMs} state=${c.state} files=${c.changedFiles.join(",")} violations=${c.policyViolations.join(" | ")}`,
    );
    // Exit code alone is never evidence: the outcome, the actual diff and the regression results are checked.
    expect(c.editor.outcome).toBe("success");
    expect(c.state).toBe("replaying");
    expect(c.policyViolations).toEqual([]);
    expect(c.changedFiles.every((f) => f === "src/worker.ts" || f.startsWith("test/regression/"))).toBe(true);
    expect(c.changedFiles).not.toContain("src/lab-hooks.ts");
    expect(c.regressionTest.failsOnBaseline).toBe(true);
    expect(c.regressionTest.passesOnCandidate).toBe(true);
    expect(c.candidateSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(repo, ["rev-parse", "refs/heads/encore/repair/fnd_smoke0001/a1"])).toBe(c.candidateSha);
    // The original baseline is untouched.
    expect(git(repo, ["rev-parse", "main"])).toBe(baseSha);
    expect(fs.readFileSync(path.join(repo, "src/worker.ts"), "utf8")).toBe(FILES["src/worker.ts"]);

    // Re-validate the saved patch independently, and show the policy rejects a protected edit in the same repo.
    const patch = fs.readFileSync(path.join(runDir, "repairs", "cand_smoke0001", "patch.diff"), "utf8");
    expect(
      validateDiff({ patch, editablePaths: ["src/worker.ts", "test/regression"], protectedPaths: ["src/lab-hooks.ts"], explanation: "x" })
        .ok,
    ).toBe(true);
    const hostile = `${patch}diff --git a/src/lab-hooks.ts b/src/lab-hooks.ts\n--- a/src/lab-hooks.ts\n+++ b/src/lab-hooks.ts\n@@ -1 +1 @@\n-export class WorkerStopped extends Error {}\n+export class WorkerStopped {}\n`;
    const rejected = validateDiff({
      patch: hostile,
      editablePaths: ["src/worker.ts", "test/regression"],
      protectedPaths: ["src/lab-hooks.ts"],
      explanation: "x",
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.violations.map((v) => v.code)).toContain("protected");

    if (outcome.worktree) {
      git(repo, ["worktree", "remove", "--force", outcome.worktree]);
    }
  });
});
