import {
  useCallback,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { LayoutChangeEvent, Text, View } from "react-native";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { isWeb } from "@/constants/platform";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import { applyOrDeferLayoutUpdate, useLayoutCommitDeferral } from "@/utils/layout-commit-deferral";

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

type MeasuredWidthStore = StoreApi<{ width: number | null }>;
const readerStores = new WeakMap<MeasuredWidthReader, MeasuredWidthStore>();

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
  readerStores.set(measured, store);
  return { measured, store, accept, subscribe };
}

function readWidthFromReader(
  reader: MeasuredWidthReader,
  store: MeasuredWidthStore | undefined,
): number | null {
  if (store) return store.getState().width;
  // Stub readers in tests (e.g. `{ useSelection: (s) => s(700) }`) evaluate synchronously.
  const read = reader.useSelection;
  return read((width) => width);
}

/**
 * Derives one value from two measured widths without subscribing to either raw pixel width.
 * Re-renders only when the derived `Object.is` result changes (e.g. fits vs overflows).
 */
export function useCombinedMeasuredWidthSelection<T>(
  first: MeasuredWidthReader,
  second: MeasuredWidthReader,
  select: (firstWidth: number | null, secondWidth: number | null) => T,
): T {
  const firstStore = readerStores.get(first);
  const secondStore = readerStores.get(second);
  const subscribe = useCallback(
    (listener: () => void) => {
      const stopFirst = firstStore?.subscribe(listener);
      const stopSecond = secondStore?.subscribe(listener);
      return () => {
        stopFirst?.();
        stopSecond?.();
      };
    },
    [firstStore, secondStore],
  );
  const getSnapshot = () =>
    select(readWidthFromReader(first, firstStore), readWidthFromReader(second, secondStore));
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Measures the view in `ref`. What a reader renders is right for the width on the first frame: each
 * commit is measured before it is painted, and a changed selection renders again within that same
 * frame. So draw the unmeasured state as if it fitted, and do not hide it: the wrong frame is never
 * painted.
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
  const [{ measured, store, accept, subscribe }] = useState(() =>
    createMeasuredWidth(initialWidth),
  );
  const deferral = useLayoutCommitDeferral();
  useLayoutEffect(
    () => (onWidthChange ? subscribe(onWidthChange) : undefined),
    [subscribe, onWidthChange],
  );
  useLayoutEffect(() => {
    const nextWidth = readLayoutWidth(ref.current);
    if (nextWidth === null || nextWidth === store.getState().width) return undefined;
    return applyOrDeferLayoutUpdate(deferral, () => accept(nextWidth));
  });
  return measured;
}
