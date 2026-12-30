import { useEffect, type RefObject } from "react";
import type { View } from "react-native";
import { useWindowExit } from "@/hooks/use-window-exit";
import { createHoverSafeZoneTracker, type RectLike } from "@/hooks/hover-safe-zone-tracker";
import type { HoverSafeZoneBridgeHandlers, UseHoverSafeZoneParams } from "./use-hover-safe-zone";

export type { HoverSafeZoneBridgeHandlers, UseHoverSafeZoneParams };

function readRect(ref: RefObject<View | null>): RectLike | null {
  const node = ref.current as unknown as Element | null;
  return node ? node.getBoundingClientRect() : null;
}

/** Web tracks the global pointer against the trigger, bridge, and card rects. */
export function useHoverSafeZone({
  enabled,
  triggerRef,
  contentRef,
  onEnterSafeZone,
  onLeaveSafeZone,
}: UseHoverSafeZoneParams): HoverSafeZoneBridgeHandlers | null {
  useWindowExit({ enabled, onExit: onLeaveSafeZone });

  useEffect(() => {
    if (!enabled) return;

    const tracker = createHoverSafeZoneTracker({
      getTriggerRect: () => readRect(triggerRef),
      getContentRect: () => readRect(contentRef),
      onEnterSafeZone,
      onLeaveSafeZone,
    });

    function handlePointerMove(event: PointerEvent) {
      tracker.pointerMoved(event.clientX, event.clientY);
    }

    document.addEventListener("pointermove", handlePointerMove);
    return () => {
      document.removeEventListener("pointermove", handlePointerMove);
    };
  }, [enabled, triggerRef, contentRef, onEnterSafeZone, onLeaveSafeZone]);

  return null;
}
