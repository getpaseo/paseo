import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { ScrollView } from "react-native";
import {
  useAnimatedScrollHandler,
  useDerivedValue,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { captureScrollAnchor, resolveRelayoutScrollTop, shouldApplyRelayoutScroll } from "./model";
import type { DiffDocumentModel, DiffScrollAnchor, DiffScrollState } from "./types";
import { maxDiffScrollTop } from "./viewport";

/** Native rounds offsets and heights to whole pixels, which is under one point on every density. */
const NATIVE_ROUNDING = 1;

interface DiffLayout {
  model: DiffDocumentModel;
  viewportHeight: number;
  contentInsetBottom: number;
}

/** An offset the diff asked for that the scroll view has not reported reaching. */
interface ScrollRequest {
  offset: number;
  sent: boolean;
}

export interface NativeDiffScroll {
  /** Where the scroll view last reported being. */
  scrollTop: SharedValue<number>;
  /** The offset to draw content for: the requested one until the scroll view reaches it. */
  drawnTop: SharedValue<number>;
  /** `drawnTop`, from the React Native thread. */
  readDrawnTop: () => number;
  /** The line at the top of the laid-out diff, to hold still through the next layout. */
  captureAnchor: () => DiffScrollAnchor | null;
  /** Call in the commit that lays a diff out. Restores the saved offset, then keeps its line still. */
  layOut: (next: DiffLayout) => void;
  scrollTo: (offset: number) => void;
  onScroll: ReturnType<typeof useAnimatedScrollHandler>;
  onContentSizeChange: (width: number, height: number) => void;
}

/**
 * The vertical scroll of a native diff. The scroll view owns the offset: this asks for one and
 * believes only what is reported back.
 *
 * Android runs a frame's view commands before it mounts that frame's views, so a scroll sent from
 * the commit that grows the content is clamped to the old height. A request waits for the content
 * it needs to be mounted.
 */
export function useNativeScroll({
  scrollRef,
  scrollStateRef,
}: {
  scrollRef: RefObject<Pick<ScrollView, "scrollTo"> | null>;
  scrollStateRef?: { current: DiffScrollState };
}): NativeDiffScroll {
  const savedOffset = scrollStateRef?.current.verticalOffset ?? 0;
  const scrollTop = useSharedValue(0);
  const request = useSharedValue<ScrollRequest | null>(
    savedOffset > 0 ? { offset: savedOffset, sent: false } : null,
  );
  const drawnTop = useDerivedValue(() => request.value?.offset ?? scrollTop.value);
  const layoutRef = useRef<DiffLayout | null>(null);
  const mountedHeightRef = useRef(0);
  const mountFrameRef = useRef<number | null>(null);

  const readDrawnTop = useCallback(
    () => request.get()?.offset ?? scrollTop.get(),
    [request, scrollTop],
  );

  const sendRequest = useCallback(() => {
    const pending = request.get();
    const layout = layoutRef.current;
    if (!pending || pending.sent || !layout) return;
    const reachable = mountedHeightRef.current - layout.viewportHeight;
    if (pending.offset > reachable + NATIVE_ROUNDING) return;
    request.set({ offset: pending.offset, sent: true });
    scrollRef.current?.scrollTo({ y: pending.offset, animated: false });
  }, [request, scrollRef]);

  const scrollTo = useCallback(
    (offset: number) => {
      const layout = layoutRef.current;
      if (!layout) return;
      const { model, viewportHeight, contentInsetBottom } = layout;
      const target = Math.min(
        offset,
        maxDiffScrollTop(model.height, viewportHeight, contentInsetBottom),
      );
      const scrolling = request.get()?.sent === true;
      if (!scrolling && !shouldApplyRelayoutScroll(scrollTop.get(), target)) {
        request.set(null);
        return;
      }
      request.set({ offset: target, sent: false });
      sendRequest();
    },
    [request, scrollTop, sendRequest],
  );

  const layOut = useCallback(
    (next: DiffLayout) => {
      if (next.model.height === 0) return;
      const previous = layoutRef.current?.model;
      layoutRef.current = next;
      if (previous === next.model) return;
      const top = readDrawnTop();
      scrollTo(previous ? resolveRelayoutScrollTop(previous, next.model, top) : top);
    },
    [readDrawnTop, scrollTo],
  );

  const captureAnchor = useCallback(() => {
    const model = layoutRef.current?.model;
    return model ? captureScrollAnchor(model, readDrawnTop()) : null;
  }, [readDrawnTop]);

  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      // The size arrives once content is laid out, which is before it is mounted. Frame callbacks
      // run after the mount in the same native frame.
      if (mountFrameRef.current !== null) cancelAnimationFrame(mountFrameRef.current);
      mountFrameRef.current = requestAnimationFrame(() => {
        mountFrameRef.current = null;
        mountedHeightRef.current = height;
        sendRequest();
      });
    },
    [sendRequest],
  );
  useEffect(
    () => () => {
      if (mountFrameRef.current !== null) cancelAnimationFrame(mountFrameRef.current);
    },
    [],
  );

  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      const { y } = event.contentOffset;
      scrollTop.value = y;
      const pending = request.value;
      if (pending && (pending.sent || Math.abs(y - pending.offset) <= NATIVE_ROUNDING)) {
        request.value = null;
      }
    },
    onBeginDrag: () => {
      request.value = null;
    },
  });

  useLayoutEffect(() => {
    if (!scrollStateRef) return;
    const state = scrollStateRef.current;
    return () => {
      state.verticalOffset = readDrawnTop();
    };
  }, [readDrawnTop, scrollStateRef]);

  return {
    scrollTop,
    drawnTop,
    readDrawnTop,
    captureAnchor,
    layOut,
    scrollTo,
    onScroll,
    onContentSizeChange,
  };
}
