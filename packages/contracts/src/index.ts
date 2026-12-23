export * from "./common.ts";
export * from "./states.ts";
export * from "./records.ts";
export * from "./handoffs.ts";
export * from "./manifest.ts";
export * from "./sanitize.ts";
export * from "./ids.ts";
export * from "./text.ts";
export type * from "./adapter.ts";

import type { z } from "zod";
import { SCHEMA_VERSION } from "./common.ts";

/** Reject records from an incompatible schema major version before parsing anything else. */
export function assertCompatibleSchema(record: unknown): void {
  const v = (record as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (v !== SCHEMA_VERSION) {
    throw new Error(
      `incompatible schemaVersion ${typeof v === "string" ? JSON.stringify(v.slice(0, 32)) : String(v)}; expected ${SCHEMA_VERSION}`,
    );
  }
}

/** Parse with a schema after a version check; throws a readable error. */
export function parseRecord<T extends z.ZodType>(schema: T, record: unknown): z.infer<T> {
  assertCompatibleSchema(record);
  const r = schema.safeParse(record);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}
