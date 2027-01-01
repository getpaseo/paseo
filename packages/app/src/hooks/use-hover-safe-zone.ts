import type { RefObject } from "react";
import type { View } from "react-native";

export interface HoverSafeZoneBridgeHandlers {
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

export interface UseHoverSafeZoneParams {
  enabled: boolean;
  triggerRef: RefObject<View | null>;
  contentRef: RefObject<View | null>;
  onEnterSafeZone: () => void;
  onLeaveSafeZone: () => void;
}

/**
 * Keeps a hover card open while the pointer crosses between trigger and card. Returns pointer
 * handlers for a gap-bridge view on runtimes without global pointer-move tracking, or `null`
 * otherwise.
 */
export function useHoverSafeZone(
  _params: UseHoverSafeZoneParams,
): HoverSafeZoneBridgeHandlers | null {
  return null;
}
