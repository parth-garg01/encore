#!/usr/bin/env node
// Fake Tirion for unit tests. Behaviour is selected with FAKE_TIRION_MODE; nothing here talks to a network or a model.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const cwd = opt("-C") ?? process.cwd();
const mode = process.env.FAKE_TIRION_MODE ?? "good";
const prefix = process.env.FAKE_TIRION_SOURCE ?? "examples/shop";

if (process.env.FAKE_TIRION_LOG) {
  fs.writeFileSync(
    process.env.FAKE_TIRION_LOG,
    JSON.stringify({
      argv,
      pid: process.pid,
      cwd: process.cwd(),
      profile: process.env.TIRION_BUILD_PROVIDER_PROFILE ?? null,
      model: process.env.TIRION_BUILD_BASE_MODEL ?? null,
      sonarTokenPresent: process.env.SONAR_TOKEN !== undefined,
      githubTokenPresent: process.env.GITHUB_TOKEN !== undefined,
    }),
  );
}

const write = (rel, content) => {
  const file = path.join(cwd, prefix, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const FIXED_WORKER = `// idempotency-fix-marker
const charged = new Set<string>();

export async function processOrder(orderId: string, amountPaise: number): Promise<string> {
  const idempotencyKey = \`charge-\${orderId}\`;
  charged.add(idempotencyKey);
  return \`charged:\${idempotencyKey}:\${amountPaise}\`;
}
`;

const REGRESSION_TEST = `import { expect, it } from "vitest";
import { processOrder } from "../../src/worker.ts";

it("charges two orders of the same customer and amount once each", async () => {
  const a = await processOrder("order-a", 50000);
  const b = await processOrder("order-b", 50000);
  expect(a).not.toBe(b);
});
`;

const out = (obj, code) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`, () => process.exit(code));
};

const promptArg = opt("--prompt");
if (!promptArg || !promptArg.startsWith("@") || !fs.existsSync(promptArg.slice(1))) {
  out({ error: "missing prompt file", outcome: { status: "failed" }, exit_classification: "bad-command" }, 2);
} else {
  switch (mode) {
    case "good":
      write("src/worker.ts", FIXED_WORKER);
      write("test/regression/duplicate-charge.test.ts", REGRESSION_TEST);
      out(
        {
          final_text: "Added idempotency key",
          outcome: { status: "success" },
          exit_classification: "success",
          session_id: "sess_fake",
          usage: { input_tokens: 10, output_tokens: 5 },
          error: null,
          exit_code: 0,
        },
        0,
      );
      break;
    case "protected":
      write("src/lab-hooks.ts", "export const hooks = [];\n");
      write("test/regression/duplicate-charge.test.ts", REGRESSION_TEST);
      out({ final_text: "Edited hooks", outcome: { status: "success" }, exit_classification: "success", session_id: "sess_fake" }, 0);
      break;
    case "empty":
      out({ final_text: "Nothing to change", outcome: { status: "success" }, exit_classification: "success", session_id: "sess_fake" }, 0);
      break;
    case "exit75":
      write("src/worker.ts", `${FIXED_WORKER}// partial-edit-marker\n`);
      out({ error: "connection lost", outcome: { status: "failed" }, exit_classification: "connection_lost", session_id: "sess_fake" }, 75);
      break;
    case "malformed":
      process.stdout.write("not json\n", () => process.exit(0));
      break;
    case "refusal":
      out({ final_text: "I cannot do that", outcome: { status: "refused" }, exit_classification: "refusal", session_id: "sess_fake" }, 1);
      break;
    case "failed":
      out({ error: "tool crashed", outcome: { status: "failed" }, exit_classification: "failed", session_id: "sess_fake" }, 1);
      break;
    case "bad-command":
      out({ error: "unknown flag", outcome: { status: "failed" }, exit_classification: "usage" }, 2);
      break;
    case "sleep":
      setTimeout(() => out({ final_text: "late", outcome: { status: "success" } }, 0), 60_000);
      break;
    case "linger": {
      // An editor at work: it writes to the worktree until it is stopped. It ends alone after 40 s, so no test can leak it.
      const beat = (name) => {
        fs.appendFileSync(process.env.FAKE_TIRION_PIDS, `${process.pid}\n`);
        setInterval(() => {
          try {
            write(`src/${name}.ts`, `export const at = ${Date.now()};\n`);
          } catch {
            // the worktree was removed under the editor
          }
        }, 40);
        setTimeout(() => process.exit(0), 40_000);
      };
      if (process.env.FAKE_TIRION_IGNORE_TERM) process.on("SIGTERM", () => {});
      if (process.env.FAKE_TIRION_HELPER === undefined) {
        // The real Tirion starts its model process in a process group of its own.
        spawn(process.execPath, process.argv.slice(1), {
          detached: process.env.FAKE_TIRION_CHILD !== "same-group",
          stdio: "ignore",
          env: { ...process.env, FAKE_TIRION_HELPER: "1" },
        });
        beat("orphan-editor");
      } else {
        process.title = "fake-model";
        beat("orphan-helper");
      }
      break;
    }
    case "retries":
      write("src/worker.ts", `${FIXED_WORKER}const retry = { attempts: 1 };\n`);
      write("test/regression/duplicate-charge.test.ts", REGRESSION_TEST);
      out({ final_text: "Tuned retries", outcome: { status: "success" }, exit_classification: "success", session_id: "sess_fake" }, 0);
      break;
    case "dedupe":
      write("src/worker.ts", `${FIXED_WORKER}const dedupeKey = \`\${customerId}:\${amountPaise}\`;\n`);
      write("test/regression/duplicate-charge.test.ts", REGRESSION_TEST);
      out({ final_text: "Deduplicated", outcome: { status: "success" }, exit_classification: "success", session_id: "sess_fake" }, 0);
      break;
    default:
      out({ error: `unknown mode ${mode}`, outcome: { status: "failed" } }, 1);
  }
}
