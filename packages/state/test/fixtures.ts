import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "@encore/contracts";
import type { Candidate, CaseRecord, Finding, Observation, RunRecord } from "@encore/contracts";
import { openRunStore } from "../src/index.ts";
import type { RunStore } from "../src/index.ts";

export const RUN_ID = "run_20261221T000000Z_abc123";
export const SHA = "a".repeat(40);
export const DIGEST = `sha256:${"b".repeat(64)}`;
export const T0 = "2026-12-21T00:00:00.000Z";

export const caseId = (n: number): string => `case_000${n}abcd`;

/** Temp directories and open stores that the test registers for cleanup. */
export class Sandbox {
  private dirs: string[] = [];
  private stores: RunStore[] = [];

  dir(): string {
    const d = mkdtempSync(join(tmpdir(), "encore-state-"));
    this.dirs.push(d);
    return d;
  }

  /** Open a store (not yet holding the lease). */
  open(runDir: string, opts?: { readOnly?: boolean; clock?: () => number }): RunStore {
    const s = openRunStore(runDir, opts);
    this.stores.push(s);
    return s;
  }

  /** Open a store and acquire the lease as `owner`. */
  openLeased(runDir: string, owner = "owner-a", clock?: () => number): RunStore {
    const s = this.open(runDir, clock ? { clock } : undefined);
    s.lease.acquire({ owner });
    return s;
  }

  cleanup(): void {
    for (const s of this.stores) {
      try {
        s.close();
      } catch {
        // already closed
      }
    }
    for (const d of this.dirs) rmSync(d, { recursive: true, force: true });
    this.stores = [];
    this.dirs = [];
  }
}

export function makeRun(over: Partial<RunRecord> = {}): RunRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    runId: RUN_ID,
    at: T0,
    correlationId: "corr-run",
    baseSha: SHA,
    manifestDigest: DIGEST,
    target: "checkout",
    profile: "smoke",
    seed: 7,
    startedAt: T0,
    deadline: null,
    endedAt: null,
    modelProfile: "policy",
    qualifying: false,
    limits: {
      maxCases: 4,
      maxWaitingCases: 8,
      maxActiveLabs: 2,
      modelCallBudget: 10,
      modelCallTimeoutS: 60,
      maxRepairAttempts: 2,
    },
    status: "starting",
    omegaRunIds: [],
    leaseGeneration: 0,
    ...over,
  };
}

export function makeCase(n = 1, over: Partial<CaseRecord> = {}): CaseRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    runId: RUN_ID,
    at: T0,
    correlationId: `corr-case-${n}`,
    caseId: caseId(n),
    target: "checkout",
    workflow: "checkout",
    phase: "planned",
    revision: "baseline",
    candidateId: null,
    seed: n,
    hook: "H1",
    interruptions: 1,
    deliveryPattern: "single",
    providerDelayMs: 0,
    inputs: [
      {
        orderId: `order-${n}`,
        customerId: "cust_1",
        amountPaise: 50000,
        currency: "INR",
        paymentToken: "tok_ok",
        recipient: "buyer@example.test",
      },
    ],
    expectedInvariants: ["one-charge-per-order"],
    sourceSha: SHA,
    reason: "probe the window after the provider commit",
    sourceRefs: [],
    transitions: [],
    attempt: 1,
    ...over,
  };
}

export function makeObservation(n = 1, over: Partial<Observation> = {}): Observation {
  return {
    schemaVersion: SCHEMA_VERSION,
    runId: RUN_ID,
    at: T0,
    correlationId: `corr-obs-${n}`,
    caseId: caseId(n),
    attempt: 1,
    kind: "exercise",
    revision: "baseline",
    sourceSha: SHA,
    workerIdentity: "worker-1",
    barrierEvents: [{ hook: "H1", at: T0, workerPid: 123, exitObserved: true }],
    hookReached: true,
    persistedRowIds: { charges: ["c1"], orders: [], receipts: [], attempts: ["a1"] },
    counts: [{ orderId: `order-${n}`, charges: 2, successfulCharges: 2, orders: 1, receipts: 1, attempts: 2 }],
    invariants: [{ invariant: "one-charge-per-order", orderId: `order-${n}`, ok: false, expected: "1 charge", observed: "2 charges" }],
    finalJobStates: [{ orderId: `order-${n}`, jobId: "job-1", state: "completed" }],
    elapsedMs: 1200,
    artifactHashes: {},
    verdict: "fail",
    verdictReason: "charged twice",
    serviceVersions: {},
    ...over,
  };
}

export function makeFinding(over: Partial<Finding> = {}): Finding {
  return {
    schemaVersion: SCHEMA_VERSION,
    runId: RUN_ID,
    at: T0,
    correlationId: "corr-finding",
    findingId: "fnd_000001abcd",
    fingerprint: "checkout:h1:one-charge-per-order:single",
    caseId: caseId(1),
    controlResult: "pass",
    violatedInvariants: ["one-charge-per-order"],
    hook: "H1",
    reproductions: 1,
    reproductionCaseIds: [caseId(1)],
    evidencePaths: ["cases/case_0001abcd/observation-exercise-1.json"],
    replayCommand: "npm run encore -- replay case_0001abcd",
    summary: "Order charged twice",
    businessImpact: "Order order-1 charged 2 times",
    status: "open",
    ...over,
  };
}

export function makeCandidate(over: Partial<Candidate> = {}): Candidate {
  return {
    schemaVersion: SCHEMA_VERSION,
    runId: RUN_ID,
    at: T0,
    correlationId: "corr-cand",
    candidateId: "cand_000001abcd",
    findingId: "fnd_000001abcd",
    attempt: 1,
    state: "proposed",
    transitions: [],
    parentSha: SHA,
    candidateSha: null,
    branch: null,
    patchHash: null,
    patchPath: null,
    changedFiles: [],
    linesChanged: 0,
    editor: { tool: "tirion", sessionId: null, exitCode: null, outcome: null, durationMs: null, summary: null },
    policyViolations: [],
    regressionTest: { path: null, failsOnBaseline: null, passesOnCandidate: null },
    verification: [],
    gate: null,
    gateHistory: [],
    prUrl: null,
    limitations: [],
    recommendedAction: null,
    ...over,
  };
}
