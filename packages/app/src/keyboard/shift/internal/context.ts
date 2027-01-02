import { createContext, useContext, type ReactNode } from "react";
import type { View, ViewProps } from "react-native";
import type { SharedValue } from "react-native-reanimated";
import { measureInWindow } from "./measure";

export interface RawKeyboardTranslateViewProps extends ViewProps {
  children: ReactNode;
  enabled?: boolean;
  /** Space between the view's resting bottom edge and the bottom of the window. */
  bottomClearance?: number;
  /** Minimum gap kept between the view's bottom edge and the top of an open keyboard. */
  keyboardGap?: number;
}

export interface KeyboardShiftContextValue {
  shift: SharedValue<number>;
  /** Raw keyboard height in window points (not `bottomInset`-subtracted), updated on the UI thread. */
  rawHeight: SharedValue<number>;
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

export interface KeyboardRawHeightState {
  /** Raw keyboard height at the current or target endpoint (0 when closing or closed). */
  readonly target: number;
  /**
   * Reserved raw keyboard height: jumps immediately on open and stays reserved through dismissal
   * so window-anchored layouts never expand back into navigation while still lifted.
   */
  readonly reserved: number;
}

const DEFAULT_RAW_HEIGHT_STATE: KeyboardRawHeightState = { target: 0, reserved: 0 };

/**
 * Raw keyboard height state updated at keyboard motion boundaries (never per frame).
 */
export const KeyboardRawHeightContext =
  createContext<KeyboardRawHeightState>(DEFAULT_RAW_HEIGHT_STATE);

/** Overrides the raw keyboard height state for subtrees under test. */
export const KeyboardRawHeightProvider = KeyboardRawHeightContext.Provider;

/** Read `{ target, reserved }` raw keyboard heights in window points (0 when closed). */
export function useRawKeyboardHeightState(): KeyboardRawHeightState {
  return useContext(KeyboardRawHeightContext);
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
