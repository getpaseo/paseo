import { isNative } from "./platform";

export interface TouchTimingCapabilities {
  /** Fire tactile `expo-haptics` feedback on touch interactions. */
  supportsTouchHaptics: boolean;
  /** Require a stationary long-press delay to arm drag or open context menus. */
  usesTouchLongPressHold: boolean;
  /** A mouse button press commits a row press on press-down, as Cmd+1/2/3 does, not on release. */
  commitsPressOnPointerDown: boolean;
}

export function resolveTouchTiming(input: { isNative: boolean }): TouchTimingCapabilities {
  return {
    supportsTouchHaptics: input.isNative,
    usesTouchLongPressHold: input.isNative,
    commitsPressOnPointerDown: !input.isNative,
  };
}

const TOUCH_TIMING = resolveTouchTiming({ isNative });

export const supportsTouchHaptics = TOUCH_TIMING.supportsTouchHaptics;
export const usesTouchLongPressHold = TOUCH_TIMING.usesTouchLongPressHold;
export const commitsPressOnPointerDown = TOUCH_TIMING.commitsPressOnPointerDown;
