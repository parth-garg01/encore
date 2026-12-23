import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { chromiumExecutable } from "./chromium.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const FIXTURE_PORT = 17020;
const EMPTY_PORT = 17021;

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
