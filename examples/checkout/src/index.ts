export const PACKAGE = "@encore/example-checkout";

export { submitOrder, enqueueDelivery, validateOrderInput } from "./api.ts";
export type { ApiDeps, DeliveryResult, QueueLike, SubmitResult } from "./api.ts";
export { processCheckoutJob } from "./worker.ts";
export type { CheckoutDeps, CheckoutJobData, CheckoutJobLike, CheckoutResult } from "./worker.ts";
export { JOB_ATTEMPTS, JOB_BACKOFF, LOCK_DURATION_MS, STALLED_INTERVAL_MS, MAX_STALLED_COUNT, loadConfig } from "./config.ts";
