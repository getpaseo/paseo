/**
 * A pointer press also focuses what it lands on. Only keyboard focus should scroll to an element
 * or reveal its controls.
 */
export function focusCameFromKeyboard(target: unknown): boolean {
  return target instanceof Element && target.matches(":focus-visible");
}
