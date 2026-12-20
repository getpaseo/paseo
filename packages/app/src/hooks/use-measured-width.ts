import { useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

/**
 * A width reported by `onLayout`, held outside React state. A panel drag reports a new one on
 * every step; a reader re-renders only when what it derives from the width changes.
 */
export interface MeasuredWidthReader {
  /** `select` must return a value that is equal by `Object.is` for widths that look the same. */
  useSelection: <T>(select: (width: number | null) => T) => T;
}

export interface MeasuredWidth extends MeasuredWidthReader {
  set: (width: number) => void;
}

function createMeasuredWidth(initialWidth: number | null): MeasuredWidth {
  const store = createStore<{ width: number | null }>(() => ({ width: initialWidth }));
  return {
    set: (width) => store.setState({ width }),
    useSelection: function useSelection(select) {
      return useStore(store, (state) => select(state.width));
    },
  };
}

export function useMeasuredWidth(initialWidth: number | null = null): MeasuredWidth {
  const [measured] = useState(() => createMeasuredWidth(initialWidth));
  return measured;
}
