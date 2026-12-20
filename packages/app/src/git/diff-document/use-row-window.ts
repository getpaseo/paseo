import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView,
} from "react-native";
import { resolveRowWindow } from "./row-window";
import { RowWindowModel, steppedWidth, type RowSize, type WindowedFile } from "./row-window-model";
import type { DiffScrollState } from "./types";

const FALLBACK_VIEWPORT_HEIGHT = 800;

// The mounted rows change once per half viewport of scrolling, not on every scroll event.
function windowStep(viewportHeight: number): number {
  return Math.max(1, Math.round(viewportHeight / 2));
}

function stepStart(offset: number, viewportHeight: number): number {
  const step = windowStep(viewportHeight);
  return Math.floor(offset / step) * step;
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
  const [viewportWidth, setViewportWidth] = useState(0);
  const wrapWidth = wraps ? viewportWidth : 0;
  const files = useMemo(() => filesAtWidth(wrapWidth), [filesAtWidth, wrapWidth]);
  const windowHeight = useWindowDimensions().height;
  const [viewportHeight, setViewportHeight] = useState(windowHeight || FALLBACK_VIEWPORT_HEIGHT);
  const scrollRef = useRef<ScrollView>(null);
  // The exact offset stays out of state, so scrolling within a window step renders nothing.
  const offsetRef = useRef(scrollStateRef?.current.verticalOffset ?? 0);
  const [windowOffset, setWindowOffset] = useState(() =>
    stepStart(offsetRef.current, viewportHeight),
  );

  const [measureRevision, setMeasureRevision] = useState(0);
  const geometry = useMemo(() => {
    void measureRevision;
    const frame = { headerHeight, bodyBorderHeight };
    return model.geometry(wraps ? typography : null, files, frame);
  }, [bodyBorderHeight, files, headerHeight, measureRevision, model, typography, wraps]);

  const recordScroll = useCallback(
    (offset: number) => {
      offsetRef.current = offset;
      const position = model.scrolled(offset);
      if (scrollStateRef) {
        scrollStateRef.current.verticalOffset = offset;
        scrollStateRef.current.verticalPosition = position;
      }
      setWindowOffset(stepStart(offset, viewportHeight));
    },
    [model, scrollStateRef, viewportHeight],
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
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (height > 0) {
      setViewportHeight(height);
      setWindowOffset(stepStart(offsetRef.current, height));
    }
    if (width > 0) setViewportWidth(steppedWidth(width));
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
        length: viewportHeight + windowStep(viewportHeight),
        overscan: viewportHeight,
      }),
    [geometry, viewportHeight, windowOffset],
  );
  return { rowWindow, scrollRef, onScroll, onLayout, onContentSizeChange, onRowLayout };
}
