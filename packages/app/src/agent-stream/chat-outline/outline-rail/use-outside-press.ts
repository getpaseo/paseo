import type { RefObject } from "react";
import type { View } from "react-native";

export interface UseOutsidePressParams {
  insideRef: RefObject<View | null>;
  onOutsidePress: () => void;
}

/**
 * Reports a press outside the outline. Outside the browser nothing reports a press anywhere in the
 * window, so a list the keyboard opened closes on Escape or when focus moves on, and not on a press
 * that moves no focus.
 */
export function useOutsidePress(_params: UseOutsidePressParams): void {}
