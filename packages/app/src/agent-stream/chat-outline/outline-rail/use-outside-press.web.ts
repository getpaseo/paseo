import { useEffect } from "react";
import type { UseOutsidePressParams } from "./use-outside-press";

export type { UseOutsidePressParams } from "./use-outside-press";

export function useOutsidePress({ insideRef, onOutsidePress }: UseOutsidePressParams): void {
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const inside = insideRef.current as unknown as HTMLElement | null;
      if (event.target instanceof Node && inside?.contains(event.target)) return;
      onOutsidePress();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [insideRef, onOutsidePress]);
}
