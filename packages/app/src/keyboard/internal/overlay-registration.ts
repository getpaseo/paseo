import type { ResolvedOverlayRegistration } from "./overlay-contract";
import { useLayoutEffect, useRef } from "react";
import { overlays, type OverlayEntry } from "./overlays";

export function isRestoringOverlayFocus(): boolean {
  return false;
}

const setScope = (_node: unknown) => {};
export function useOverlayKeys(input: ResolvedOverlayRegistration) {
  const current = useRef(input);
  current.current = input;
  const activeEntryRef = useRef<OverlayEntry | null>(null);
  const keysSignature = input.keys.join("\0");

  useLayoutEffect(() => {
    if (!input.active) return;
    const entry: OverlayEntry = {
      manageFocus: input.manageFocus,
      getLayer: () => current.current.layer,
      getKeys: () => current.current.keys,
      onKeyDown: (event) => current.current.onKeyDown(event),
    };
    activeEntryRef.current = entry;
    const remove = overlays.register(entry);
    return () => {
      activeEntryRef.current = null;
      remove();
    };
  }, [input.active, input.manageFocus]);

  useLayoutEffect(() => {
    if (!input.active || !activeEntryRef.current) return;
    overlays.notifyKeysChanged(activeEntryRef.current);
  }, [input.active, keysSignature]);

  return setScope;
}
