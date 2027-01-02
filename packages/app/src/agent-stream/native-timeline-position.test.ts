import { describe, expect, it } from "vitest";
import { createFakeFrames } from "@/test-utils/fake-frames";
import type { StreamItem } from "@/types/stream";
import {
  createNativeMessageJump,
  readNativeReadingRowId,
  type NativeTimelineGeometry,
  type NativeTimelineList,
} from "./native-timeline-position";
import type { MessageRegion } from "./strategy";

const HEADER = 32;
const VIEWPORT = 400;
const ROW = 100;

function row(id: string): StreamItem {
  return { kind: "user_message", id, text: id, timestamp: new Date(0) };
}

function rows(count: number, prefix = "m"): StreamItem[] {
  return Array.from({ length: count }, (_, index) => row(`${prefix}${index}`));
}

/**
 * A list of fixed-height rows that scrolls the way LegendList does: row positions leave out the
 * header and the content's top padding.
 */
function createTimeline(initialRows: StreamItem[], geometry: Partial<NativeTimelineGeometry> = {}) {
  const insets = {
    headerHeight: HEADER,
    topPadding: 0,
    topClearance: 0,
    bottomOverlayInset: 0,
    bottomControlCover: 0,
    ...geometry,
  };
  let data = initialRows;
  let scroll = 0;
  let cancelledScrolls = 0;
  const frames = createFakeFrames();
  const contentLength = () =>
    insets.headerHeight + insets.topPadding + insets.bottomOverlayInset + data.length * ROW;
  const maxScroll = () => Math.max(0, contentLength() - VIEWPORT);
  const scrollTo = (offset: number) => {
    scroll = Math.max(0, Math.min(offset, maxScroll()));
  };
  const screenTopOfContent = (index: number) =>
    insets.headerHeight + insets.topPadding + index * ROW;
  const list: NativeTimelineList = {
    getState: () => ({
      scroll,
      scrollLength: VIEWPORT,
      contentLength: contentLength(),
      positionAtIndex: (index) => (index < data.length ? index * ROW : undefined),
    }),
    scrollToIndex: ({ index, viewOffset }) => {
      scrollTo(screenTopOfContent(index) - viewOffset);
      return Promise.resolve();
    },
    cancelScroll: () => {
      cancelledScrolls += 1;
    },
  };
  const jump = createNativeMessageJump({
    getList: () => list,
    getRows: () => data,
    getGeometry: () => insets,
    requestFrame: frames.requestFrame,
    cancelFrame: frames.cancelFrame,
  });
  return {
    jump,
    list,
    insets,
    scroll: () => scroll,
    scrollTo,
    screenTop: (id: string) =>
      screenTopOfContent(data.findIndex((item) => item.id === id)) - scroll,
    prepend: (older: StreamItem[]) => {
      data = [...older, ...data];
    },
    cancelledScrolls: () => cancelledScrolls,
    isSettling: () => frames.pendingCount() > 0,
    runFrame: frames.runNextFrame,
    runToRest: frames.runToRest,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("native message jump", () => {
  it("lands the row 8 px from the top, counting the list header the positions leave out", () => {
    const timeline = createTimeline(rows(20));

    timeline.jump.start("m10");
    timeline.runToRest();

    expect(timeline.screenTop("m10")).toBe(8);
  });

  it("lands below content padded for an overlay", () => {
    const timeline = createTimeline(rows(20), { topPadding: 56, topClearance: 56 });

    timeline.jump.start("m10");
    timeline.runToRest();

    expect(timeline.screenTop("m10")).toBe(64);
  });

  it("lands below a bar that floats over unpadded content", () => {
    const timeline = createTimeline(rows(20), { topClearance: 56 });

    timeline.jump.start("m10");
    timeline.runToRest();

    expect(timeline.screenTop("m10")).toBe(64);
  });

  it("follows the row by id when older history is inserted above it mid-jump", () => {
    const timeline = createTimeline(rows(20));

    timeline.jump.start("m10");
    timeline.runFrame();
    timeline.prepend(rows(7, "older"));
    timeline.runToRest();

    expect(timeline.screenTop("m10")).toBe(8);
  });

  it("reports that there is nothing to jump to for a message with no row", () => {
    const timeline = createTimeline(rows(5));

    expect(timeline.jump.start("missing")).toBe(false);
    expect(timeline.isSettling()).toBe(false);
  });

  it("settles as far as the content scrolls for a row near the end", () => {
    const timeline = createTimeline(rows(20));

    timeline.jump.start("m19");
    const frames = timeline.runToRest();

    expect(timeline.screenTop("m19")).toBe(VIEWPORT - ROW);
    expect(frames).toBeLessThan(24);
  });

  it("stops settling and drops the list's pending scroll when cancelled", () => {
    const timeline = createTimeline(rows(20));

    timeline.jump.start("m10");
    timeline.runFrame();
    timeline.scrollTo(100);
    timeline.jump.cancel();

    expect(timeline.isSettling()).toBe(false);
    expect(timeline.cancelledScrolls()).toBe(1);
    expect(timeline.scroll()).toBe(100);
  });

  it("leaves the list's scrolling alone when there is no jump to cancel", () => {
    const timeline = createTimeline(rows(20));

    timeline.jump.cancel();

    expect(timeline.cancelledScrolls()).toBe(0);
  });

  it("stops when its signal aborts", () => {
    const timeline = createTimeline(rows(20));
    const controller = new AbortController();

    timeline.jump.start("m10", { signal: controller.signal });
    controller.abort();

    expect(timeline.isSettling()).toBe(false);
  });

  it("stops a region from below short of the bottom overlay", () => {
    const timeline = createTimeline(rows(20), { bottomOverlayInset: 90 });
    const region: MessageRegion = { rowId: "m10", top: 30, height: 20 };

    timeline.jump.start("m10", { region: () => region });
    timeline.runToRest();

    expect(timeline.screenTop("m10") + 30 + 20).toBe(VIEWPORT - 90 - 24);
  });

  it("puts a region from above under what covers the top", () => {
    const timeline = createTimeline(rows(20), { topClearance: 56 });
    timeline.scrollTo(1_500);

    timeline.jump.start("m10", { region: () => ({ rowId: "m10", top: 30, height: 20 }) });
    timeline.runToRest();

    expect(timeline.screenTop("m10") + 30).toBe(64);
  });

  it("top-aligns a region taller than the space between the overlays", () => {
    const timeline = createTimeline(rows(20), { topClearance: 56 });

    timeline.jump.start("m10", { region: () => ({ rowId: "m10", top: 30, height: 900 }) });
    timeline.runToRest();

    expect(timeline.screenTop("m10") + 30).toBe(64);
  });

  it("does not move for a region that is already in view", () => {
    const timeline = createTimeline(rows(20));
    timeline.scrollTo(1_000);

    timeline.jump.start("m10", { region: () => ({ rowId: "m10", top: 30, height: 20 }) });
    timeline.runToRest();

    expect(timeline.scroll()).toBe(1_000);
  });

  it("moves a region out from under the controls floating over the bottom", () => {
    const timeline = createTimeline(rows(20), { bottomControlCover: 100 });
    timeline.scrollTo(1_000);
    // In view, 30 px above the bottom edge: under the scroll-to-bottom button.
    const below = VIEWPORT - 30 - 20;
    const top = below - timeline.screenTop("m10");

    timeline.jump.start("m10", { region: () => ({ rowId: "m10", top, height: 20 }) });
    timeline.runToRest();

    expect(timeline.screenTop("m10") + top + 20).toBe(VIEWPORT - 100 - 24);
  });

  it("brings the row into view until the region can be measured", () => {
    const timeline = createTimeline(rows(20));
    let measurable = false;

    timeline.jump.start("m10", {
      region: () => (measurable ? { rowId: "m10", top: 60, height: 20 } : null),
    });
    timeline.runFrame();
    expect(timeline.screenTop("m10")).toBe(8);
    timeline.runFrame();
    timeline.runFrame();
    expect(timeline.isSettling()).toBe(true);
    measurable = true;
    timeline.runToRest();

    expect(timeline.screenTop("m10")).toBe(8);
  });

  it("dispatches the first scrollToIndex synchronously inside start before any rAF runs", () => {
    const timeline = createTimeline(rows(20));

    timeline.jump.start("m10");

    expect(timeline.screenTop("m10")).toBe(8);
    expect(timeline.isSettling()).toBe(true);
  });

  it("does not supersede a deferred scrollToIndex or burn frame budget while scroll has not moved", async () => {
    const data = rows(20);
    const frames = createFakeFrames();
    const insets: NativeTimelineGeometry = {
      headerHeight: HEADER,
      topPadding: 0,
      topClearance: 0,
      bottomOverlayInset: 0,
      bottomControlCover: 0,
    };
    let scroll = 0;
    const scrollCalls: number[] = [];
    const pendingScroll = deferred<void>();
    const list: NativeTimelineList = {
      getState: () => ({
        scroll,
        scrollLength: VIEWPORT,
        contentLength: HEADER + data.length * ROW,
        positionAtIndex: (index) => (index < data.length ? index * ROW : undefined),
      }),
      scrollToIndex: ({ index, viewOffset }) => {
        scrollCalls.push(HEADER + index * ROW - viewOffset);
        return pendingScroll.promise;
      },
      cancelScroll: () => undefined,
    };
    const jump = createNativeMessageJump({
      getList: () => list,
      getRows: () => data,
      getGeometry: () => insets,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    });

    jump.start("m10");
    expect(scrollCalls).toHaveLength(1);
    for (let frame = 0; frame < 30; frame += 1) frames.runNextFrame();
    expect(scrollCalls).toHaveLength(1);
    expect(frames.pendingCount()).toBe(1);

    scroll = scrollCalls[0]!;
    pendingScroll.resolve();
    await pendingScroll.promise;
    frames.runNextFrame();
    frames.runNextFrame();

    expect(frames.pendingCount()).toBe(0);
    expect(scrollCalls).toHaveLength(1);
  });

  it("clears pending wait on the next frame once scroll moves even if the promise stays unsettled", () => {
    const data = rows(20);
    const frames = createFakeFrames();
    const insets: NativeTimelineGeometry = {
      headerHeight: HEADER,
      topPadding: 0,
      topClearance: 0,
      bottomOverlayInset: 0,
      bottomControlCover: 0,
    };
    let scroll = 0;
    const scrollCalls: number[] = [];
    const unsettled = deferred<void>();
    const list: NativeTimelineList = {
      getState: () => ({
        scroll,
        scrollLength: VIEWPORT,
        contentLength: HEADER + data.length * ROW,
        positionAtIndex: (index) => (index < data.length ? index * ROW : undefined),
      }),
      scrollToIndex: ({ index, viewOffset }) => {
        const target = HEADER + index * ROW - viewOffset;
        scrollCalls.push(target);
        // Move partway on the first call, leaving the promise unsettled.
        if (scrollCalls.length === 1) scroll = target - 40;
        else scroll = target;
        return unsettled.promise;
      },
      cancelScroll: () => undefined,
    };
    const jump = createNativeMessageJump({
      getList: () => list,
      getRows: () => data,
      getGeometry: () => insets,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    });

    jump.start("m10");
    expect(scrollCalls).toHaveLength(1);

    frames.runNextFrame();
    expect(scrollCalls).toHaveLength(2);
    expect(scroll).toBe(HEADER + 10 * ROW - 8);
  });

  it("ignores stale promise resolution or rejection after cancel or supersede", async () => {
    const data = rows(20);
    const frames = createFakeFrames();
    const insets: NativeTimelineGeometry = {
      headerHeight: HEADER,
      topPadding: 0,
      topClearance: 0,
      bottomOverlayInset: 0,
      bottomControlCover: 0,
    };
    const scroll = 0;
    const scrollCalls: number[] = [];
    const first = deferred<void>();
    const second = deferred<void>();
    const list: NativeTimelineList = {
      getState: () => ({
        scroll,
        scrollLength: VIEWPORT,
        contentLength: HEADER + data.length * ROW,
        positionAtIndex: (index) => (index < data.length ? index * ROW : undefined),
      }),
      scrollToIndex: ({ index, viewOffset }) => {
        scrollCalls.push(HEADER + index * ROW - viewOffset);
        return scrollCalls.length === 1 ? first.promise : second.promise;
      },
      cancelScroll: () => undefined,
    };
    const activeTransitions: boolean[] = [];
    const jump = createNativeMessageJump({
      getList: () => list,
      getRows: () => data,
      getGeometry: () => insets,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
      onActiveChange: (active) => activeTransitions.push(active),
    });

    jump.start("m10");
    jump.start("m12");
    expect(activeTransitions).toEqual([true]);
    expect(scrollCalls).toHaveLength(2);

    first.reject(new Error("superseded"));
    await first.promise.catch(() => undefined);

    // Second jump must still wait on its own unsettled promise rather than re-aiming.
    frames.runNextFrame();
    expect(scrollCalls).toHaveLength(2);

    jump.cancel();
    expect(activeTransitions).toEqual([true, false]);
    second.resolve();
    await second.promise;
    expect(frames.pendingCount()).toBe(0);
  });

  it("cancels a deferred jump on the list when superseded by an already-aligned target without bouncing active state", async () => {
    const data = rows(20);
    const frames = createFakeFrames();
    const insets: NativeTimelineGeometry = {
      headerHeight: HEADER,
      topPadding: 0,
      topClearance: 0,
      bottomOverlayInset: 0,
      bottomControlCover: 0,
    };
    // Position the list so m10 is already 8 px from the top.
    const alignedScroll = HEADER + 10 * ROW - 8;
    const scroll = alignedScroll;
    const queued: Array<{ offset: number; promise: ReturnType<typeof deferred<void>> }> = [];
    let cancelled = 0;
    const list: NativeTimelineList = {
      getState: () => ({
        scroll,
        scrollLength: VIEWPORT,
        contentLength: HEADER + data.length * ROW,
        positionAtIndex: (index) => (index < data.length ? index * ROW : undefined),
      }),
      scrollToIndex: ({ index, viewOffset }) => {
        const entry = { offset: HEADER + index * ROW - viewOffset, promise: deferred<void>() };
        queued.push(entry);
        return entry.promise.promise;
      },
      cancelScroll: () => {
        cancelled += 1;
        queued.length = 0;
      },
    };
    const activeTransitions: boolean[] = [];
    const jump = createNativeMessageJump({
      getList: () => list,
      getRows: () => data,
      getGeometry: () => insets,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
      onActiveChange: (active) => activeTransitions.push(active),
    });

    jump.start("m5");
    expect(queued).toHaveLength(1);
    expect(activeTransitions).toEqual([true]);

    jump.start("m10");
    expect(cancelled).toBe(1);
    expect(queued).toHaveLength(0);
    expect(activeTransitions).toEqual([true]);

    frames.runNextFrame();
    frames.runNextFrame();
    expect(activeTransitions).toEqual([true, false]);
    expect(frames.pendingCount()).toBe(0);
  });
});

describe("native reading position", () => {
  function read(timeline: ReturnType<typeof createTimeline>, data: StreamItem[]) {
    return readNativeReadingRowId({ list: timeline.list, rows: data, geometry: timeline.insets });
  }

  it("is the first row whose bottom clears 8 px below the top", () => {
    const data = rows(20);
    const timeline = createTimeline(data);

    // Row 3 ends at 32 + 400 = 432 in content; the reading line is at scroll + 8.
    timeline.scrollTo(423);
    expect(read(timeline, data)).toBe("m3");
    timeline.scrollTo(424);
    expect(read(timeline, data)).toBe("m4");
  });

  it("reads from below what covers the top", () => {
    const data = rows(20);
    const timeline = createTimeline(data, { topClearance: 56 });

    timeline.scrollTo(368);
    expect(read(timeline, data)).toBe("m4");
  });

  it("reads the same way pinned to the end", () => {
    const data = rows(20);
    const timeline = createTimeline(data);

    timeline.scrollTo(Number.MAX_SAFE_INTEGER);

    expect(read(timeline, data)).toBe("m16");
  });

  it("is the first row at the start, and nothing for an empty timeline", () => {
    const data = rows(3);
    const timeline = createTimeline(data);

    expect(read(timeline, data)).toBe("m0");
    expect(read(createTimeline([]), [])).toBeNull();
  });
});
