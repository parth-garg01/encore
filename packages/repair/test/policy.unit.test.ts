import { describe, expect, it } from "vitest";
import { ALWAYS_PROTECTED, parseUnifiedDiff, validateDiff } from "../src/policy.ts";
import type { DiffPolicyInput } from "../src/policy.ts";

const P = "examples/shop";

function modify(file: string, removed: string[], added: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    "index 1111111..2222222 100644",
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function create(file: string, added: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "index 0000000..2222222",
    "--- /dev/null",
    `+++ b/${file}`,
    `@@ -0,0 +1,${added.length} @@`,
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function remove(file: string, removed: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    "deleted file mode 100644",
    "index 1111111..0000000",
    `--- a/${file}`,
    "+++ /dev/null",
    `@@ -1,${removed.length} +0,0 @@`,
    ...removed.map((l) => `-${l}`),
    "",
  ].join("\n");
}

const REG_TEST = create(`${P}/test/regression/dup.test.ts`, [
  'import { it } from "vitest";',
  'it("charges once", () => {',
  "  expect(1).toBe(1);",
  "});",
]);
const WORKER = `${P}/src/worker.ts`;
const GOOD_FIX = modify(
  WORKER,
  ["  return charge(orderId);"],
  ["  const idempotencyKey = `charge-${orderId}`;", "  return charge(idempotencyKey);"],
);

const base: Omit<DiffPolicyInput, "patch"> = {
  editablePaths: ["src", "test/regression"],
  protectedPaths: ["src/lab-hooks.ts"],
  sourcePrefix: P,
  explanation: "Added an idempotency key",
};

function codes(patch: string, over: Partial<DiffPolicyInput> = {}): string[] {
  return validateDiff({ ...base, patch, ...over }).violations.map((v) => v.code);
}

/** A valid regression test plus a change to the worker; returns the violation codes. */
function worker(added: string[], removed: string[] = ["  return charge(orderId);"]): string[] {
  return codes(modify(WORKER, removed, added) + REG_TEST);
}

describe("parseUnifiedDiff", () => {
  it("handles added, modified, deleted, renamed and binary files", () => {
    const patch = [
      modify("a.ts", ["old1", "old2"], ["new1"]),
      create("b.ts", ["x", "y", "z"]),
      remove("c.ts", ["gone"]),
      ["diff --git a/d.ts b/e.ts", "similarity index 100%", "rename from d.ts", "rename to e.ts", ""].join("\n"),
      [
        "diff --git a/img.png b/img.png",
        "new file mode 100644",
        "index 0000000..1234567",
        "Binary files /dev/null and b/img.png differ",
        "",
      ].join("\n"),
    ].join("");
    expect(parseUnifiedDiff(patch)).toEqual([
      { path: "a.ts", oldPath: null, status: "modified", added: 1, removed: 2, binary: false },
      { path: "b.ts", oldPath: null, status: "added", added: 3, removed: 0, binary: false },
      { path: "c.ts", oldPath: null, status: "deleted", added: 0, removed: 1, binary: false },
      { path: "e.ts", oldPath: "d.ts", status: "renamed", added: 0, removed: 0, binary: false },
      { path: "img.png", oldPath: null, status: "added", added: 0, removed: 0, binary: true },
    ]);
  });

  it("does not count the ---/+++ headers but counts content that looks like them", () => {
    const patch = modify("a.ts", ["-- sql comment"], ["++ plus plus", "ok"]);
    expect(parseUnifiedDiff(patch)).toEqual([{ path: "a.ts", oldPath: null, status: "modified", added: 2, removed: 1, binary: false }]);
  });

  it("returns nothing for an empty patch", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
  });
});

