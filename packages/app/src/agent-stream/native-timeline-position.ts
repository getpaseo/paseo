import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { createPromptJumpSettleController, PROMPT_JUMP_TOP_INSET_PX } from "./prompt-jump-settle";
import type { ScrollToMessageOptions } from "./strategy";

// Where the timeline's rows are on screen, for jumping to one and for naming the one at the top.
// Both answers come from the list's own positions: native row frames trail a programmatic scroll
// by several frames.

// A region that had to scroll up into view stops this far above the bottom.
const REGION_END_CLEARANCE_PX = 24;

/** The slice of LegendList's ref that placing and reading rows needs. */
export interface NativeTimelineList {
  getState(): {
    scroll: number;
    scrollLength: number;
    contentLength: number;
    positionAtIndex(index: number): number | undefined;
  };
  scrollToIndex(params: {
    index: number;
    animated: boolean;
    viewPosition: number;
    viewOffset: number;
  }): unknown;
  scrollIndexIntoView(params: {
    index: number;
    animated: boolean;
    itemOffset: number;
    itemLength: number;
    viewportMargin: { start: number; end: number };
  }): unknown;
  cancelScroll(): unknown;
}

export interface NativeTimelineGeometry {
  /** The list header above the first row, which the list's row positions leave out. */
  headerHeight: number;
  topOverlayInset: number;
  bottomOverlayInset: number;
}

/** A row's top, measured from the top of the list's viewport. */
function rowTopInViewport(
  list: ReturnType<NativeTimelineList["getState"]>,
  geometry: NativeTimelineGeometry,
  index: number,
): number | undefined {
  const position = list.positionAtIndex(index);
  if (position === undefined) return undefined;
  return geometry.headerHeight + geometry.topOverlayInset + position - list.scroll;
}

/**
 * How far a span at `top` has to scroll to be in view: nothing when it already is, its top to the
 * top margin when it starts above or cannot fit, and otherwise its bottom to the bottom margin.
 */
function distanceIntoView(input: {
  top: number;
  height: number;
  viewportHeight: number;
  margin: { start: number; end: number };
}): number {
  const { top, height, viewportHeight, margin } = input;
  const lowest = viewportHeight - margin.end;
  if (top < margin.start || height > lowest - margin.start) return top - margin.start;
  return Math.max(0, top + height - lowest);
}

/**
 * Scrolls to a message and re-aims every frame until the list has landed on it. The row is found
 * by id each frame, because older history arriving mid-jump moves every index.
 */
export function createNativeMessageJump(input: {
  getList: () => NativeTimelineList | null;
  getRows: () => readonly StreamItem[];
  getGeometry: () => NativeTimelineGeometry;
  requestFrame: (callback: () => void) => number;
  cancelFrame: (frameId: number) => void;
}) {
  let options: ScrollToMessageOptions = {};
  let removeAbortListener: (() => void) | null = null;

  function findTarget(messageId: string) {
    const list = input.getList();
    if (!list) return null;
    const region = options.region?.() ?? null;
    const rows = input.getRows();
    const index = region
      ? rows.findIndex((row) => row.id === region.rowId)
      : rows.findIndex((row) => getStreamItemMessageId(row) === messageId);
    if (index < 0) return null;
    const state = list.getState();
    const geometry = input.getGeometry();
    const rowTop = rowTopInViewport(state, geometry, index);
    if (rowTop === undefined) return null;
    const margin = {
      start: geometry.topOverlayInset + PROMPT_JUMP_TOP_INSET_PX,
      end: geometry.bottomOverlayInset + REGION_END_CLEARANCE_PX,
    };
    return { list, state, geometry, index, region, rowTop, margin };
  }

  function distanceToTarget(messageId: string): number | null {
    const target = findTarget(messageId);
    if (!target) return null;
    const { state, geometry, index, region, rowTop, margin } = target;
    let distance = rowTop - margin.start;
    if (region) {
      distance = distanceIntoView({
        top: rowTop + region.top,
        height: region.height,
        viewportHeight: state.scrollLength,
        margin,
      });
    } else if (options.region) {
      // The spot can only be measured once its row is in view, so bring the row there and wait.
      const rowBottom = rowTopInViewport(state, geometry, index + 1) ?? Number.POSITIVE_INFINITY;
      if (rowTop < state.scrollLength && rowBottom > 0) return null;
    }
    const furthest = Math.max(0, state.contentLength - state.scrollLength);
    return Math.max(-state.scroll, Math.min(distance, furthest - state.scroll));
  }

  function aim(messageId: string): void {
    const target = findTarget(messageId);
    if (!target) return;
    const { list, index, region, margin } = target;
    if (region) {
      void list.scrollIndexIntoView({
        index,
        animated: false,
        itemOffset: region.top,
        itemLength: region.height,
        viewportMargin: margin,
      });
      return;
    }
    void list.scrollToIndex({ index, animated: false, viewPosition: 0, viewOffset: margin.start });
  }

  let activeMessageId = "";
  const settle = createPromptJumpSettleController({
    viewport: {
      // The controller compares a target top with the container's. Here the container is at 0 and
      // the target sits at the landing inset plus whatever is left to scroll.
      findTargetTop(messageId) {
        const distance = distanceToTarget(messageId);
        return distance === null ? null : PROMPT_JUMP_TOP_INSET_PX + distance;
      },
      getContainerTop: () => 0,
      getScrollMetrics() {
        const state = input.getList()?.getState();
        return {
          clientHeight: state?.scrollLength ?? 0,
          scrollHeight: state?.contentLength ?? 0,
          scrollTop: state?.scroll ?? 0,
        };
      },
      // The list owns the offset, so the target is handed to it rather than a pixel position.
      setScrollTop: () => aim(activeMessageId),
      // A drag is reported to the list's owner, which cancels the jump.
      subscribeToUserIntent: () => () => undefined,
    },
    requestFrame: input.requestFrame,
    cancelFrame: input.cancelFrame,
  });

  function cancel(): void {
    removeAbortListener?.();
    removeAbortListener = null;
    if (!settle.isActive()) return;
    settle.cancel();
    void input.getList()?.cancelScroll();
  }

  return {
    /** Returns false when no row draws the message. */
    start(messageId: string, nextOptions: ScrollToMessageOptions = {}): boolean {
      cancel();
      const { signal } = nextOptions;
      if (signal?.aborted) return false;
      if (!input.getRows().some((row) => getStreamItemMessageId(row) === messageId)) return false;
      options = nextOptions;
      activeMessageId = messageId;
      if (signal) {
        signal.addEventListener("abort", cancel, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", cancel);
      }
      settle.start(messageId);
      return true;
    },
    cancel,
  };
}

/**
 * The row being read: the first whose bottom clears the line 8 px below the top, as on web. A row's
 * bottom is the next row's top.
 */
export function readNativeReadingRowId(input: {
  list: NativeTimelineList;
  rows: readonly StreamItem[];
  geometry: NativeTimelineGeometry;
}): string | null {
  const { list, rows, geometry } = input;
  const state = list.getState();
  const line = geometry.topOverlayInset + PROMPT_JUMP_TOP_INSET_PX;
  let first = 0;
  let last = rows.length - 1;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    const bottom = rowTopInViewport(state, geometry, middle + 1);
    if (bottom === undefined || bottom > line) {
      last = middle;
    } else {
      first = middle + 1;
    }
  }
  return rows[first]?.id ?? null;
}
