import { z } from "zod";

/** Every persisted or exchanged record carries this version. Bump the major part for incompatible changes. */
export const SCHEMA_VERSION = "encore/1" as const;
export const SchemaVersion = z.literal(SCHEMA_VERSION);

const ID = /^[a-z]{2,10}_[A-Za-z0-9_-]{4,96}$/;
/** Opaque identifiers. Validated everywhere an ID crosses a process, file or HTTP boundary. */
export const RunId = z.string().regex(/^run_[A-Za-z0-9_-]{4,96}$/, "invalid run id");
export const CaseId = z.string().regex(/^case_[A-Za-z0-9_-]{4,96}$/, "invalid case id");
export const FindingId = z.string().regex(/^fnd_[A-Za-z0-9_-]{4,96}$/, "invalid finding id");
export const CandidateId = z.string().regex(/^cand_[A-Za-z0-9_-]{4,96}$/, "invalid candidate id");
export const GenericId = z.string().regex(ID, "invalid id");
export const Sha = z.string().regex(/^[0-9a-f]{40}$/, "expected a full 40-character git SHA");
export const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/, "expected sha256:<hex>");
export const IsoUtc = z
  .string()
  .refine((s) => /Z$/.test(s) && !Number.isNaN(Date.parse(s)), "expected an ISO-8601 UTC timestamp ending in Z");

/** Common metadata (PRD section 5, shared contracts). */
export const Meta = z.object({
  schemaVersion: SchemaVersion,
  runId: RunId,
  at: IsoUtc,
  correlationId: z.string().min(1).max(128),
});
export type Meta = z.infer<typeof Meta>;

export const Hook = z.enum(["H0", "H1", "H2", "H3", "H4"]);
export type Hook = z.infer<typeof Hook>;
export const HOOKS: readonly Hook[] = Hook.options;

export const HOOK_DESCRIPTIONS: Record<Hook, string> = {
  H0: "Before charge: accepted job with no charge",
  H1: "After provider commit, before response: provider committed, worker has no response",
  H2: "After response, before order commit: charge exists and order is missing",
  H3: "After order commit, before receipt: order exists and no receipt delivered",
  H4: "After receipt, before queue completion: all effects exist, job may be delivered again",
};

export const DeliveryPattern = z.enum(["single", "duplicate-sequential", "duplicate-concurrent"]);
export type DeliveryPattern = z.infer<typeof DeliveryPattern>;

export const Revision = z.enum(["baseline", "candidate"]);
export type Revision = z.infer<typeof Revision>;

export const Actor = z.enum(["controller", "scout", "examiner", "maintainer", "lab", "tirion", "sonar", "health", "report"]);
export type Actor = z.infer<typeof Actor>;

/** Wall-clock now as ISO UTC. Injected clocks in tests pass their own. */
export function nowIso(clock: () => number = Date.now): string {
  return new Date(clock()).toISOString();
}
