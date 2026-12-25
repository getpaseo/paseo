import { useLayoutEffect, useState, type RefObject } from "react";
import type { LayoutChangeEvent, Text, View } from "react-native";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { isWeb } from "@/constants/platform";
import { readMeasuredWidth } from "@/hooks/use-container-width";

/**
 * A measured width, held outside React state. A panel drag reports a new one on every step; a
 * reader re-renders only when what it derives from the width changes.
 */
export interface MeasuredWidthReader {
  /**
   * `select` must return a value that is equal by `Object.is` for widths that look the same. The
   * width is null while the view has never been laid out, which on screen is never painted.
   */
  useSelection: <T>(select: (width: number | null) => T) => T;
}

export interface MeasuredWidth extends MeasuredWidthReader {
  /** Goes on the measured view, for the resizes that come without a render of its owner. */
  onLayout: (event: LayoutChangeEvent) => void;
}

/**
 * The width `view` was laid out with, read synchronously. Call it from a layout effect, where the
 * layout of the commit being made is known and nothing of it is painted yet. Null when the view is
 * not laid out, as in a retained panel that is hidden.
 *
 * It is the width `onLayout` reports: transforms do not change it, and only the web rounds it.
 */
export function readLayoutWidth(view: View | Text | null): number | null {
  if (view === null) return null;
  let width = 0;
  if (isWeb) {
    width = (view as unknown as HTMLElement).offsetWidth;
  } else {
    view.measureLayout(view, (_left, _top, measured) => {
      width = measured;
    });
  }
  return width > 0 ? width : null;
}

function createMeasuredWidth(initialWidth: number | null) {
  const store = createStore<{ width: number | null }>(() => ({ width: initialWidth }));
  const accept = (width: number | null) => {
    if (width !== null && width !== store.getState().width) store.setState({ width });
  };
  const subscribe = (listener: (width: number) => void) =>
    store.subscribe(({ width }) => {
      if (width !== null) listener(width);
    });
  const measured: MeasuredWidth = {
    onLayout: (event) => accept(readMeasuredWidth(event)),
    useSelection: function useSelection(select) {
      return useStore(store, (state) => select(state.width));
    },
  };
  return { measured, accept, subscribe };
}

/**
 * Measures the view in `ref`. What a reader renders is right for the width on the first frame: each
 * commit is measured before it is painted, and a changed selection renders again within that same
 * frame. So draw the unmeasured state as if it fitted, and do not hide it; a view that hides itself
 * until it is measured is one Android has to create and take away again (docs/android.md).
 *
 * The measured width must not depend on what the readers render, or measuring never settles.
 *
 * `onWidthChange` receives every width the readers do, for a consumer outside React such as a
 * worklet. Keep it stable.
 */
export function useMeasuredWidth(
  ref: RefObject<View | null>,
  options: { initialWidth?: number; onWidthChange?: (width: number) => void } = {},
): MeasuredWidth {
  const { initialWidth = null, onWidthChange } = options;
  const [{ measured, accept, subscribe }] = useState(() => createMeasuredWidth(initialWidth));
  useLayoutEffect(
    () => (onWidthChange ? subscribe(onWidthChange) : undefined),
    [subscribe, onWidthChange],
  );
  useLayoutEffect(() => accept(readLayoutWidth(ref.current)));
  return measured;
}
