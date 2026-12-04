import { useEffect, type RefObject } from "react";
import type { View } from "react-native";

/**
 * Runs `onPointerDown` before any descendant handles a press. React Native Web does not forward
 * `onPointerDownCapture` from a View, so the listener attaches to the DOM node.
 */
export function usePointerDownCapture(
  ref: RefObject<View | null>,
  onPointerDown: (() => void) | null,
): void {
  useEffect(() => {
    const node = ref.current as unknown as HTMLElement | null;
    if (!node || !onPointerDown) return;
    node.addEventListener("pointerdown", onPointerDown, { capture: true });
    return () => node.removeEventListener("pointerdown", onPointerDown, { capture: true });
  }, [onPointerDown, ref]);
}
