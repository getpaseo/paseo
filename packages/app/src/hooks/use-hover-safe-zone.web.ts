import { useEffect, type RefObject } from "react";
import type { View } from "react-native";
import { useWindowExit } from "@/hooks/use-window-exit";
import { createHoverSafeZoneTracker, type RectLike } from "@/hooks/hover-safe-zone-tracker";
import type { UseHoverSafeZoneParams } from "./use-hover-safe-zone";

export type { UseHoverSafeZoneParams };

/** Web tracks the global pointer against the trigger, bridge, and card rects. */
export const usesHoverSafeZoneBridge = false;

function readRect(ref: RefObject<View | null>): RectLike | null {
  const node = ref.current as unknown as Element | null;
  return node ? node.getBoundingClientRect() : null;
}

export function useHoverSafeZone({
  enabled,
  triggerRef,
  contentRef,
  onEnterSafeZone,
  onLeaveSafeZone,
}: UseHoverSafeZoneParams): void {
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
}
