// Builds the dashboard when its sources exist in this revision.
// A missing dashboard is reported explicitly (never a silent pass); a present
// dashboard that fails to build fails the whole build.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const indexHtml = new URL("../apps/web/index.html", import.meta.url);
if (!existsSync(indexHtml)) {
  console.log("build-web: SKIPPED - apps/web has no index.html in this revision (dashboard not integrated yet)");
  process.exit(0);
}
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const r = spawnSync(npm, ["run", "build", "--workspace", "@encore/web"], { stdio: "inherit" });
process.exit(r.status ?? 1);
