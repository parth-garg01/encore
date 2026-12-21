// Schema compatibility check run by `npm run check`.
// Parses every shared fixture with the frozen contracts so an incompatible change fails fast.
import { readFileSync } from "node:fs";
import { EventRecord, OrderInput, parseManifest, SCHEMA_VERSION } from "@encore/contracts";

const dir = new URL("../packages/contracts/fixtures/", import.meta.url);
const read = (n: string) => JSON.parse(readFileSync(new URL(n, dir), "utf8"));

const problems: string[] = [];
try {
  parseManifest(read("manifest.checkout.json"));
} catch (e) {
  problems.push(`manifest.checkout.json: ${(e as Error).message}`);
}
for (const [k, v] of Object.entries(read("orders.json"))) {
  if (k.startsWith("_")) continue;
  const r = OrderInput.safeParse(v);
  if (!r.success) problems.push(`orders.json#${k}: ${r.error.message}`);
}
for (const e of read("sample-events.json").events) {
  const r = EventRecord.safeParse(e);
  if (!r.success) problems.push(`sample-events.json#${e.seq}: ${r.error.message}`);
  else if (!r.data.fixture) problems.push(`sample-events.json#${e.seq}: fixture events must set fixture:true`);
}
if (problems.length) {
  console.error(`contract check failed (${SCHEMA_VERSION}):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`contract check ok (${SCHEMA_VERSION})`);
