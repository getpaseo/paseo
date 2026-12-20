import { useState } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";

/**
 * A width reported by `onLayout`, held outside React state. A panel drag reports a new one on
 * every step; a reader re-renders only when what it derives from the width changes.
 */
export interface MeasuredWidth {
  set: (width: number) => void;
  store: StoreApi<{ width: number | null }>;
}

function createMeasuredWidth(initialWidth: number | null): MeasuredWidth {
  const store = createStore<{ width: number | null }>(() => ({ width: initialWidth }));
  return { set: (width) => store.setState({ width }), store };
}

export function useMeasuredWidth(initialWidth: number | null = null): MeasuredWidth {
  const [measured] = useState(() => createMeasuredWidth(initialWidth));
  return measured;
}

/** `select` must return a value that is equal by `Object.is` for widths that look the same. */
export function useMeasuredWidthSelection<T>(
  measured: MeasuredWidth,
  select: (width: number | null) => T,
): T {
  return useStore(measured.store, (state) => select(state.width));
}
