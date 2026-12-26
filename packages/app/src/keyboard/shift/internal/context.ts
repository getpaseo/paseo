import { createContext, useContext } from "react";
import type { View } from "react-native";
import type { SharedValue } from "react-native-reanimated";
import { measureInWindow } from "./measure";

export interface KeyboardShiftContextValue {
  shift: SharedValue<number>;
  /** Raw software keyboard height in window points (never bottomInset-subtracted). */
  rawKeyboardHeight: SharedValue<number>;
  /** Space reserved at keyboard boundaries, never updated by animation frames. */
  layoutShift: SharedValue<number>;
  isMoving: SharedValue<boolean>;
  bottomInset: SharedValue<number>;
}

export const KeyboardShiftContext = createContext<KeyboardShiftContextValue | null>(null);

/**
 * The shift the keyboard is at, or is moving to. React state, where the shared values
 * above are not: it changes when a keyboard motion starts and ends, never per frame.
 */
export const KeyboardTargetShiftContext = createContext(0);

/**
 * The raw keyboard height (in window points, without subtracting bottom safe-area inset) the
 * keyboard is at or moving to. Changes only on keyboard motion start/end boundaries.
 */
export const KeyboardTargetRawHeightContext = createContext(0);

/** Read the target raw software keyboard height without subtracting bottom safe-area inset. */
export function useTargetRawKeyboardHeight(): number {
  return useContext(KeyboardTargetRawHeightContext);
}

/** How the nearest KeyboardTranslateView moves its descendants with the keyboard. */
export interface KeyboardTranslation {
  enabled: boolean;
  bottomClearance: number;
  keyboardGap: number;
}

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the nearest KeyboardTranslateView tells the content it moves. */
export interface KeyboardTranslationScope {
  translation: KeyboardTranslation;
  /**
   * The element's window rect with the keyboard closed, whatever the keyboard is doing
   * now; null once the element or the translate view has unmounted.
   */
  measureAtRest: (element: View) => Promise<WindowRect | null>;
}

/** Views outside a KeyboardTranslateView stay put. */
export const KeyboardTranslationContext = createContext<KeyboardTranslationScope>({
  translation: { enabled: false, bottomClearance: 0, keyboardGap: 0 },
  measureAtRest: measureInWindow,
});

/** Read the app-wide keyboard inset without loading its native provider implementation. */
export function useKeyboardShift(): KeyboardShiftContextValue {
  const context = useContext(KeyboardShiftContext);
  if (!context) {
    throw new Error("useKeyboardShift must be used inside KeyboardShiftProvider");
  }
  return context;
}
