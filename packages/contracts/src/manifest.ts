import { z } from "zod";
import { Hook, SchemaVersion, Sha } from "./common.ts";
import { Invariant } from "./records.ts";

/** The only adapter format Encore supports (PRD 6.1 point 6). */
export const SUPPORTED_ADAPTERS = ["bullmq-checkout@1"] as const;
export const SUPPORTED_SEED_FACTORIES = ["checkout-orders@1"] as const;

const RelPath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.startsWith("/") && !/^[A-Za-z]:/.test(p), "must be a relative path")
  .refine((p) => !p.split(/[\\/]/).includes(".."), "must not contain '..'")
  .refine((p) => !/^[a-z][a-z0-9+.-]*:/i.test(p), "must not be a URL")
  .refine((p) => /^[A-Za-z0-9_./-]+$/.test(p), "only letters, digits, '_', '-', '.', '/' are allowed");

/**
 * Target manifest. Deliberately declarative: there is no field for a command,
 * script or URL, and unknown keys are rejected (`strictObject`).
 */
export const TargetManifest = z.strictObject({
  schemaVersion: SchemaVersion,
  adapterId: z.enum(SUPPORTED_ADAPTERS),
  name: z.string().regex(/^[a-z0-9-]{2,64}$/),
  /** Directory of the target, relative to the manifest file. */
  sourceRoot: RelPath,
  /** Pinned source revision. `"HEAD"` is resolved and pinned at run start. */
  sourceRevision: z.union([Sha, z.literal("HEAD")]),
  entry: z.strictObject({
    worker: RelPath,
    api: RelPath,
    migrations: RelPath,
  }),
  hooks: z.array(Hook).min(1),
  seedFactory: z.enum(SUPPORTED_SEED_FACTORIES),
  expectedEffects: z.array(z.enum(["charge", "order", "receipt"])).min(1),
  invariants: z.array(Invariant).min(1),
  /** Paths a repair may edit, relative to sourceRoot. Everything else is read-only for Tirion. */
  editablePaths: z.array(RelPath).min(1).max(20),
  /** Paths that must never change in a candidate (checker inputs, hooks, provider, migrations of the ledger). */
  protectedPaths: z.array(RelPath).default([]),
  limits: z.strictObject({
    caseTimeoutMs: z.number().int().min(1000).max(600_000),
    maxOrdersPerCase: z.number().int().min(1).max(20),
    maxAttemptsPerJob: z.number().int().min(1).max(10),
  }),
});
export type TargetManifest = z.infer<typeof TargetManifest>;

export class ManifestError extends Error {
  override name = "ManifestError";
  readonly issues: string[];
  constructor(message: string, issues: string[]) {
    super(message);
    this.issues = issues;
  }
}

/** Parse untrusted manifest JSON. Throws ManifestError with actionable messages. */
export function parseManifest(raw: unknown): TargetManifest {
  if (raw !== null && typeof raw === "object" && "adapterId" in raw) {
    const id = (raw as { adapterId: unknown }).adapterId;
    if (typeof id === "string" && !(SUPPORTED_ADAPTERS as readonly string[]).includes(id)) {
      throw new ManifestError(
        `Unsupported adapter "${id.slice(0, 64)}". Encore supports: ${SUPPORTED_ADAPTERS.join(", ")}. See docs/adapter-guide.md.`,
        ["adapterId"],
      );
    }
  }
  const result = TargetManifest.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ManifestError(`Incompatible manifest: ${issues.join("; ")}`, issues);
  }
  return result.data;
}

/** A manifest after the lab has resolved paths (realpath, symlink-escape checked) and pinned the revision. */
export interface TargetManifestResolved {
  manifest: TargetManifest;
  manifestPath: string;
  /** Absolute, realpath-resolved source root. */
  sourceDir: string;
  /** Pinned 40-char SHA. */
  sourceSha: string;
  /** sha256:<hex> of the canonical manifest JSON. */
  digest: string;
}
