import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView,
} from "react-native";
import { resolveRowWindow } from "./row-window";
import { RowWindowModel, type WindowedFile } from "./row-window-model";
import type { DiffScrollState } from "./types";

const FALLBACK_VIEWPORT_HEIGHT = 800;
// Wrap estimates follow the width in steps, so a resize drag does not recompute them per pixel.
const WRAP_WIDTH_STEP = 16;

/** Keeps the mounted part of a diff following its scroll view. */
export function useRowWindow(input: {
  /** The rows of each file at a viewport width. At width 0, rows do not wrap. */
  filesAtWidth: (viewportWidth: number) => readonly WindowedFile[];
  wraps: boolean;
  headerHeight: number;
  bodyBorderHeight: number;
  /** Measured heights are dropped when this or `wraps` changes. */
  typography: object;
  scrollStateRef?: { current: DiffScrollState };
}) {
  const { filesAtWidth, wraps, headerHeight, bodyBorderHeight, typography } = input;
  const { scrollStateRef } = input;
  const [model] = useState(() => new RowWindowModel(scrollStateRef?.current));
  const [viewportWidth, setViewportWidth] = useState(0);
  const wrapWidth = wraps ? viewportWidth : 0;
  const files = useMemo(() => filesAtWidth(wrapWidth), [filesAtWidth, wrapWidth]);
  const windowHeight = useWindowDimensions().height;
  const [viewportHeight, setViewportHeight] = useState(windowHeight || FALLBACK_VIEWPORT_HEIGHT);
  // The mounted rows change once per half viewport of scrolling, not on every scroll event.
  const step = Math.max(1, Math.round(viewportHeight / 2));
  const scrollRef = useRef<ScrollView>(null);
  const [scrolledTo, setScrolledTo] = useState(scrollStateRef?.current.verticalOffset ?? 0);
  const windowOffset = Math.floor(scrolledTo / step) * step;

  const layout = useMemo(() => ({ typography, wraps }), [typography, wraps]);
  const [measureRevision, setMeasureRevision] = useState(0);
  const geometry = useMemo(() => {
    void measureRevision;
    return model.geometry(layout, files, { headerHeight, bodyBorderHeight });
  }, [bodyBorderHeight, files, headerHeight, layout, measureRevision, model]);

  const recordScroll = useCallback(
    (offset: number) => {
      const position = model.scrolled(offset);
      if (scrollStateRef) {
        scrollStateRef.current.verticalOffset = offset;
        scrollStateRef.current.verticalPosition = position;
      }
      setScrolledTo(offset);
    },
    [model, scrollStateRef],
  );
  const moveTo = useCallback(
    (offset: number) => {
      scrollRef.current?.scrollTo({ y: offset, animated: false });
      recordScroll(offset);
    },
    [recordScroll],
  );
  useLayoutEffect(() => {
    const offset = model.commit(files, geometry);
    if (offset !== null) moveTo(offset);
  }, [files, geometry, model, moveTo]);

  const onRowLayout = useCallback(
    (key: object, height: number) => {
      if (model.measure(layout, key, height)) setMeasureRevision((revision) => revision + 1);
    },
    [layout, model],
  );
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      recordScroll(event.nativeEvent.contentOffset.y);
    },
    [recordScroll],
  );
  // The width is kept while rows do not wrap, so turning wrapping on can estimate from it.
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (height > 0) setViewportHeight(height);
    if (width > 0) setViewportWidth(Math.floor(width / WRAP_WIDTH_STEP) * WRAP_WIDTH_STEP);
  }, []);
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const offset = height > 0 ? model.restore() : null;
      if (offset !== null) moveTo(offset);
    },
    [model, moveTo],
  );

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
