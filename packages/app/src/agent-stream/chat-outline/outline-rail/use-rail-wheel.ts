import type { RefObject } from "react";
import type { View, ViewProps } from "react-native";

export interface RailWheelEvent {
  deltaY: number;
  /** 0 pixels, 1 lines, 2 pages. */
  deltaMode: number;
}

export interface UseRailWheelParams {
  enabled: boolean;
  railRef: RefObject<View | null>;
  onWheel: (event: RailWheelEvent) => void;
}

/**
 * Takes the wheel while the pointer is on the rail, so nothing underneath scrolls. Spread the
 * returned props on the rail. Phones and tablets have no wheel to take.
 */
export function useRailWheel(_params: UseRailWheelParams): ViewProps {
  return {};
}
