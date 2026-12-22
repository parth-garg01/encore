import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Build the dashboard so the fixture servers have apps/web/dist to serve. Set E2E_SKIP_BUILD=1 to reuse an existing build. */
export default function globalSetup(): void {
  if (process.env["E2E_SKIP_BUILD"] === "1") return;
  execFileSync("npm", ["run", "build", "--workspace", "@encore/web"], { cwd: ROOT, stdio: "inherit" });
}
