import { useEffect, useMemo, useRef, type RefObject } from "react";
import type { View, ViewProps } from "react-native";

/**
 * Web: a pointer press or focus move in the view's DOM claims it, for a workspace pane or an agent
 * embed. Pickers and menus the view opens draw outside its DOM, so pressing them leaves the claim
 * where it is. `accepts` leaves out targets that must not claim, such as a pane's buttons.
 */
export function useClaimFocusProps(
  claim: () => void,
  accepts?: (target: EventTarget | null) => boolean,
): Pick<ViewProps, "onStartShouldSetResponderCapture"> & { ref?: RefObject<View | null> } {
  const ref = useRef<View | null>(null);
  useEffect(() => {
    const node: unknown = ref.current;
    if (!(node instanceof HTMLElement)) return undefined;
    const handleEvent = (event: Event) => {
      if (!accepts || accepts(event.target)) claim();
    };
    node.addEventListener("pointerdown", handleEvent, true);
    node.addEventListener("focusin", handleEvent, true);
    return () => {
      node.removeEventListener("pointerdown", handleEvent, true);
      node.removeEventListener("focusin", handleEvent, true);
    };
  }, [claim, accepts]);
  return useMemo(() => ({ ref }), []);
}
