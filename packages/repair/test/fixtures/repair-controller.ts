// A stand-in for the controller process: runs one repair attempt until a test kills it.
import { runRepair } from "../../src/repair.ts";
import type { RepairRequest } from "@encore/contracts";

const { req, runDir, tirionBin } = JSON.parse(process.argv[2] ?? "{}") as { req: RepairRequest; runDir: string; tirionBin: string };
await runRepair(req, { runDir, tirionBin, runRegressionTest: async () => ({ passed: false, failureKind: "other", output: "" }) });
