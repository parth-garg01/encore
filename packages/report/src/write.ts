import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import type { ReportRecord } from "@encore/contracts";
import { renderHtml, renderJson, renderMarkdown } from "./render.ts";

export type ReportFormat = "json" | "md" | "html";

const FORMATS: readonly ReportFormat[] = ["json", "md", "html"];

/** "html,md,json" -> validated, de-duplicated list in the given order. Throws on unknown or empty input. */
export function parseFormats(s: string): ReportFormat[] {
  const out: ReportFormat[] = [];
  for (const raw of s.split(",")) {
    const f = raw.trim().toLowerCase();
    if (!(FORMATS as readonly string[]).includes(f))
      throw new Error(`unknown report format ${JSON.stringify(raw.trim().slice(0, 32))}; expected json, md or html`);
    if (!out.includes(f as ReportFormat)) out.push(f as ReportFormat);
  }
  return out;
}

function render(report: ReportRecord, format: ReportFormat): string {
  return format === "json" ? renderJson(report) : format === "md" ? renderMarkdown(report) : renderHtml(report);
}

function writeFileAtomic(target: string, content: string): void {
  const tmp = `${target}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o644);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    unlinkSync(tmp);
    throw err;
  }
  closeSync(fd);
  try {
    renameSync(tmp, target);
  } catch (err) {
    unlinkSync(tmp);
    throw err;
  }
}

/** Writes report.json|md|html into runDir via tmp file + fsync + rename. Returns the absolute paths written. */
export function writeReportAtomic(runDir: string, report: ReportRecord, formats: ReportFormat[]): string[] {
  const dir = path.resolve(runDir);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const format of formats) {
    const target = path.join(dir, `report.${format}`);
    writeFileAtomic(target, render(report, format));
    written.push(target);
  }
  try {
    const dfd = openSync(dir, "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // Directory fsync is best effort (not supported on every platform).
  }
  return written;
}
