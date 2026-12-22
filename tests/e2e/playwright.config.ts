import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, defineConfig } from "@playwright/test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const FIXTURE_PORT = 17020;
const EMPTY_PORT = 17021;

/**
 * Pick a Chromium executable. An explicit PLAYWRIGHT_CHROMIUM_EXECUTABLE wins. When the browser build this
 * Playwright version expects is not installed, fall back to the newest cached headless shell of another build;
 * otherwise return undefined so Playwright resolves its own browser (CI installs it).
 */
function chromiumExecutable(): string | undefined {
  const explicit = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"];
  if (explicit) return explicit;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // fall through to the cache lookup
  }
  const cache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (!existsSync(cache)) return undefined;
  const binary =
    process.platform === "linux"
      ? ["chrome-headless-shell-linux64", "chrome-headless-shell"]
      : ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"];
  const builds = readdirSync(cache)
    .filter((name) => /^chromium_headless_shell-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const build of builds) {
    const candidate = path.join(cache, build, ...binary);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const executablePath = chromiumExecutable();
const baseURL = `http://127.0.0.1:${FIXTURE_PORT}`;

export default defineConfig({
  testDir: HERE,
  testMatch: "*.spec.ts",
  globalSetup: path.join(HERE, "global-setup.ts"),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: path.join(ROOT, ".encore", "e2e-results"),
  use: {
    baseURL,
    launchOptions: { executablePath },
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "mobile", use: { viewport: { width: 375, height: 812 }, isMobile: false, hasTouch: false } },
  ],
  webServer: [
    {
      command: `node apps/web/dev/fixture-server.ts --port ${FIXTURE_PORT} --mode fixture`,
      cwd: ROOT,
      url: `http://127.0.0.1:${FIXTURE_PORT}/api/runs`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `node apps/web/dev/fixture-server.ts --port ${EMPTY_PORT} --mode empty`,
      cwd: ROOT,
      url: `http://127.0.0.1:${EMPTY_PORT}/api/runs`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
