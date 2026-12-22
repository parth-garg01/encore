// PROTECTED: test-only barrier client. A no-op unless ENCORE_BARRIER_URL is set.
export type HookName = "H0" | "H1" | "H2" | "H3" | "H4";
export type HookContext = Record<string, string | number | null>;

export async function hook(name: HookName, ctx: HookContext): Promise<void> {
  const base = process.env.ENCORE_BARRIER_URL;
  if (!base) return;
  const res = await fetch(`${base}/barrier`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hook: name, ctx, pid: process.pid, labId: process.env.ENCORE_LAB_ID ?? null }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`Barrier ${name} failed with status ${res.status}`);
}
