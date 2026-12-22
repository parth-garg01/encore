import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

/**
 * Pick a Chromium executable. An explicit PLAYWRIGHT_CHROMIUM_EXECUTABLE wins. When the browser build this
 * Playwright version expects is not installed, fall back to the newest cached headless shell of another build;
 * otherwise return undefined so Playwright resolves its own browser (CI installs it).
 */
export function chromiumExecutable(): string | undefined {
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

/** True when the browser suite has a Chromium to start. */
export function chromiumInstalled(): boolean {
  try {
    return existsSync(chromiumExecutable() ?? chromium.executablePath());
  } catch {
    return false;
  }
}
