import { useEffect } from "react";
import type { AnchorMoveListenerOptions } from "./anchor-move-listener";

export type { AnchorMoveListenerOptions };

export function containsKeyboardFocus(element: unknown): boolean {
  if (!(element instanceof HTMLElement)) return false;
  const focused = element.ownerDocument.activeElement;
  return focused !== null && focused.matches(":focus-visible") && element.contains(focused);
}

export function useAnchorMoveDismiss({
  enabled,
  triggerRef,
  onDismiss,
  onFocusedScroll,
  dismissOnAnyScroll = false,
  dismissOnResize = false,
}: AnchorMoveListenerOptions): void {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;

    const handleScroll = (event: Event) => {
      const element = triggerRef.current;
      const containsTrigger =
        element instanceof HTMLElement &&
        event.target instanceof Node &&
        event.target.contains(element);
      if (containsTrigger && onFocusedScroll && containsKeyboardFocus(element)) {
        onFocusedScroll();
      } else if (containsTrigger || dismissOnAnyScroll) {
        onDismiss();
      }
    };

    // Element scroll events do not bubble.
    document.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    if (dismissOnResize && typeof window !== "undefined") {
      window.addEventListener("resize", onDismiss);
    }
    return () => {
      document.removeEventListener("scroll", handleScroll, true);
      if (dismissOnResize && typeof window !== "undefined") {
        window.removeEventListener("resize", onDismiss);
      }
    };
  }, [dismissOnAnyScroll, dismissOnResize, enabled, onDismiss, onFocusedScroll, triggerRef]);
}
