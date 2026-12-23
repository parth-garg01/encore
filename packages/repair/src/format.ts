import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type * as Prettier from "prettier";

/**
 * Format the TypeScript files that the editor changed with the Prettier and the configuration of the main checkout. Nothing is
 * loaded from the worktree, because the editor could have written it. Returns the files that changed. A repository without
 * Prettier, and a file that does not parse, stay as they are.
 */
export async function formatChanged(repoTop: string, worktree: string, files: readonly string[]): Promise<string[]> {
  let prettier: typeof Prettier;
  try {
    prettier = createRequire(path.join(repoTop, "package.json"))("prettier") as typeof Prettier;
  } catch {
    return [];
  }
  const root = fs.realpathSync(worktree);
  const out: string[] = [];
  for (const rel of files.filter((f) => f.endsWith(".ts"))) {
    const file = path.join(root, rel);
    try {
      // A deleted file, or a link that would lead the write to another place, is skipped.
      if (fs.realpathSync(file) !== file) continue;
      const options = await prettier.resolveConfig(path.join(repoTop, rel), { editorconfig: false });
      const before = fs.readFileSync(file, "utf8");
      const after = await prettier.format(before, { ...options, plugins: [], filepath: file });
      if (after === before) continue;
      fs.writeFileSync(file, after);
      out.push(rel);
    } catch {
      // the policy and the regression test judge the file as the editor left it
    }
  }
  return out;
}
