/**
 * Order by UTF-16 code units, exactly as `sort()` without a comparator. Digests, journal keys and fingerprints depend on this
 * order; `localeCompare` would make them depend on the locale of the machine.
 */
export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** Without the slashes at the end. `/\/+$/` takes quadratic time on a long run of slashes. */
export function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
}
