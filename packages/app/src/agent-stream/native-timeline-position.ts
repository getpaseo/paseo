import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import {
  createPromptJumpSettleController,
  PROMPT_JUMP_POSITION_TOLERANCE_PX,
  PROMPT_JUMP_TOP_INSET_PX,
} from "./prompt-jump-settle";
import type { ScrollToMessageOptions } from "./strategy";

// Where the timeline's rows are on screen, for jumping to one and for naming the one at the top.
// Both answers come from the list's own positions: native row frames trail a programmatic scroll
// by several frames.

// A region that had to scroll up into view stops this far above whatever covers the bottom.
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
  }): Promise<void>;
  cancelScroll(): unknown;
}

export interface NativeTimelineGeometry {
  /** The list header above the first row, which the list's row positions leave out. */
  headerHeight: number;
  /** Content padding above the header, which the list's row positions leave out too. */
  topPadding: number;
  /** How far down from its top the viewport is hidden. */
  topClearance: number;
  bottomOverlayInset: number;
  /** How far up from its bottom floating controls can hide the viewport. */
  bottomControlCover: number;
}

/** A row's top, measured from the top of the list's viewport. */
function rowTopInViewport(
  list: ReturnType<NativeTimelineList["getState"]>,
  geometry: NativeTimelineGeometry,
  index: number,
): number | undefined {
  const position = list.positionAtIndex(index);
  if (position === undefined) return undefined;
  return geometry.headerHeight + geometry.topPadding + position - list.scroll;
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
  onActiveChange?: (active: boolean) => void;
}) {
  let options: ScrollToMessageOptions = {};
  let removeAbortListener: (() => void) | null = null;
  let pendingScroll: Promise<void> | null = null;
  let lastAimedScroll = 0;
  let scrollToken = 0;

  function clearPendingScroll(): void {
    scrollToken += 1;
    pendingScroll = null;
    lastAimedScroll = 0;
  }

  function trackPendingScroll(result: Promise<void>, aimedScroll: number): void {
    clearPendingScroll();
    const token = scrollToken;
    pendingScroll = result;
    lastAimedScroll = aimedScroll;
    const onSettled = () => {
      if (scrollToken !== token) return;
      pendingScroll = null;
      lastAimedScroll = 0;
    };
    result.then(onSettled, onSettled);
  }

  function isScrollPending(): boolean {
    if (pendingScroll === null) return false;
    const list = input.getList();
    if (!list) return false;
    return Math.abs(list.getState().scroll - lastAimedScroll) <= PROMPT_JUMP_POSITION_TOLERANCE_PX;
  }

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
    return { list, state, geometry, index, region, rowTop };
  }

  function distanceToTarget(messageId: string): number | null {
    const target = findTarget(messageId);
    if (!target) return null;
    const { state, geometry, index, region, rowTop } = target;
    const margin = {
      start: geometry.topClearance + PROMPT_JUMP_TOP_INSET_PX,
      end:
        Math.max(geometry.bottomOverlayInset, geometry.bottomControlCover) +
        REGION_END_CLEARANCE_PX,
    };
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

  /** The list takes an offset from a row, so it is told where the row should end up. */
  function aim(messageId: string, distance: number): void {
    const target = findTarget(messageId);
    if (!target) return;
    const aimedScroll = target.state.scroll;
    const result = target.list.scrollToIndex({
      index: target.index,
      animated: false,
      viewPosition: 0,
      viewOffset: target.rowTop - distance,
    });
    trackPendingScroll(result, aimedScroll);
  }

  const settle = createPromptJumpSettleController({
    viewport: {
      measureDistance: distanceToTarget,
      scrollTowardTarget: aim,
      isScrollPending,
    },
    requestFrame: input.requestFrame,
    cancelFrame: input.cancelFrame,
    onActiveChange(active) {
      if (!active) clearPendingScroll();
      input.onActiveChange?.(active);
    },
  });

  function cancel(): void {
    removeAbortListener?.();
    removeAbortListener = null;
    clearPendingScroll();
    if (!settle.isActive()) return;
    settle.cancel();
    void input.getList()?.cancelScroll();
  }

  return {
    /** Returns false when no row draws the message. */
    start(messageId: string, nextOptions: ScrollToMessageOptions = {}): boolean {
      const hadPendingScroll = pendingScroll !== null || settle.isActive();
      removeAbortListener?.();
      removeAbortListener = null;
      clearPendingScroll();
      const { signal } = nextOptions;
      if (signal?.aborted) {
        cancel();
        return false;
      }
      if (!input.getRows().some((row) => getStreamItemMessageId(row) === messageId)) {
        cancel();
        return false;
      }
      // Cancel any queued request in LegendList when superseding so a deferred earlier jump cannot
      // execute after an already-aligned replacement finishes without issuing a new scrollToIndex.
      if (hadPendingScroll) {
        void input.getList()?.cancelScroll();
      }
      options = nextOptions;
      if (signal) {
        signal.addEventListener("abort", cancel, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", cancel);
      }
      settle.start(messageId);
      // Dispatch the first scroll synchronously (after the list's layout effect) so jumps do not
      // wait a full frame before moving the viewport.
      const initialDistance = distanceToTarget(messageId);
      if (
        initialDistance !== null &&
        Math.abs(initialDistance) > PROMPT_JUMP_POSITION_TOLERANCE_PX
      ) {
        aim(messageId, initialDistance);
      }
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
  const line = geometry.topClearance + PROMPT_JUMP_TOP_INSET_PX;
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

/** The row's edges measured from the reading line, or null before the list has placed it. */
export function nativeRowFromReadingLine(input: {
  list: NativeTimelineList;
  rows: readonly StreamItem[];
  geometry: NativeTimelineGeometry;
  rowId: string;
}): { top: number; bottom: number } | null {
  const { list, rows, geometry, rowId } = input;
  const index = rows.findIndex((row) => row.id === rowId);
  if (index < 0) return null;
  const state = list.getState();
  const top = rowTopInViewport(state, geometry, index);
  if (top === undefined) return null;
  const bottom = rowTopInViewport(state, geometry, index + 1) ?? Number.POSITIVE_INFINITY;
  return { top: top - geometry.topClearance, bottom: bottom - geometry.topClearance };
}
