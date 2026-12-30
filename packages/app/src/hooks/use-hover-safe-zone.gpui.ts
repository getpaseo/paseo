import type { UseHoverSafeZoneParams } from "./use-hover-safe-zone";

export type { UseHoverSafeZoneParams };

/**
 * GPUI dispatches `topPointerMove` to the view under the pointer rather than globally over
 * `box-none` space, so HoverCard spans the trigger-to-card gap with a pointer-reactive bridge view.
 */
export const usesHoverSafeZoneBridge = true;

export function useHoverSafeZone(_params: UseHoverSafeZoneParams): void {}
