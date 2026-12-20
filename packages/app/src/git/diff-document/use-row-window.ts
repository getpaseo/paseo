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
  rowAnchorAt,
  rowAnchorOffset,
  type RowAnchor,
  type RowWindowGeometry,
} from "./row-window";
import type { DiffScrollState } from "./types";

const FALLBACK_VIEWPORT_HEIGHT = 800;
// Wrap estimates follow the width in steps, so a resize drag does not recompute them per pixel.
const WRAP_WIDTH_STEP = 16;

export interface MeasurableRow {
  /** Identifies the row's content across renders; a measured height follows it. */
  key: object;
  /** Exact for rows of fixed height, a guess for rows that wrap until they are measured. */
  estimatedHeight: number;
}

/**
 * Keeps the mounted part of a diff following its scroll view. Rows that wrap report their height
 * once mounted, and the line at the top of the viewport stays put when a height differs from what
 * stood in for it.
 */
export function useRowWindow(input: {
  /** The rows of each file at a viewport width. At width 0, rows do not wrap. */
  filesAtWidth: (viewportWidth: number) => ReadonlyArray<readonly MeasurableRow[]>;
  wraps: boolean;
  headerHeight: number;
  bodyBorderHeight: number;
  /** Measured heights are dropped when this or `wraps` changes. */
  typography: object;
  scrollStateRef?: { current: DiffScrollState };
}) {
  const { filesAtWidth, wraps, headerHeight, bodyBorderHeight, typography } = input;
  const { scrollStateRef } = input;
  const [viewportWidth, setViewportWidth] = useState(0);
  const wrapWidth = wraps ? viewportWidth : 0;
  const files = useMemo(() => filesAtWidth(wrapWidth), [filesAtWidth, wrapWidth]);
  const windowHeight = useWindowDimensions().height;
  const [viewportHeight, setViewportHeight] = useState(windowHeight || FALLBACK_VIEWPORT_HEIGHT);
  // The mounted rows change once per half viewport of scrolling, not on every scroll event.
  const step = Math.max(1, Math.round(viewportHeight / 2));
  const scrollRef = useRef<ScrollView>(null);
  const offsetRef = useRef(scrollStateRef?.current.verticalOffset ?? 0);
  const pendingRestoreRef = useRef<number | null>(offsetRef.current > 0 ? offsetRef.current : null);
  const [scrolledTo, setScrolledTo] = useState(offsetRef.current);
  const windowOffset = Math.floor(scrolledTo / step) * step;

  const measured = useMemo(
    () => ({ typography, wraps, heights: new WeakMap<object, number>() }),
    [typography, wraps],
  );
  const [measureRevision, setMeasureRevision] = useState(0);
  // The height each row currently has in the geometry, measured or estimated.
  const modeledRef = useRef(new WeakMap<object, number>());
  const geometry = useMemo<RowWindowGeometry>(() => {
    void measureRevision;
    return {
      headerHeight,
      bodyBorderHeight,
      files: files.map((rows) =>
        rows.map((row) => {
          const height = measured.heights.get(row.key) ?? row.estimatedHeight;
          modeledRef.current.set(row.key, height);
          return height;
        }),
      ),
    };
  }, [bodyBorderHeight, files, headerHeight, measureRevision, measured]);
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;
  const anchorRef = useRef<{ row: RowAnchor; offset: number } | null>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    anchorRef.current = null;
    // Move by what the rows above grew, so scrolling done since the measurement is kept.
    const grown = rowAnchorOffset(geometry, anchor.row) - anchor.offset;
    if (Math.abs(grown) < 1) return;
    offsetRef.current += grown;
    scrollRef.current?.scrollTo({ y: offsetRef.current, animated: false });
  }, [geometry]);

  const onRowLayout = useCallback(
    (key: object, height: number) => {
      const modeled = modeledRef.current.get(key);
      measured.heights.set(key, height);
      if (modeled !== undefined && Math.abs(modeled - height) < 0.5) return;
      if (pendingRestoreRef.current === null && !anchorRef.current) {
        const offset = offsetRef.current;
        const row = rowAnchorAt(geometryRef.current, offset);
        anchorRef.current = row ? { row, offset } : null;
      }
      setMeasureRevision((revision) => revision + 1);
    },
    [measured],
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.y;
      offsetRef.current = offset;
      if (scrollStateRef) scrollStateRef.current.verticalOffset = offset;
      setScrolledTo(offset);
    },
    [scrollStateRef],
  );
  // The width is kept while rows do not wrap, so turning wrapping on can estimate from it.
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (height > 0) setViewportHeight(height);
    if (width > 0) setViewportWidth(Math.floor(width / WRAP_WIDTH_STEP) * WRAP_WIDTH_STEP);
  }, []);
  const onContentSizeChange = useCallback((_width: number, height: number) => {
    const pendingRestore = pendingRestoreRef.current;
    if (pendingRestore !== null && height > 0) {
      pendingRestoreRef.current = null;
      scrollRef.current?.scrollTo({ y: pendingRestore, animated: false });
    }
  }, []);

  const rowWindow = useMemo(
    () =>
      resolveRowWindow(geometry, {
        offset: windowOffset,
        length: viewportHeight + step,
        overscan: viewportHeight,
      }),
    [geometry, step, viewportHeight, windowOffset],
  );
  return { rowWindow, scrollRef, onScroll, onLayout, onContentSizeChange, onRowLayout };
}
