import { useEffect } from "react";
import type { WindowExitParams } from "./use-window-exit";

// The pointer or focus has left the window: `pointerout` with no related target, or window blur.
// Neither fires a `pointerleave` on the hovered element, so hover surfaces dismiss through this.
export function useWindowExit({ enabled, onExit }: WindowExitParams): void {
  useEffect(() => {
    if (!enabled) return;

    function handlePointerOut(event: PointerEvent) {
      if (event.relatedTarget === null) {
        onExit();
      }
    }

    window.addEventListener("pointerout", handlePointerOut);
    window.addEventListener("blur", onExit);
    return () => {
      window.removeEventListener("pointerout", handlePointerOut);
      window.removeEventListener("blur", onExit);
    };
  }, [enabled, onExit]);
}
