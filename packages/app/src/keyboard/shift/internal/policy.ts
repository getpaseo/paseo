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

/**
 * Raw software keyboard height in window coordinates (never subtracting safe-area bottomInset),
 * filtering out closed frames and small iOS accessory/prediction bars.
 */
export function resolveRawKeyboardHeight(input: {
  rawKeyboardHeight: number;
  keyboardProgress: number;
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

  return input.rawKeyboardHeight;
}

/** Adjusts an already filtered raw keyboard height by the safe-area bottom inset. */
export function resolveInsetKeyboardShift(rawHeight: number, bottomInset: number): number {
  "worklet";
  if (!(rawHeight > 0)) {
    return 0;
  }
  return Math.max(0, rawHeight - bottomInset);
}

export function resolveKeyboardShift(input: {
  rawKeyboardHeight: number;
  keyboardProgress: number;
  bottomInset: number;
  isIos: boolean;
  iosMinHeight: number;
}): number {
  "worklet";
  return resolveInsetKeyboardShift(resolveRawKeyboardHeight(input), input.bottomInset);
}

/**
 * Gates the iOS native Animated driver so filtered accessory bars (< 120pt) never bounce controls,
 * while real keyboards remain driven across both opening and closing animations.
 */
export function shouldDriveRawKeyboardLift(input: {
  enabled: boolean;
  reservedRawHeight: number;
}): boolean {
  "worklet";
  return input.enabled && input.reservedRawHeight > 0;
}

/**
 * Distance a window-anchored view (such as the vertical bar's bottom groups) lifts for a raw
 * software keyboard height measured from the window's bottom edge.
 */
export function resolveRawKeyboardLift(input: {
  rawKeyboardHeight: number;
  enabled: boolean;
  bottomClearance: number;
  keyboardGap: number;
}): number {
  "worklet";
  if (!input.enabled || !(input.rawKeyboardHeight > 0)) {
    return 0;
  }
  const netClearance = input.bottomClearance - input.keyboardGap;
  if (netClearance >= 0) {
    return Math.max(0, input.rawKeyboardHeight - netClearance);
  }
  const shortfall = -netClearance;
  return input.rawKeyboardHeight + Math.min(shortfall, input.rawKeyboardHeight);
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
  // The gap opens over the shift's first points, so the view never rises at rest.
  return (
    Math.max(0, input.shift - input.bottomClearance) + Math.min(input.keyboardGap, input.shift)
  );
}

export function shouldReconcileHiddenKeyboardEnd(input: {
  height: number;
  progress: number;
}): boolean {
  "worklet";
  return !(input.height > 0) || !(input.progress > 0);
}