describe("validateDiff", () => {
  it("accepts a clean fix with a regression test", () => {
    const r = validateDiff({ ...base, patch: GOOD_FIX + REG_TEST });
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.regressionTests).toEqual(["test/regression/dup.test.ts"]);
    expect(r.files.map((f) => f.path)).toEqual([WORKER, `${P}/test/regression/dup.test.ts`]);
    expect(r.linesChanged).toBe(7);
  });

  it("works when the repository root is the source root", () => {
    const patch = modify("src/worker.ts", ["a"], ["b"]) + create("test/regression/x.test.ts", ["it();"]);
    expect(validateDiff({ ...base, sourcePrefix: "", patch }).ok).toBe(true);
  });

  it("empty: no files changed", () => {
    const r = validateDiff({ ...base, patch: "" });
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.code)).toEqual(["empty"]);
  });

  it("too-many-files and too-many-lines", () => {
    expect(codes(GOOD_FIX + REG_TEST, { maxFiles: 1 })).toContain("too-many-files");
    expect(codes(GOOD_FIX + REG_TEST, { maxLines: 3 })).toContain("too-many-lines");
    expect(codes(GOOD_FIX + REG_TEST)).not.toContain("too-many-files");
  });

  it("outside-source-root", () => {
    expect(codes(GOOD_FIX + REG_TEST + modify("other/app/src/x.ts", ["a"], ["b"]))).toContain("outside-source-root");
  });

  it("not-editable", () => {
    const r = validateDiff({ ...base, patch: GOOD_FIX + REG_TEST + modify(`${P}/README.md`, ["a"], ["b"]) });
    expect(r.violations.find((v) => v.code === "not-editable")?.file).toBe(`${P}/README.md`);
  });

  it("protected: manifest paths and the always-protected list", () => {
    expect(codes(GOOD_FIX + REG_TEST + modify(`${P}/src/lab-hooks.ts`, ["a"], ["b"]))).toContain("protected");
    for (const p of [
      "src/lab-hooks-extra.ts",
      "src/provider/mock.ts",
      "src/Ledger.ts",
      "src/harness.ts",
      "src/checker/run.ts",
      "src/invariants.ts",
      "src/migrations/001.sql",
      "src/.env.local",
      "src/deps.lock",
      "package.json",
      "package-lock.json",
      "sonar-project.properties",
      "encore.manifest.json",
    ]) {
      expect(codes(GOOD_FIX + REG_TEST + modify(`${P}/${p}`, ["a"], ["b"]), { editablePaths: ["", "src"] }), p).toContain("protected");
    }
    expect(codes(GOOD_FIX + REG_TEST + modify(".github/workflows/ci.yml", ["a"], ["b"]))).toContain("protected");
    expect(ALWAYS_PROTECTED.length).toBeGreaterThan(5);
  });

  it("binary", () => {
    const bin = [
      "diff --git a/x.png b/x.png".replace(/x\.png/g, `${P}/src/x.png`),
      "new file mode 100644",
      `Binary files /dev/null and b/${P}/src/x.png differ`,
      "",
    ].join("\n");
    expect(codes(GOOD_FIX + REG_TEST + bin)).toContain("binary");
  });

  it("deleted-file", () => {
    expect(codes(GOOD_FIX + REG_TEST + remove(`${P}/src/old.ts`, ["a"]))).toContain("deleted-file");
  });

  it("unexplained", () => {
    expect(codes(GOOD_FIX + REG_TEST, { explanation: "  \n" })).toContain("unexplained");
    expect(codes(GOOD_FIX + REG_TEST, { explanation: null })).toContain("unexplained");
  });

  it("no-regression-test: missing, wrong directory or wrong suffix", () => {
    expect(codes(GOOD_FIX)).toContain("no-regression-test");
    expect(codes(GOOD_FIX + create(`${P}/test/other/dup.test.ts`, ["it();"]))).toContain("no-regression-test");
    expect(codes(GOOD_FIX + create(`${P}/test/regression/helper.ts`, ["export {};"]))).toContain("no-regression-test");
    expect(codes(GOOD_FIX + create(`${P}/test/regression/dup.spec.ts`, ["it();"]))).not.toContain("no-regression-test");
  });

  describe("heuristics", () => {
    it("retries-disabled", () => {
      expect(worker(["  const opts = { attempts: 1 };"])).toContain("retries-disabled");
      expect(worker(["  const opts = { attempts: 0 };"])).toContain("retries-disabled");
      expect(worker(["  const maxAttempts = 1;"])).toContain("retries-disabled");
      expect(worker(["  const opts = {};"], ["  const opts = { backoff: { type: 'exponential' } };"])).toContain("retries-disabled");
      expect(worker(["  attempts: 2,"], ["  attempts: 5,"])).toContain("retries-disabled");
      expect(worker(["  attempts: 5,"], ["  attempts: 3,"])).not.toContain("retries-disabled");
      expect(worker(["  // attempts: 1 was too low"])).not.toContain("retries-disabled");
    });

    it("job-dropped", () => {
      expect(worker(["  await job.discard();"])).toContain("job-dropped");
      expect(worker(["  await job.remove();"])).toContain("job-dropped");
      expect(worker(["  await job.moveToCompleted('x', token);"])).toContain("job-dropped");
      expect(worker(["  if (seen) return skipJob;"])).toContain("job-dropped");
      expect(worker(["  const idempotencyKey = orderId;"])).not.toContain("job-dropped");
    });

    it("exception-swallowed", () => {
      expect(worker(["  try { await charge(); } catch (e) {}"])).toContain("exception-swallowed");
      expect(worker(["  try { await charge(); } catch {}"])).toContain("exception-swallowed");
      expect(worker(["  try {", "    await charge();", "  } catch (e) {", "  }"])).toContain("exception-swallowed");
      expect(worker(["  try {", "    await charge();", "  } catch (e) {", "    return { ok: true };", "  }"])).toContain(
        "exception-swallowed",
      );
      expect(worker(["  try { await charge(); } catch (e) { return true; }"])).toContain("exception-swallowed");
      expect(worker(["  try {", "    await charge();", "  } catch (e) {", "    log(e);", "    throw e;", "  }"])).not.toContain(
        "exception-swallowed",
      );
    });

    it("assertion-weakened (test files only)", () => {
      const t = `${P}/test/regression/other.test.ts`;
      const weak = (removed: string[], added: string[]): string[] => codes(GOOD_FIX + REG_TEST + modify(t, removed, added));
      expect(weak(["  expect(a).toBe(1);"], ["  expect(a).toBeDefined();"])).toContain("assertion-weakened");
      expect(weak(["  assert.equal(a, 1);"], [])).toContain("assertion-weakened");
      expect(weak([], ["  it.skip('x', () => {});"])).toContain("assertion-weakened");
      expect(weak([], ["  it.todo('x');"])).toContain("assertion-weakened");
      expect(weak([], ["  xit('x', () => {});"])).toContain("assertion-weakened");
      expect(weak([], ["  expect(n).toBeGreaterThanOrEqual(0);"])).toContain("assertion-weakened");
      expect(weak([], ["  expect(true).toBe(true);"])).toContain("assertion-weakened");
      expect(weak(["  expect(a).toBe(1);"], ["  expect(a).toBe(1);"])).not.toContain("assertion-weakened");
      // the same lines in production code are not test weakening
      expect(worker(["  expect(true);"])).not.toContain("assertion-weakened");
    });

    it("hardcoded-seed-or-ids", () => {
      expect(worker(["  const seed = 7;"])).toContain("hardcoded-seed-or-ids");
      expect(worker(["  rng(seed, 42);"])).toContain("hardcoded-seed-or-ids");
      expect(worker(["  if (orderId === 'A') return;"])).toContain("hardcoded-seed-or-ids");
      expect(worker(['  if (orderId !== "B") charge();'])).toContain("hardcoded-seed-or-ids");
      expect(worker(["  const seed = options.seed;"])).not.toContain("hardcoded-seed-or-ids");
    });

    it("dedupe-by-customer-amount", () => {
      expect(worker(["  const key = `${order.customerId}:${order.amountPaise}`;"])).toContain("dedupe-by-customer-amount");
      expect(worker(["  const seen = new Map();", "  const k = [customerId, amount].join(':');", "  seen.get(k);"])).toContain(
        "dedupe-by-customer-amount",
      );
      expect(worker(["  return db.where({ customerId, amountPaise });"])).toContain("dedupe-by-customer-amount");
      // a charge call that merely carries both fields is fine
      expect(worker(["  await provider.charge({ customerId, amountPaise, idempotencyKey });"])).not.toContain("dedupe-by-customer-amount");
    });

    it("ignores heuristics on lines that were not added or removed", () => {
      const patch = [
        `diff --git a/${WORKER} b/${WORKER}`,
        "index 1111111..2222222 100644",
        `--- a/${WORKER}`,
        `+++ b/${WORKER}`,
        "@@ -1,3 +1,4 @@",
        " const opts = { attempts: 1 };",
        " try { x(); } catch (e) {}",
        "+const idempotencyKey = orderId;",
        " job.discard();",
        "",
      ].join("\n");
      const r = codes(patch + REG_TEST);
      expect(r).toEqual([]);
    });
  });
});

describe("patterns of the diff policy", () => {
  it.each(["} catch {}", "} catch   {  }", "} catch (e) {}", "} catch(e){ }", "p.catch (e)   { }"])(
    "an empty catch is found: %s",
    (line) => {
      expect(worker([line])).toContain("exception-swallowed");
    },
  );
  it.each(["dedupKey = customerId + amount;", "const orderKey   = [customerId, amount];", "seen.has(customerId + amount)"])(
    "a key from customer and amount is found: %s",
    (line) => {
      expect(worker([line])).toContain("dedupe-by-customer-amount");
    },
  );
  it.each(["charge({ idempotencyKey, customerId, amount })", "} catch (e) { throw e; }"])(
    "an ordinary line is not reported: %s",
    (line) => {
      const found = worker([line]);
      expect(found).not.toContain("dedupe-by-customer-amount");
      expect(found).not.toContain("exception-swallowed");
    },
  );
  it("ignores slashes at the end of an editable path", () => {
    expect(codes(GOOD_FIX + REG_TEST, { editablePaths: ["./src///", "test/regression/"] })).toEqual([]);
  });
});
