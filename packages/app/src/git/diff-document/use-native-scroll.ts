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
  /** The offset `layOut` would draw a diff at, so the lines there can be readied first. */
  offsetFor: (model: DiffDocumentModel) => number;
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

  const canReach = useCallback((offset: number) => {
    const viewportHeight = layoutRef.current?.viewportHeight ?? 0;
    return offset <= mountedHeightRef.current - viewportHeight + NATIVE_ROUNDING;
  }, []);

  const sendRequest = useCallback(
    (offset: number) => {
      request.set({ offset, sent: true });
      scrollRef.current?.scrollTo({ y: offset, animated: false });
    },
    [request, scrollRef],
  );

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
      // Decides from the target, as a shared value reads back its old value until the UI thread runs.
      if (canReach(target)) sendRequest(target);
      else request.set({ offset: target, sent: false });
    },
    [canReach, request, scrollTop, sendRequest],
  );

  const offsetFor = useCallback(
    (model: DiffDocumentModel) => {
      const previous = layoutRef.current?.model;
      const top = readDrawnTop();
      return previous ? resolveRelayoutScrollTop(previous, model, top) : top;
    },
    [readDrawnTop],
  );

  const layOut = useCallback(
    (next: DiffLayout) => {
      if (next.model.height === 0) return;
      if (layoutRef.current?.model === next.model) {
        layoutRef.current = next;
        return;
      }
      const offset = offsetFor(next.model);
      layoutRef.current = next;
      scrollTo(offset);
    },
    [offsetFor, scrollTo],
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
        const pending = request.get();
        if (pending && !pending.sent && canReach(pending.offset)) sendRequest(pending.offset);
      });
    },
    [canReach, request, sendRequest],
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
    offsetFor,
    layOut,
    scrollTo,
    onScroll,
    onContentSizeChange,
  };
}
