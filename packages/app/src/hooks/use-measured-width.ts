import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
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

interface MeasuredWidthState {
  width: number | null;
  contentKey: string | undefined;
}

type MeasuredWidthStore = StoreApi<MeasuredWidthState>;

interface MeasuredWidthReaderBinding {
  store: MeasuredWidthStore;
  contentKey: string | undefined;
  initialWidth: number | null;
}

const readerBindings = new WeakMap<MeasuredWidthReader, MeasuredWidthReaderBinding>();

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

function resolveBindingWidth(binding: MeasuredWidthReaderBinding): number | null {
  const state = binding.store.getState();
  return state.contentKey === binding.contentKey ? state.width : binding.initialWidth;
}

function createMeasuredWidthHandle(
  store: MeasuredWidthStore,
  onLayout: (event: LayoutChangeEvent) => void,
  contentKey: string | undefined,
  initialWidth: number | null,
): MeasuredWidth {
  const binding: MeasuredWidthReaderBinding = { store, contentKey, initialWidth };
  const measured: MeasuredWidth = {
    onLayout,
    useSelection: function useSelection(select) {
      return useStore(store, (state) =>
        select(state.contentKey === contentKey ? state.width : initialWidth),
      );
    },
  };
  readerBindings.set(measured, binding);
  return measured;
}

function createMeasuredWidthCore(
  initialWidth: number | null,
  initialContentKey: string | undefined,
  onMeasuredRef: RefObject<((width: number) => void) | undefined>,
  latestContentKeyRef: RefObject<string | undefined>,
) {
  const store = createStore<MeasuredWidthState>(() => ({
    width: initialWidth,
    contentKey: initialContentKey,
  }));
  const accept = (width: number | null, contentKey: string | undefined) => {
    if (width === null) return;
    const current = store.getState();
    if (current.width !== width || current.contentKey !== contentKey) {
      store.setState({ width, contentKey });
    }
  };
  const subscribe = (listener: (width: number) => void) =>
    store.subscribe(({ width }) => {
      if (width !== null) listener(width);
    });
  const onLayout = (event: LayoutChangeEvent) => {
    const measured = readMeasuredWidth(event);
    if (measured !== null) {
      onMeasuredRef.current?.(measured);
    }
    accept(measured, latestContentKeyRef.current);
  };
  return { store, accept, subscribe, onLayout };
}

function readWidthFromReader(
  reader: MeasuredWidthReader,
  binding: MeasuredWidthReaderBinding | undefined,
): number | null {
  if (binding) return resolveBindingWidth(binding);
  // Stub readers in tests (e.g. `{ useSelection: (s) => s(700) }`) evaluate synchronously.
  const read = reader.useSelection;
  return read((width) => width);
}

/** Reads the latest committed width for a `MeasuredWidthReader` imperatively without subscribing. */
export function readMeasuredWidthSnapshot(reader: MeasuredWidthReader): number | null {
  const binding = readerBindings.get(reader);
  return binding ? resolveBindingWidth(binding) : null;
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
  const firstBinding = readerBindings.get(first);
  const secondBinding = readerBindings.get(second);
  const firstStore = firstBinding?.store;
  const secondStore = secondBinding?.store;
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
    select(readWidthFromReader(first, firstBinding), readWidthFromReader(second, secondBinding));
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
 * Pass `contentKey` when the measured view stays mounted while its measured content changes across
 * workspace switches: until layout measures the new `contentKey`, readers see `initialWidth`
 * (e.g. a cached or estimated width for the new content) instead of the previous content's width.
 *
 * `onWidthChange` receives every width the readers do, for a consumer outside React such as a
 * worklet. Keep it stable.
 */
export function useMeasuredWidth(
  ref: RefObject<View | null>,
  options: {
    initialWidth?: number | null;
    contentKey?: string;
    onMeasured?: (width: number) => void;
    onWidthChange?: (width: number) => void;
  } = {},
): MeasuredWidth {
  const { initialWidth = null, contentKey, onMeasured, onWidthChange } = options;
  const onMeasuredRef = useRef(onMeasured);
  onMeasuredRef.current = onMeasured;
  const latestContentKeyRef = useRef(contentKey);
  const [{ store, accept, subscribe, onLayout }] = useState(() =>
    createMeasuredWidthCore(initialWidth, contentKey, onMeasuredRef, latestContentKeyRef),
  );
  const measured = useMemo(
    () => createMeasuredWidthHandle(store, onLayout, contentKey, initialWidth),
    [store, onLayout, contentKey, initialWidth],
  );
  const deferral = useLayoutCommitDeferral();
  useLayoutEffect(
    () => (onWidthChange ? subscribe(onWidthChange) : undefined),
    [subscribe, onWidthChange],
  );
  useLayoutEffect(() => {
    latestContentKeyRef.current = contentKey;
    const nextWidth = readLayoutWidth(ref.current);
    if (nextWidth === null) return undefined;
    onMeasuredRef.current?.(nextWidth);
    const current = store.getState();
    if (current.contentKey === contentKey && current.width === nextWidth) return undefined;
    return applyOrDeferLayoutUpdate(deferral, () => accept(nextWidth, contentKey));
  });
  return measured;
}
