import { useMemo } from "react";
import type { HoverSafeZoneBridgeHandlers, UseHoverSafeZoneParams } from "./use-hover-safe-zone";

export type { HoverSafeZoneBridgeHandlers, UseHoverSafeZoneParams };

/**
 * GPUI dispatches `topPointerMove` to the view under the pointer rather than globally over
 * `box-none` space, so return pointer handlers that HoverCard attaches to its gap bridge and
 * card surface.
 */
export function useHoverSafeZone({
  onEnterSafeZone,
  onLeaveSafeZone,
}: UseHoverSafeZoneParams): HoverSafeZoneBridgeHandlers | null {
  return useMemo(
    () => ({ onPointerEnter: onEnterSafeZone, onPointerLeave: onLeaveSafeZone }),
    [onEnterSafeZone, onLeaveSafeZone],
  );
}
