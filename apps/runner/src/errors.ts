/** An external operation could not be reconciled after a crash; the run pauses instead of repeating it. */
export class PausedOperationError extends Error {
  override name = "PausedOperationError";
  key: string;
  constructor(key: string, reason: string) {
    super(`operation ${key} is paused: ${reason}`);
    this.key = key;
  }
}

/** The source revision or manifest changed since the run started; the run is not resumed. */
export class SourceMismatchError extends Error {
  override name = "SourceMismatchError";
}

/** A run, case or finding does not exist. */
export class RunNotFoundError extends Error {
  override name = "RunNotFoundError";
}

/** Bad flag, bad value or bad configuration. */
export class ConfigError extends Error {
  override name = "ConfigError";
}
