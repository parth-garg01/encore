import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FAKE_TIRION = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-tirion.mjs");

export interface FixtureRepo {
  repoTop: string;
  /** examples/shop inside the repository (the source root). */
  sourceDir: string;
  baseSha: string;
  /** Empty directories for worktrees and run evidence, outside the repository. */
  sandboxRoot: string;
  runDir: string;
  cleanup(): void;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const BUGGY_WORKER = `export async function processOrder(orderId: string, amountPaise: number): Promise<string> {
  return \`charged:\${orderId}:\${amountPaise}\`;
}
`;

/** A throwaway git repository. Local identity and `commit.gpgsign false` are set ONLY here, never in a real repository. */
export function makeFixtureRepo(): FixtureRepo {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "encore-repair-")));
  const repoTop = path.join(root, "repo");
  const sandboxRoot = path.join(root, "sandbox");
  const runDir = path.join(root, "runs", "run_test0001");
  fs.mkdirSync(repoTop, { recursive: true });
  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  git(repoTop, ["init", "-q", "-b", "main"]);
  git(repoTop, ["config", "user.name", "Encore Test"]);
  git(repoTop, ["config", "user.email", "encore-test@example.test"]);
  git(repoTop, ["config", "commit.gpgsign", "false"]);
  const files: Record<string, string> = {
    "examples/shop/src/worker.ts": BUGGY_WORKER,
    "examples/shop/src/lab-hooks.ts": "export const hooks: string[] = [];\n",
    "examples/shop/package.json": '{ "name": "shop", "version": "0.0.0" }\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(repoTop, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  }
  git(repoTop, ["add", "-A"]);
  git(repoTop, ["commit", "-q", "-m", "initial"]);
  const baseSha = git(repoTop, ["rev-parse", "HEAD"]);
  return {
    repoTop,
    sourceDir: path.join(repoTop, "examples", "shop"),
    baseSha,
    sandboxRoot,
    runDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export { git as gitSync };
