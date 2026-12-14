import { useEffect, useMemo, useRef, type RefObject } from "react";
import type { View, ViewProps } from "react-native";

/**
 * Web: a pointer press or focus move in the embed's DOM claims it, as one claims a workspace pane
 * (`split-container`). Pickers and menus the embed opens draw outside its DOM, so pressing them
 * leaves the claim where it is.
 */
export function useClaimFocusProps(
  claim: () => void,
): Pick<ViewProps, "onStartShouldSetResponderCapture"> & { ref?: RefObject<View | null> } {
  const ref = useRef<View | null>(null);
  useEffect(() => {
    const node: unknown = ref.current;
    if (!(node instanceof HTMLElement)) return undefined;
    node.addEventListener("pointerdown", claim, true);
    node.addEventListener("focusin", claim, true);
    return () => {
      node.removeEventListener("pointerdown", claim, true);
      node.removeEventListener("focusin", claim, true);
    };
  }, [claim]);
  return useMemo(() => ({ ref }), []);
}
