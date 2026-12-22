// Test helpers for real-service lab tests. Synthetic data only.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CaseRecord, nowIso } from "@encore/contracts";
import type { DeliveryPattern, Hook, Invariant, OrderInput } from "@encore/contracts";

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
export const TARGET_DIR = join(REPO_ROOT, "examples", "checkout");
export const PORT_BASE = Number(process.env.ENCORE_PORT_BASE ?? 16000);

export const ORDER_A: OrderInput = {
  orderId: "A",
  customerId: "cust_001",
  amountPaise: 50000,
  currency: "INR",
  paymentToken: "tok_ok",
  recipient: "cust_001@example.test",
};
export const ORDER_B: OrderInput = { ...ORDER_A, orderId: "B" };
export const ORDER_D: OrderInput = {
  orderId: "D",
  customerId: "cust_002",
  amountPaise: 50000,
  currency: "INR",
  paymentToken: "tok_decline",
  recipient: "cust_002@example.test",
};

export const DEFAULT_INVARIANTS: Invariant[] = [
  "one-charge-per-order",
  "one-order-per-order",
  "one-receipt-per-order",
  "effects-match-input",
  "no-orphan-effects",
  "jobs-terminal",
];

export function headSha(): string {
  return execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

export function hex(n = 4): string {
  return randomBytes(n).toString("hex");
}

export function newRunId(): string {
  return `run_test_${hex()}`;
}

export function makeCase(o: {
  runId: string;
  name: string;
  hook: Hook | null;
  inputs?: OrderInput[];
  deliveryPattern?: DeliveryPattern;
  interruptions?: number;
  seed?: number;
  attempt?: number;
}): CaseRecord {
  return CaseRecord.parse({
    schemaVersion: "encore/1",
    runId: o.runId,
    at: nowIso(),
    correlationId: o.name,
    caseId: `case_${o.name}_${hex()}`,
    target: "checkout",
    workflow: "checkout",
    phase: "planned",
    revision: "baseline",
    seed: o.seed ?? 42,
    hook: o.hook,
    interruptions: o.interruptions ?? 1,
    deliveryPattern: o.deliveryPattern ?? "single",
    providerDelayMs: 0,
    inputs: o.inputs ?? [ORDER_A, ORDER_B],
    expectedInvariants: DEFAULT_INVARIANTS,
    sourceSha: headSha(),
    reason: `lab test ${o.name}`,
    attempt: o.attempt ?? 1,
  });
}

export function artifactDirFor(runId: string, caseId: string): string {
  return join(REPO_ROOT, ".encore", "test-runs", runId, "cases", caseId);
}

/** PIDs of live processes started for this run (labelled with --encore-run=<runId>). */
export function leakedProcesses(runId: string): string[] {
  const out = execFileSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(`--encore-run=${runId}`))
    .map((l) => l.trim());
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
