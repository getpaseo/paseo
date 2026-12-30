import type { RefObject } from "react";
import type { View } from "react-native";

export interface UseHoverSafeZoneParams {
  enabled: boolean;
  triggerRef: RefObject<View | null>;
  contentRef: RefObject<View | null>;
  onEnterSafeZone: () => void;
  onLeaveSafeZone: () => void;
}

/** Whether HoverCard renders a hit-testable gap bridge instead of a global pointermove listener. */
export const usesHoverSafeZoneBridge = false;

export function useHoverSafeZone(_params: UseHoverSafeZoneParams): void {}
