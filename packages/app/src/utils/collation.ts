// `String.prototype.localeCompare` builds a collator on every call. On Hermes that construction
// dominates a sort over a few hundred names, so comparisons that run in bulk share one collator.
const textCollator = new Intl.Collator();
const baseTextCollator = new Intl.Collator(undefined, { sensitivity: "base" });
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The order of `left.localeCompare(right)`. */
export function compareText(left: string, right: string): number {
  return textCollator.compare(left, right);
}

/** Ignores case and accents while keeping the default ordering of digits. */
export function compareTextAtBaseSensitivity(left: string, right: string): number {
  return baseTextCollator.compare(left, right);
}

/** Display-name order: ignores case and accents, and sorts embedded numbers by value. */
export function compareNames(left: string, right: string): number {
  return nameCollator.compare(left, right);
}
