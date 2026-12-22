import { describe, expect, it } from "vitest";
import type { RepairRequest } from "@encore/contracts";
import { buildRepairRequestMarkdown } from "../src/request.ts";

const request: RepairRequest = {
  runId: "run_test0001",
  findingId: "fnd_test0001",
  candidateId: "cand_test0001",
  attempt: 1,
  baseSha: "0".repeat(40),
  repoRoot: "/repo/examples/shop",
  sandboxRoot: "/sandbox",
  editablePaths: ["src", "test/regression"],
  protectedPaths: ["src/lab-hooks.ts"],
  evidencePacket: "Observed: 2 charges for order A\nExpected: 1 charge",
  timeoutS: 30,
};

describe("buildRepairRequestMarkdown", () => {
  const prompt = buildRepairRequestMarkdown(request, { sourcePrefix: "examples/shop" });
  const flat = prompt.replace(/\s+/g, " ");

  it("forbids running the regression test or starting services", () => {
    expect(flat).toContain(
      "Do not run the regression test, the target's test suite, or anything that starts Postgres, Redis, a server or a worker; " +
        "the sandbox cannot start them. The controller runs your regression test on the baseline and on your candidate, outside the sandbox.",
    );
    expect(flat).toContain("checks that it fails there");
    expect(prompt).not.toMatch(/you may run the new regression test/i);
    expect(prompt).not.toContain("test command named in the evidence");
  });

  it("allows only static checks and says when the work is finished", () => {
    expect(flat).toContain("Only static checks are allowed.");
    expect(flat).toContain("`npx tsc --noEmit -p <dir>` style type checking, where `<dir>` is `examples/shop` or");
    expect(flat).toContain("`npx eslint <changed files>`");
    expect(flat).toContain("if a command is refused, finish with file edits only.");
    expect(flat).toContain("Your work is finished when the fix and the regression test file are written.");
  });
});
