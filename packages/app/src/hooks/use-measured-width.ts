import { useState, useSyncExternalStore } from "react";

/**
 * A width reported by `onLayout`, held outside React state. A panel drag reports a new one on
 * every step; a reader re-renders only when what it derives from the width changes.
 */
export interface MeasuredWidth {
  set: (width: number) => void;
  get: () => number | null;
  subscribe: (listener: () => void) => () => void;
}

function createMeasuredWidth(initialWidth: number | null): MeasuredWidth {
  let width = initialWidth;
  const listeners = new Set<() => void>();
  return {
    set: (next) => {
      if (next === width) return;
      width = next;
      for (const listener of listeners) listener();
    },
    get: () => width,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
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
  const getSelection = () => select(measured.get());
  return useSyncExternalStore(measured.subscribe, getSelection, getSelection);
}
