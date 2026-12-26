import { useCallback } from "react";
import { useOverlayKeys, type KeyboardInputEvent } from "@/keyboard";
import { OVERLAY_Z } from "@/lib/overlay-root";

const ESCAPE_OVERLAY_KEYS = ["Escape"] as const;
const DND_ESCAPE_OVERLAY_LAYER = OVERLAY_Z.tooltip + 1000;

/**
 * Claims Escape above modals and desktop Settings while a drag or keyboard reorder is active,
 * so the first Escape cancels the active drag/lift and a second Escape closes the enclosing surface.
 */
export function useDragEscapeOverlay(options: {
  name: string;
  active: boolean;
  onEscape: () => boolean;
}): void {
  const { name, active, onEscape } = options;
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      if (!onEscape()) return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    [onEscape],
  );
  useOverlayKeys({
    name,
    keys: ESCAPE_OVERLAY_KEYS,
    active,
    layer: DND_ESCAPE_OVERLAY_LAYER,
    manageFocus: false,
    onKeyDown: handleKeyDown,
  });
}
