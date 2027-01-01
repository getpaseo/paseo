/**
 * GPUI attaches `focusVisible` from its focus-navigation modality tracker onto each focus event's
 * `nativeEvent`, so pointer clicks never reveal keyboard-only controls.
 */
export function focusCameFromKeyboard(event: unknown): boolean {
  if (typeof event !== "object" || event === null) {
    return false;
  }
  const nativeEvent = (event as { nativeEvent?: { focusVisible?: unknown } }).nativeEvent;
  return nativeEvent?.focusVisible === true;
}
