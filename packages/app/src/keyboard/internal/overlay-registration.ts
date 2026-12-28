import type { ResolvedOverlayRegistration } from "./overlay-contract";
import { useLayoutEffect, useRef } from "react";
import { overlays } from "./overlays";

export function isRestoringOverlayFocus(): boolean {
  return false;
}

const setScope = (_node: unknown) => {};
export function useOverlayKeys(input: ResolvedOverlayRegistration) {
  const current = useRef(input);
  current.current = input;
  useLayoutEffect(() => {
    if (!input.active) return;
    return overlays.register({
      manageFocus: input.manageFocus,
      getLayer: () => current.current.layer,
      getKeys: () => current.current.keys,
      onKeyDown: (event) => current.current.onKeyDown(event),
    });
  }, [input.active, input.manageFocus]);
  return setScope;
}
