// FIXTURE: development/test only, never qualifying.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "@encore/state";
import type { PrClient } from "../deps.ts";

export const fixture = true;
export const FIXTURE_PR_FILE = "fixture-prs.json";

export interface FixturePr {
  branch: string;
  title: string;
  body: string;
  url: string;
}

export function readFixturePrs(runDir: string): FixturePr[] {
  const path = join(runDir, FIXTURE_PR_FILE);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as FixturePr[]) : [];
}

/** FIXTURE ONLY: pull requests are rows in `<runDir>/fixture-prs.json`. Creating never deduplicates, so a repeat is visible. */
export function createFixturePrClient(runDir: string): PrClient {
  return {
    async findByHead(branch) {
      return readFixturePrs(runDir).find((p) => p.branch === branch)?.url ?? null;
    },
    async createDraft({ branch, title, body }) {
      const all = readFixturePrs(runDir);
      const url = `https://fixture.invalid/pull/${all.length + 1}`;
      writeFileAtomic(join(runDir, FIXTURE_PR_FILE), `${JSON.stringify([...all, { branch, title, body, url }], null, 2)}\n`);
      return url;
    },
  };
}
