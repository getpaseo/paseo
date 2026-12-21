import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView,
} from "react-native";
import {
  resolveRowWindow,
  resolveStickyFileHeader,
  stickyHeadersEqual,
  type StickyFileHeader,
} from "./row-window";
import { RowWindowModel, steppedWidth, type RowSize, type WindowedFile } from "./row-window-model";
import type { DiffScrollState } from "./types";

const FALLBACK_VIEWPORT_HEIGHT = 800;

export interface StickyHeaderStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => StickyFileHeader | null;
}

class StickyHeaderTracker implements StickyHeaderStore {
  private current: StickyFileHeader | null = null;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): StickyFileHeader | null => this.current;

  update(next: StickyFileHeader | null): void {
    if (stickyHeadersEqual(this.current, next)) return;
    this.current = next;
    for (const listener of this.listeners) listener();
  }
}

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
  const [stickyHeaderStore] = useState(() => new StickyHeaderTracker());
  const [viewportWidth, setViewportWidth] = useState(0);
  const wrapWidth = wraps ? viewportWidth : 0;
  const files = useMemo(() => filesAtWidth(wrapWidth), [filesAtWidth, wrapWidth]);
  const windowHeight = useWindowDimensions().height;
  const [viewportHeight, setViewportHeight] = useState(windowHeight || FALLBACK_VIEWPORT_HEIGHT);
  const scrollRef = useRef<ScrollView>(null);
  const contentHeightRef = useRef(0);
  const viewportWidthRef = useRef(0);
  viewportWidthRef.current = viewportWidth;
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
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;
  const filesRef = useRef(files);
  filesRef.current = files;

  const syncStickyHeader = useCallback(
    (offset: number) => {
      stickyHeaderStore.update(resolveStickyFileHeader(geometryRef.current, offset));
    },
    [stickyHeaderStore],
  );

  const recordScroll = useCallback(
    (offset: number) => {
      const position = model.scrolled(offset);
      if (scrollStateRef) {
        scrollStateRef.current.verticalOffset = offset;
        scrollStateRef.current.verticalPosition = position;
      }
      setWindowOffset(model.windowStart(windowStep(viewportHeight)));
      syncStickyHeader(offset);
    },
    [model, scrollStateRef, syncStickyHeader, viewportHeight],
  );
  const moveTo = useCallback(
    (offset: number) => {
      scrollRef.current?.scrollTo({ y: offset, animated: false });
      recordScroll(offset);
    },
    [recordScroll],
  );
  const scrollToFile = useCallback(
    (path: string): boolean => {
      const defer = contentHeightRef.current <= 0;
      const offset = model.targetFileOffset(path, filesRef.current, geometryRef.current, defer);
      if (offset === null) return false;
      scrollRef.current?.scrollTo({ y: offset, animated: false });
      if (defer) {
        setWindowOffset(model.windowStart(windowStep(viewportHeight)));
        syncStickyHeader(offset);
      } else {
        recordScroll(offset);
      }
      return true;
    },
    [model, recordScroll, syncStickyHeader, viewportHeight],
  );
  useLayoutEffect(() => {
    const offset = model.commit(files, geometry);
    if (offset !== null) {
      moveTo(offset);
      return;
    }
    const readyToRestore = contentHeightRef.current > 0 && (!wraps || viewportWidth > 0);
    const restored = readyToRestore ? model.restore() : null;
    if (restored !== null) {
      moveTo(restored);
      return;
    }
    syncStickyHeader(model.scrollOffset());
  }, [files, geometry, model, moveTo, syncStickyHeader, viewportWidth, wraps]);

  const onRowLayout = useCallback(
    (key: object, size: RowSize) => {
      if (model.measure(typography, key, size)) setMeasureRevision((revision) => revision + 1);
    },
    [model, typography],
  );
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      recordScroll(event.nativeEvent.contentOffset.y);
    },
    [recordScroll],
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
      const readyToRestore = height > 0 && (!wraps || viewportWidthRef.current > 0);
      const offset = readyToRestore ? model.restore() : null;
      if (offset !== null) moveTo(offset);
    },
    [model, moveTo, wraps],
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
