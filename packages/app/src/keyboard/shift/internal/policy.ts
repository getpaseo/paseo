export const DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT = 120;

/** Reserve both endpoints during motion so content cannot grow into a closing IME. */
export function reserveKeyboardLayoutShift(input: {
  current: number;
  target: number;
  phase: "start" | "end";
}): number {
  "worklet";
  return input.phase === "start" ? Math.max(input.current, input.target) : input.target;
}

export function resolveKeyboardShift(input: {
  rawKeyboardHeight: number;
  keyboardProgress: number;
  bottomInset: number;
  isIos: boolean;
  iosMinHeight: number;
}): number {
  "worklet";

  if (!(input.keyboardProgress > 0) || !(input.rawKeyboardHeight > 0)) {
    return 0;
  }

  // iOS can report a small accessory/prediction bar height during touch focus.
  // Treat that as non-keyboard so layouts don't "bounce" while interacting.
  if (input.isIos && input.rawKeyboardHeight < input.iosMinHeight) {
    return 0;
  }

  return Math.max(0, input.rawKeyboardHeight - input.bottomInset);
}

export function resolveKeyboardOverlap(shift: number, bottomClearance: number): number {
  "worklet";
  return Math.max(0, shift - bottomClearance);
}

/** Distance a KeyboardTranslateView lifts its content for a given keyboard shift. */
export function resolveKeyboardLift(input: {
  shift: number;
  enabled: boolean;
  bottomClearance: number;
  keyboardGap: number;
}): number {
  "worklet";
  if (!input.enabled) return 0;
  const overlap = resolveKeyboardOverlap(input.shift, input.bottomClearance);
  return overlap + Math.min(input.keyboardGap, overlap);
}

export function shouldReconcileHiddenKeyboardEnd(input: {
  height: number;
  progress: number;
}): boolean {
  "worklet";
  return !(input.height > 0) || !(input.progress > 0);
}

export function resolveViewportClearance(input: {
  windowHeight: number;
  windowBottomInset: number;
  viewportBottom: number;
}): number {
  return Math.max(0, input.windowHeight - input.windowBottomInset - input.viewportBottom);
}

export function resolveBottomClearance(
  viewport: number,
  input: { localClearance?: number; bottomClearance?: number },
) {
  return input.bottomClearance ?? viewport + (input.localClearance ?? 0);
}
