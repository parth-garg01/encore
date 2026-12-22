// FIXTURE: child process for handoff-resume.recovery.test.ts, never qualifying.
// Usage: node handoff-child.ts <crash|resume> <runsRoot> <callsFile> [runId]
import { appendFileSync, writeFileSync } from "node:fs";
import { readContext } from "@encore/agents";
import type { ModelProvider } from "@future-agi/omega-core";
import { createRun, resumeRun } from "../../src/index.ts";
import { H2_SINGLE, makeHarness } from "./harness.ts";

const [mode, runsRoot, callsFile, runId] = process.argv.slice(2);
if ((mode !== "crash" && mode !== "resume") || !runsRoot || !callsFile || (mode === "resume" && !runId)) {
  throw new Error("usage: handoff-child.ts <crash|resume> <runsRoot> <callsFile> [runId]");
}

/** Appends one `<mode> <role> [ordinal]` line per model call. Only the Scout is answered; other roles fall back to policy. */
const scripted: ModelProvider = {
  id: "scripted-handoff",
  supports: ["text"],
  async generate(request) {
    const role = request.agent?.id ?? "unknown";
    if (role !== "scout") {
      appendFileSync(callsFile, `${mode} ${role}\n`);
      throw new Error(`scripted fixture does not answer ${role}`);
    }
    // The workflow step input is plain text; readContext throws if that ever changes.
    const prompt = String(request.messages.findLast((m) => m.role === "user")?.content);
    const { ordinal } = readContext(prompt) as { ordinal: number };
    appendFileSync(callsFile, `${mode} ${role} ${ordinal}\n`);
    return { content: JSON.stringify(H2_SINGLE) };
  },
};

const { deps } = makeHarness({
  scripted,
  ...(mode === "crash"
    ? {
        // The hard stop: the Scout's answer is checkpointed, its plan is not yet persisted.
        toolHook: (tool: string) => {
          if (tool === "persist_plan") process.kill(process.pid, "SIGKILL");
        },
      }
    : {}),
});

if (mode === "crash") {
  const created = await createRun({ profile: "smoke", seed: 42, deps, runsRoot, env: {} });
  // Synchronous: the line must reach the parent before the process is killed.
  writeFileSync(1, `${created.runId}\n`);
  await created.coordinator.runToCompletion();
} else {
  const resumed = await resumeRun({ runId: runId as string, runsRoot, deps, env: {} });
  resumed.store.close();
}
