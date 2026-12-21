import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView,
} from "react-native";
import { createStore, type StoreApi } from "zustand/vanilla";
import { resolveRowWindow, stickyHeadersEqual, type StickyFileHeader } from "./row-window";
import {
  RowWindowModel,
  steppedWidth,
  type RowSize,
  type ScrollStateUpdate,
  type WindowedFile,
} from "./row-window-model";
import type { DiffScrollState } from "./types";

const FALLBACK_VIEWPORT_HEIGHT = 800;

export type StickyHeaderStore = Pick<StoreApi<StickyFileHeader | null>, "subscribe" | "getState">;

// The mounted rows change once per half viewport of scrolling, not on every scroll event.
function windowStep(viewportHeight: number): number {
  return Math.max(1, Math.round(viewportHeight / 2));
}

/** Keeps the mounted part of a diff following its scroll view. */
export function useRowWindow(input: {
  /** The rows of each file at a viewport width. At width 0, rows do not wrap. */
  filesAtWidth: (viewportWidth: number) => readonly WindowedFile[];
  wraps: boolean;
  headerHeight: number;
  bodyBorderHeight: number;
  /** Measured heights are dropped when this or the row width changes. */
  typography: object;
  scrollStateRef?: { current: DiffScrollState };
}) {
  const { filesAtWidth, wraps, headerHeight, bodyBorderHeight, typography } = input;
  const { scrollStateRef } = input;
  const [model] = useState(() => new RowWindowModel(scrollStateRef?.current));
  const [stickyHeaderStore] = useState(() => createStore<StickyFileHeader | null>(() => null));
  const [viewportWidth, setViewportWidth] = useState(0);
  const wrapWidth = wraps ? viewportWidth : 0;
  const files = useMemo(() => filesAtWidth(wrapWidth), [filesAtWidth, wrapWidth]);
  const windowHeight = useWindowDimensions().height;
  const [viewportHeight, setViewportHeight] = useState(windowHeight || FALLBACK_VIEWPORT_HEIGHT);
  const scrollRef = useRef<ScrollView>(null);
  const contentHeightRef = useRef(0);
  // The model keeps the exact offset, so scrolling within a window step renders nothing.
  const [windowOffset, setWindowOffset] = useState(() =>
    model.windowStart(windowStep(viewportHeight)),
  );

  const [measureRevision, setMeasureRevision] = useState(0);
  const geometry = useMemo(() => {
    void measureRevision;
    const frame = { headerHeight, bodyBorderHeight };
    return model.geometry(wraps ? typography : null, files, frame);
  }, [bodyBorderHeight, files, headerHeight, measureRevision, model, typography, wraps]);

  const setStickyHeader = useCallback(
    (next: StickyFileHeader | null) => {
      if (stickyHeadersEqual(stickyHeaderStore.getState(), next)) return;
      stickyHeaderStore.setState(next);
    },
    [stickyHeaderStore],
  );
  const publishScrollState = useCallback(
    (update: ScrollStateUpdate) => {
      if (scrollStateRef) {
        scrollStateRef.current.verticalOffset = update.offset;
        scrollStateRef.current.verticalPosition = update.position;
      }
      setWindowOffset(model.windowStart(windowStep(viewportHeight)));
      setStickyHeader(update.sticky);
    },
    [model, scrollStateRef, setStickyHeader, viewportHeight],
  );
  const applyScroll = useCallback(
    (update: ScrollStateUpdate) => {
      scrollRef.current?.scrollTo({ y: update.offset, animated: false });
      publishScrollState(update);
    },
    [publishScrollState],
  );
  const scrollToFile = useCallback(
    (path: string): boolean => {
      const result = model.focusFile(path);
      if (result.kind === "missing") return false;
      if (result.kind === "scroll") applyScroll(result.update);
      return true;
    },
    [applyScroll, model],
  );

  const isScrollReady = useCallback(
    (contentHeight: number) => contentHeight > 0 && (!wraps || viewportWidth > 0),
    [viewportWidth, wraps],
  );
  useLayoutEffect(() => {
    const { scroll, sticky } = model.commit(
      files,
      geometry,
      isScrollReady(contentHeightRef.current),
    );
    if (scroll) {
      applyScroll(scroll);
    } else {
      setStickyHeader(sticky);
    }
  }, [applyScroll, files, geometry, isScrollReady, model, setStickyHeader]);

  const onRowLayout = useCallback(
    (key: object, size: RowSize) => {
      if (model.measure(typography, key, size)) setMeasureRevision((revision) => revision + 1);
    },
    [model, typography],
  );
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      publishScrollState(model.scrolled(event.nativeEvent.contentOffset.y));
    },
    [model, publishScrollState],
  );
  // The width is kept while rows do not wrap, so turning wrapping on can estimate from it.
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      if (height > 0) {
        setViewportHeight(height);
        setWindowOffset(model.windowStart(windowStep(height)));
      }
      if (width > 0) setViewportWidth(steppedWidth(width));
    },
    [model],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      contentHeightRef.current = height;
      const update = model.setScrollReady(isScrollReady(height));
      if (update) applyScroll(update);
    },
    [applyScroll, isScrollReady, model],
  );

  const rowWindow = useMemo(
    () =>
      resolveRowWindow(geometry, {
        offset: windowOffset,
        length: viewportHeight + windowStep(viewportHeight),
        overscan: viewportHeight,
      }),
    [geometry, viewportHeight, windowOffset],
  );
  return {
    rowWindow,
    stickyHeaderStore,
    scrollRef,
    scrollToFile,
    onScroll,
    onLayout,
    onContentSizeChange,
    onRowLayout,
  };
}
