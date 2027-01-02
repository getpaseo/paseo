/**
 * A pointer press also focuses what it lands on. Only keyboard focus should scroll to an element
 * or reveal its controls.
 */
export function focusCameFromKeyboard(event: unknown): boolean {
  const target =
    typeof event === "object" && event !== null
      ? (event as { target?: unknown }).target
      : undefined;
  return target instanceof Element && target.matches(":focus-visible");
}
