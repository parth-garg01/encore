# Adapter guide

An adapter is the part of Encore that knows how to run one kind of target: which processes to start, how to submit work, and where to look for the effects afterwards. This build has one, `bullmq-checkout@1`. If a manifest names any other adapter, Encore refuses it and points here.

So there are two situations. Either your target can take the shape of the checkout example, and you only write a manifest, or it can't, and someone has to write a second adapter.

## Using the existing adapter

Start from `examples/checkout`. The lab doesn't guess anything about your code, so the target has to provide the following.

**Processes.** The lab runs the `worker` and `api` files from the manifest with Node, plus `provider/server.ts` in the source root. That last path is fixed. Each process prints one JSON line with `"ready": true` when it can take work, and the API and provider include their `port` in it. All configuration arrives through the environment; the table in `examples/checkout/README.md` lists the variables.

**API.** `POST /orders` accepts an order and queues it. `POST /orders/:id/deliveries` queues the same order again, which is how duplicate deliveries are tested.

**Tables.** The lab applies every `*.sql` file in the `migrations` directory to an empty Postgres database, then reads `order_inputs`, `queue_messages`, `job_attempts` and `orders` with its own queries. Charges and receipts come from the provider's SQLite ledger. Keep the column names used in `examples/checkout/migrations/001_init.sql` and `examples/checkout/provider/ledger.ts`.

**Hooks.** A hook is a point where the lab can hold the worker and kill it. Your code calls `hook(name, context)` from `src/lab-hooks.ts`, and the call does nothing unless `ENCORE_BARRIER_URL` is set. The context must carry the `orderId`, or the lab can't match the hold to an order.

| Hook | Where the call belongs |
|---|---|
| H0 | In the worker, before the charge |
| H1 | In the provider, after it commits the charge and before it answers |
| H2 | In the worker, after the charge answer and before the order insert |
| H3 | In the worker, after the order insert and before the receipt |
| H4 | In the worker, after the receipt and before the job completes |

A hook that is never reached makes the case inconclusive. It does not count as a pass.

## Writing the manifest

Copy `examples/checkout/encore.manifest.json` and change what differs. The manifest is plain data. It has no field for a command, a script or a URL, and an unknown key is an error.

- `sourceRoot` is relative to the manifest and must stay inside the same Git repository. Symlinks that lead out of it are refused.
- `sourceRevision` is a full commit SHA or `"HEAD"`. Encore pins `HEAD` when the run starts.
- `editablePaths` lists what a repair may change. Everything else is read-only for Tirion.
- `protectedPaths` lists what a repair must never change. Put the hooks, the provider, the test harness and the manifest itself here. A repair that could edit them could pass by breaking the check.
- `limits` caps the time per case, the orders per case and the attempts per job.

Check it before you spend a run on it:

```
npm run encore -- run --manifest path/to/encore.manifest.json --dry-run
```

This validates the manifest and prints the plan without creating anything.

## Adding an adapter

A target with other queues, tables or effects needs code. There is no plugin system: an adapter is a change to this repository.

1. Add the new ID to `SUPPORTED_ADAPTERS` in `packages/contracts/src/manifest.ts`, and a seed factory to `SUPPORTED_SEED_FACTORIES` if the orders don't fit.
2. Widen `adapterId` in the `LabAdapter` interface in `packages/contracts/src/adapter.ts`, then implement the interface. `up` starts shared services, `runCase` runs one case on a fresh dataset and returns an `Observation`, and `down` removes only what belongs to that run. `packages/lab/src/lab.ts` is the working example.
3. Choose the adapter where the runner loads the lab, in `apps/runner/src/deps.ts`. Today it always loads the checkout lab.
4. Check the case, hook and invariant types in `packages/contracts/src`. They are written for a checkout (charges, orders, receipts), so a different kind of effect needs new invariants, and the report has to learn to print them.

Two rules hold for any adapter. The verdict comes from what the lab reads in the database and the ledger, never from what the worker or a model says about itself. And if the lab couldn't observe something, the verdict is `inconclusive` or `blocked`, because a missing observation is not a pass.

Test it against a target with a known bug first. An adapter that can't find a duplicate charge you planted won't find one you didn't.
