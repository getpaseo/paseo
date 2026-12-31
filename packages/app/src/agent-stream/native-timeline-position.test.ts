import { describe, expect, it } from "vitest";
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
 * header and the content's top padding, and a region already in view does not move.
 */
function createTimeline(initialRows: StreamItem[], geometry: Partial<NativeTimelineGeometry> = {}) {
  const insets = { headerHeight: HEADER, topOverlayInset: 0, bottomOverlayInset: 0, ...geometry };
  let data = initialRows;
  let scroll = 0;
  let cancelledScrolls = 0;
  const frames = new Map<number, () => void>();
  let nextFrameId = 1;
  const contentLength = () =>
    insets.headerHeight + insets.topOverlayInset + insets.bottomOverlayInset + data.length * ROW;
  const maxScroll = () => Math.max(0, contentLength() - VIEWPORT);
  const scrollTo = (offset: number) => {
    scroll = Math.max(0, Math.min(offset, maxScroll()));
  };
  const screenTopOfContent = (index: number) =>
    insets.headerHeight + insets.topOverlayInset + index * ROW;
  const intoViewCalls: Parameters<NativeTimelineList["scrollIndexIntoView"]>[0][] = [];
  const list: NativeTimelineList = {
    getState: () => ({
      scroll,
      scrollLength: VIEWPORT,
      contentLength: contentLength(),
      positionAtIndex: (index) => (index < data.length ? index * ROW : undefined),
    }),
    scrollToIndex: ({ index, viewOffset }) => scrollTo(screenTopOfContent(index) - viewOffset),
    scrollIndexIntoView: (params) => {
      intoViewCalls.push(params);
      const top = screenTopOfContent(params.index) + params.itemOffset;
      const start = scroll + params.viewportMargin.start;
      const end = scroll + VIEWPORT - params.viewportMargin.end;
      if (top < start || params.itemLength > end - start) {
        scrollTo(top - params.viewportMargin.start);
      } else if (top + params.itemLength > end) {
        scrollTo(top + params.itemLength - (VIEWPORT - params.viewportMargin.end));
      }
    },
    cancelScroll: () => {
      cancelledScrolls += 1;
    },
  };
  const jump = createNativeMessageJump({
    getList: () => list,
    getRows: () => data,
    getGeometry: () => insets,
    requestFrame: (callback) => {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, callback);
      return id;
    },
    cancelFrame: (id) => frames.delete(id),
  });
  return {
    jump,
    list,
    insets,
    intoViewCalls,
    scroll: () => scroll,
    scrollTo,
    screenTop: (id: string) =>
      screenTopOfContent(data.findIndex((item) => item.id === id)) - scroll,
    prepend: (older: StreamItem[]) => {
      data = [...older, ...data];
    },
    cancelledScrolls: () => cancelledScrolls,
    isSettling: () => frames.size > 0,
    runFrame: () => {
      const [id, callback] = frames.entries().next().value ?? [];
      if (id === undefined || !callback) throw new Error("No settle frame pending");
      frames.delete(id);
      callback();
    },
    runToRest: () => {
      let count = 0;
      while (frames.size > 0) {
        const [id, callback] = frames.entries().next().value!;
        frames.delete(id);
        callback();
        count += 1;
      }
      return count;
    },
  };
}

describe("native message jump", () => {
  it("lands the row 8 px from the top, counting the list header the positions leave out", () => {
    const timeline = createTimeline(rows(20));

    timeline.jump.start("m10");
    timeline.runToRest();

    expect(timeline.screenTop("m10")).toBe(8);
  });

  it("lands below the top overlay", () => {
    const timeline = createTimeline(rows(20), { topOverlayInset: 56 });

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

  it("hands a region to the list with margins that clear the overlays", () => {
    const timeline = createTimeline(rows(20), { topOverlayInset: 56, bottomOverlayInset: 90 });
    const region: MessageRegion = { rowId: "m10", top: 30, height: 20 };

    timeline.jump.start("m10", { region: () => region });
    timeline.runToRest();

    expect(timeline.intoViewCalls[0]).toEqual({
      index: 10,
      animated: false,
      itemOffset: 30,
      itemLength: 20,
      viewportMargin: { start: 64, end: 114 },
    });
    expect(timeline.screenTop("m10") + 30 + 20).toBe(VIEWPORT - 114);
  });

  it("does not move for a region that is already in view", () => {
    const timeline = createTimeline(rows(20));
    timeline.scrollTo(1_000);

    timeline.jump.start("m10", { region: () => ({ rowId: "m10", top: 30, height: 20 }) });
    timeline.runToRest();

    expect(timeline.scroll()).toBe(1_000);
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

  it("reads from below the top overlay", () => {
    const data = rows(20);
    const timeline = createTimeline(data, { topOverlayInset: 56 });

    timeline.scrollTo(424);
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
