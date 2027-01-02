import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import type { StreamItem } from "@/types/stream";
import type { DisclosureTriggerEdge, StreamRenderInput, StreamViewportHandle } from "./strategy";
import { createWebStreamStrategy } from "./strategy-web";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const VIEWPORT_HEIGHT = 100;
const ROW_HEIGHT = 40;

// A row's height comes from its text, so a disclosure that opens or grows a row is a new item
// for that row, as it is in the app.
function row(index: number, height = ROW_HEIGHT): Extract<StreamItem, { kind: "user_message" }> {
  return {
    kind: "user_message",
    id: `message-${index}`,
    text: String(height),
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  };
}

function assistantRow(
  index: number,
  height = ROW_HEIGHT,
): Extract<StreamItem, { kind: "assistant_message" }> {
  return {
    kind: "assistant_message",
    id: `assistant-${index}`,
    text: String(height),
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  };
}

function thoughtRow(index: number, height = ROW_HEIGHT): Extract<StreamItem, { kind: "thought" }> {
  return {
    kind: "thought",
    id: `thought-${index}`,
    text: String(height),
    status: "ready",
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  };
}

function pluginRow(
  index: number,
  height: number | null = ROW_HEIGHT,
  idPrefix = "plugin",
): Extract<StreamItem, { kind: "plugin" }> {
  return {
    kind: "plugin",
    id: `${idPrefix}-${index}`,
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
    pluginId: "test-plugin",
    pluginItemId: `${idPrefix}-${index}`,
    itemKind: height === null ? "empty" : "compact",
    version: 1,
    data: { height },
  };
}

const rowStyleByHeight = new Map<number, { height: number }>();

function renderRow(item: StreamItem) {
  if (item.kind === "plugin") {
    const pluginHeight =
      item.data && typeof item.data === "object" && !Array.isArray(item.data)
        ? (item.data as { height?: number | null }).height
        : ROW_HEIGHT;
    if (pluginHeight === null) {
      return null;
    }
    const resolvedHeight = typeof pluginHeight === "number" ? pluginHeight : ROW_HEIGHT;
    let style = rowStyleByHeight.get(resolvedHeight);
    if (!style) {
      style = { height: resolvedHeight };
      rowStyleByHeight.set(resolvedHeight, style);
    }
    return <div style={style}>{item.id}</div>;
  }
  const height =
    item.kind === "user_message" || item.kind === "assistant_message" || item.kind === "thought"
      ? Number(item.text)
      : ROW_HEIGHT;
  let style = rowStyleByHeight.get(height);
  if (!style) {
    style = { height };
    rowStyleByHeight.set(height, style);
  }
  return <div style={style}>{item.id}</div>;
}

let root: Root;
let host: HTMLDivElement;
const injectedStyles: HTMLStyleElement[] = [];

function injectTestStyle(cssText: string) {
  const style = document.createElement("style");
  style.textContent = cssText;
  document.head.appendChild(style);
  injectedStyles.push(style);
}

beforeEach(() => {
  host = document.createElement("div");
  host.style.cssText = `display:flex;flex-direction:column;width:500px;height:${VIEWPORT_HEIGHT}px`;
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  for (const style of injectedStyles.splice(0)) {
    style.remove();
  }
});

type OlderHistoryInput = Pick<
  StreamRenderInput,
  "onNearHistoryStart" | "hasOlderHistory" | "olderHistoryProgressKey"
>;

interface MountTimelineOptions {
  olderHistory?: OlderHistoryInput;
  isMobileBreakpoint?: boolean;
  historyVirtualized?: StreamItem[];
  liveHead?: StreamItem[];
  viewportHeight?: number;
  hostMarginTop?: number;
  onReadingPositionChange?: StreamRenderInput["onReadingPositionChange"];
  listEmptyComponent?: StreamRenderInput["listEmptyComponent"];
  pluginFooters?: StreamRenderInput["pluginFooters"];
  bottomOverlayInset?: number;
  liveAuxiliary?: ReactNode;
}

function mountTimeline(
  historyMounted: StreamItem[],
  {
    olderHistory,
    isMobileBreakpoint = true,
    historyVirtualized = [],
    liveHead = [],
    viewportHeight = VIEWPORT_HEIGHT,
    hostMarginTop = 0,
    onReadingPositionChange,
    listEmptyComponent = null,
    pluginFooters,
    bottomOverlayInset,
    liveAuxiliary = null,
  }: MountTimelineOptions = {},
) {
  host.style.height = `${viewportHeight}px`;
  host.style.marginTop = hostMarginTop > 0 ? `${hostMarginTop}px` : "";
  const strategy = createWebStreamStrategy({ isMobileBreakpoint });
  const viewportRef = React.createRef<StreamViewportHandle>();
  let active = true;
  let currentInput: StreamRenderInput = {
    agentId: "agent",
    segments: { historyVirtualized, historyMounted, liveHead },
    boundary: {
      hasVirtualizedHistory: historyVirtualized.length > 0,
      hasMountedHistory: historyMounted.length > 0,
      hasLiveHead: liveHead.length > 0,
    },
    renderers: {
      renderHistoryVirtualizedRow: renderRow,
      renderHistoryMountedRow: renderRow,
      renderLiveHeadRow: renderRow,
      renderLiveAuxiliary: () => liveAuxiliary,
    },
    listEmptyComponent,
    pluginFooters,
    bottomOverlayInset,
    viewportRef,
    routeBottomAnchorRequest: null,
    isAuthoritativeHistoryReady: true,
    onNearBottomChange: () => {},
    onReadingPositionChange,
    onNearHistoryStart: async () => true,
    isLoadingOlderHistory: false,
    hasOlderHistory: false,
    olderHistoryProgressKey: null,
    scrollEnabled: true,
    listStyle: null,
    baseListContentContainerStyle: null,
    forwardListContentContainerStyle: null,
    contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
    ...olderHistory,
  };
  const renderViewport = () => (
    <RetainedPanelActivity active={active}>{strategy.render(currentInput)}</RetainedPanelActivity>
  );
  const render = (
    segments: Partial<StreamRenderInput["segments"]>,
    overrides: Partial<Omit<StreamRenderInput, "segments">> = {},
  ) => {
    const nextSegments = { ...currentInput.segments, ...segments };
    currentInput = {
      ...currentInput,
      ...overrides,
      segments: nextSegments,
      boundary: {
        hasVirtualizedHistory: nextSegments.historyVirtualized.length > 0,
        hasMountedHistory: nextSegments.historyMounted.length > 0,
        hasLiveHead: nextSegments.liveHead.length > 0,
      },
    };
    root.render(renderViewport());
  };
  act(() => render({}));

  const scrollContainer = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
  if (!scrollContainer) throw new Error("Expected agent chat scroll container");
  const rowElement = (id: string) => {
    const element = host.querySelector<HTMLElement>(`[data-history-row-id="${id}"]`);
    if (!element) throw new Error(`Expected row ${id}`);
    return element;
  };
  const dispatchTouch = (type: "touchstart" | "touchmove", clientY: number) => {
    const touch = new Touch({
      identifier: 1,
      target: scrollContainer,
      clientX: 100,
      clientY,
    });
    scrollContainer.dispatchEvent(
      new TouchEvent(type, {
        touches: [touch],
        changedTouches: [touch],
        bubbles: true,
      }),
    );
  };

  return {
    render: (
      segments: Partial<StreamRenderInput["segments"]>,
      overrides?: Partial<Omit<StreamRenderInput, "segments">>,
    ) => act(() => render(segments, overrides)),
    setActive: (nextActive: boolean) => {
      if (nextActive === active) return;
      active = nextActive;
      act(() => root.render(renderViewport()));
    },
    hold: (rowId: string, apply: () => void, triggerEdge: DisclosureTriggerEdge = "top") =>
      act(() => viewportRef.current!.holdRow(rowId, apply, triggerEdge)),
    rowTop: (id: string) =>
      rowElement(id).getBoundingClientRect().top - scrollContainer.getBoundingClientRect().top,
    rowBottom: (id: string) =>
      rowElement(id).getBoundingClientRect().bottom - scrollContainer.getBoundingClientRect().top,
    liveFooterClearance: () => {
      const footer = host.querySelector('[data-testid="live-footer"]');
      if (!footer) return null;
      return scrollContainer.getBoundingClientRect().bottom - footer.getBoundingClientRect().bottom;
    },
    scrollTo: (top: number) => {
      scrollContainer.scrollTop = top;
    },
    // A wheel listener runs before the browser applies the scroll the wheel causes.
    wheelUpTo: (top: number) => {
      scrollContainer.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1000 }));
      scrollContainer.scrollTop = top;
    },
    distanceFromEnd: () =>
      scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop,
    scrollTop: () => scrollContainer.scrollTop,
    scrollUp: (distance: number) =>
      act(() => {
        scrollContainer.dispatchEvent(new WheelEvent("wheel", { deltaY: -distance }));
        scrollContainer.scrollTop -= distance;
        scrollContainer.dispatchEvent(new Event("scroll"));
      }),
    touchStart: (clientY: number) => act(() => dispatchTouch("touchstart", clientY)),
    touchDragUp: (clientY: number, scrollDistance: number) =>
      act(() => {
        dispatchTouch("touchmove", clientY);
        scrollContainer.scrollTop -= scrollDistance;
        scrollContainer.dispatchEvent(new Event("scroll"));
      }),
    shrinkRowDom: (id: string, nextHeight: number) =>
      act(() => {
        const inner = rowElement(id).firstElementChild as HTMLElement | null;
        if (!inner) throw new Error(`Expected inner content for row ${id}`);
        inner.style.height = `${nextHeight}px`;
        scrollContainer.dispatchEvent(new Event("scroll"));
      }),
    // Resize observers and the hold's settle run on animation frames.
    settle: (frames = 4) =>
      act(async () => {
        for (let frame = 0; frame < frames; frame += 1) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      }),
  };
}

describe("web disclosure hold", () => {
  it.each([{ isMobileBreakpoint: true }, { isMobileBreakpoint: false }])(
    "keeps the reading position when mounted history becomes virtualized (compact: $isMobileBreakpoint)",
    async (options) => {
      const history = Array.from({ length: 80 }, (_, index) => row(index));
      const timeline = mountTimeline(history, options);
      await timeline.settle();
      timeline.scrollUp(600);
      await timeline.settle();
      const offset = timeline.scrollTop();
      const readingTop = timeline.rowTop("message-64");
      expect(offset).toBeGreaterThan(0);

      timeline.render({
        historyVirtualized: history.slice(0, 60),
        historyMounted: history.slice(60),
      });
      await timeline.settle();

      expect(timeline.scrollTop()).toBe(offset);
      expect(timeline.rowTop("message-64")).toBe(readingTop);
    },
  );

  it.each([{ isMobileBreakpoint: true }, { isMobileBreakpoint: false }])(
    "keeps following output when mounted history becomes virtualized at the end (compact: $isMobileBreakpoint)",
    async (options) => {
      const history = Array.from({ length: 80 }, (_, index) => row(index));
      const timeline = mountTimeline(history, options);
      await timeline.settle();

      timeline.render({
        historyVirtualized: history.slice(0, 60),
        historyMounted: history.slice(60),
      });
      await timeline.settle();
      expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

      timeline.render({
        historyVirtualized: history.slice(0, 60),
        historyMounted: history.slice(60),
        liveHead: [row(80)],
      });
      await timeline.settle();
      expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
    },
  );

  it("keeps the trigger's top when an anchored toggle at the bottom opens rows below it, and stops following", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
    const triggerTop = timeline.rowTop("message-5");

    timeline.hold("message-5", () =>
      timeline.render({ historyMounted: [...history.slice(0, 5), row(7, 200), history[5]!] }),
    );
    await timeline.settle();
    expect(timeline.rowTop("message-5")).toBe(triggerTop);

    timeline.render({ liveHead: [row(8)] });
    await timeline.settle();
    expect(timeline.rowTop("message-5")).toBe(triggerTop);
  });

  it("keeps the trigger's top when its row grows while following output", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    const triggerTop = timeline.rowTop("message-5");

    timeline.hold("message-5", () =>
      timeline.render({ historyMounted: [...history.slice(0, 4), row(5, 240), history[5]!] }),
    );
    await timeline.settle();
    expect(timeline.rowTop("message-5")).toBe(triggerTop);
  });

  // A long message's show more sits under the text it opens, on the bottom edge of its row.
  it("keeps the bottom of a bottom-trigger row through show more and show less while following output", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    const triggerBottom = timeline.rowBottom("message-5");

    timeline.hold(
      "message-5",
      () => timeline.render({ historyMounted: [...history.slice(0, 4), row(5, 240), history[5]!] }),
      "bottom",
    );
    await timeline.settle();
    expect(timeline.rowBottom("message-5")).toBe(triggerBottom);

    timeline.hold("message-5", () => timeline.render({ historyMounted: history }), "bottom");
    await timeline.settle();
    expect(timeline.rowBottom("message-5")).toBe(triggerBottom);
  });

  it("keeps the bottom of a bottom-trigger row through show more and show less when scrolled up", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    timeline.scrollTo(60);
    await timeline.settle();
    // message-2 is cut off at the top; message-3 is fully in view.
    for (const index of [2, 3]) {
      const triggerBottom = timeline.rowBottom(`message-${index}`);
      const grown = history.map((item, position) =>
        position === index - 1 ? row(index, 240) : item,
      );

      timeline.hold(`message-${index}`, () => timeline.render({ historyMounted: grown }), "bottom");
      await timeline.settle();
      expect(timeline.rowBottom(`message-${index}`)).toBe(triggerBottom);

      timeline.hold(
        `message-${index}`,
        () => timeline.render({ historyMounted: history }),
        "bottom",
      );
      await timeline.settle();
      expect(timeline.rowBottom(`message-${index}`)).toBe(triggerBottom);
    }
  });

  it("resumes following when collapsing an anchored row lands back at the end", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    timeline.hold("message-5", () =>
      timeline.render({ historyMounted: [...history.slice(0, 4), row(5, 240), history[5]!] }),
    );
    await timeline.settle();

    timeline.hold("message-5", () => timeline.render({ historyMounted: history }));
    await timeline.settle();

    timeline.render({ liveHead: [row(8)] });
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
  });
});

const OVERLAY_INSET = 32;
// The scroll content's own bottom padding, which the clearance adds to.
const CONTENT_PADDING = 16;
const CLEARANCE = CONTENT_PADDING + OVERLAY_INSET;
const LIVE_FOOTER_STYLE = { height: 24 };

describe("web bottom overlay clearance", () => {
  it.each([
    { turn: "idle", liveAuxiliary: null, belowLastRow: CLEARANCE, belowFooter: null },
    {
      turn: "running",
      liveAuxiliary: <div data-testid="live-footer" style={LIVE_FOOTER_STYLE} />,
      belowLastRow: CLEARANCE + LIVE_FOOTER_STYLE.height,
      belowFooter: CLEARANCE,
    },
  ])(
    "keeps the overlay clearance under the last content of an $turn chat",
    async ({ liveAuxiliary, belowLastRow, belowFooter }) => {
      const rows = [row(0), row(1), row(2), row(3)];
      const timeline = mountTimeline(rows, { bottomOverlayInset: OVERLAY_INSET, liveAuxiliary });

      await expect.poll(() => VIEWPORT_HEIGHT - timeline.rowBottom("message-3")).toBe(belowLastRow);
      expect(timeline.liveFooterClearance()).toBe(belowFooter);
    },
  );
});

describe("web history start", () => {
  it("loads older history when an upward wheel lands at the start after the reader stopped following", async () => {
    let olderHistoryLoads = 0;
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history, {
      olderHistory: {
        hasOlderHistory: true,
        olderHistoryProgressKey: "epoch:1",
        onNearHistoryStart: async () => {
          olderHistoryLoads += 1;
          return true;
        },
      },
    });
    await timeline.settle();
    // Opening a row at the bottom stops following output without any scroll.
    timeline.hold("message-5", () =>
      timeline.render({ historyMounted: [...history.slice(0, 5), row(7, 200), history[5]!] }),
    );
    await timeline.settle();
    expect(olderHistoryLoads).toBe(0);

    timeline.wheelUpTo(0);
    await timeline.settle();

    expect(olderHistoryLoads).toBe(1);
  });
});

describe("web output following", () => {
  async function mountFollowing() {
    const history = Array.from({ length: 20 }, (_, index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBe(0);
    return timeline;
  }

  it("stops following when an upward scroll moves one pixel per event", async () => {
    const timeline = await mountFollowing();

    for (let step = 1; step <= 3; step += 1) {
      timeline.scrollUp(1);
      timeline.render({ liveHead: [row(20, step * ROW_HEIGHT)] });
      await timeline.settle(1);
    }
    const readingOffset = timeline.scrollTop();
    timeline.render({ liveHead: [row(20, 200)] });
    await timeline.settle();

    expect(timeline.scrollTop()).toBe(readingOffset);
    expect(timeline.distanceFromEnd()).toBeGreaterThan(ROW_HEIGHT);
  });

  it("keeps following when small upward and downward movements cancel out", async () => {
    const timeline = await mountFollowing();

    for (let step = 0; step < 4; step += 1) {
      timeline.scrollUp(1);
      timeline.scrollUp(-1);
    }
    timeline.render({ liveHead: [row(20)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBe(0);
  });

  it("keeps following when a movement down at the end undoes the one up", async () => {
    const timeline = await mountFollowing();

    for (let step = 1; step <= 6; step += 1) {
      timeline.scrollUp(1);
      timeline.render({ liveHead: [row(20, step * ROW_HEIGHT)] });
      await timeline.settle(1);
      timeline.scrollUp(-1);
    }
    timeline.render({ liveHead: [row(20, 7 * ROW_HEIGHT)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBe(0);
  });

  it("follows again after a way back to the end of one pixel per event", async () => {
    const timeline = await mountFollowing();

    for (let step = 0; step < 6; step += 1) timeline.scrollUp(1);
    timeline.render({ liveHead: [row(20)] });
    await timeline.settle();
    const away = timeline.distanceFromEnd();
    expect(away).toBeGreaterThan(ROW_HEIGHT);
    for (let step = 0; step < away; step += 1) timeline.scrollUp(-1);
    timeline.render({ liveHead: [row(20, 200)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBe(0);
  });

  it("follows again after returning the single pixel left after detaching during streaming", async () => {
    const timeline = await mountFollowing();

    timeline.scrollUp(1);
    timeline.render({ liveHead: [row(20, ROW_HEIGHT)] });
    await timeline.settle(1);
    expect(timeline.distanceFromEnd()).toBe(0);

    timeline.scrollUp(1);
    expect(timeline.distanceFromEnd()).toBe(1);

    timeline.scrollUp(-1);
    expect(timeline.distanceFromEnd()).toBe(0);

    timeline.render({ liveHead: [row(20, 200)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBe(0);
  });

  it("keeps following when upward wheel input coincides with shrinking rows", async () => {
    const timeline = await mountFollowing();

    for (const height of [200, 199, 198, 197, 152]) {
      timeline.wheelUpTo(timeline.scrollTop());
      timeline.render({ liveHead: [row(20, height)] });
      await timeline.settle(1);
    }
    timeline.render({ liveHead: [row(20, 240)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBe(0);
  });

  it("keeps following when upward wheel input coincides with DOM-only row shrinking at the end", async () => {
    const timeline = await mountFollowing();
    timeline.render({ liveHead: [row(20, 200)] });
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBe(0);

    timeline.wheelUpTo(timeline.scrollTop());
    timeline.shrinkRowDom("message-20", 120);
    await timeline.settle(1);

    timeline.render({ liveHead: [row(20, 260)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBe(0);
  });

  it("stays detached when content shrinks to the bottom after an earlier partial downward scroll", async () => {
    const history = Array.from({ length: 20 }, (_, index) => row(index));
    const timeline = mountTimeline(history, { liveHead: [row(20, 240)] });
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBe(0);

    timeline.scrollUp(200);
    await timeline.settle();
    // Scroll down partway without reaching the bottom.
    timeline.scrollUp(-60);
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBeGreaterThan(ROW_HEIGHT);

    // A shrinking live row clamps scrollTop to the new end without any downward scroll.
    timeline.render({ liveHead: [row(20, 40)] });
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBe(0);

    timeline.render({ liveHead: [row(20, 240)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBeGreaterThan(ROW_HEIGHT);
  });

  it("stops following when a slow touch drag moves one pixel per event", async () => {
    const timeline = await mountFollowing();

    timeline.touchStart(300);
    for (let step = 1; step <= 4; step += 1) {
      timeline.touchDragUp(300 + step, 1);
      timeline.render({ liveHead: [row(20, step * ROW_HEIGHT)] });
      await timeline.settle(1);
    }
    const readingOffset = timeline.scrollTop();
    timeline.render({ liveHead: [row(20, 240)] });
    await timeline.settle();

    expect(timeline.scrollTop()).toBe(readingOffset);
    expect(timeline.distanceFromEnd()).toBeGreaterThan(ROW_HEIGHT);
  });

  it("updates the reading anchor during slow detached upward scrolling", async () => {
    const history = Array.from({ length: 20 }, (_, index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();

    // Detach near the end and let readingAnchor lock onto message-17.
    timeline.scrollUp(8);
    await timeline.settle();

    // Slowly scroll up 1px at a time so the reader is now looking at message-14.
    for (let step = 0; step < 120; step += 1) {
      timeline.scrollUp(1);
    }
    await timeline.settle();
    const readingTop = timeline.rowTop("message-14");

    // Grow message-16 below message-14 (above the stale message-17 anchor); message-14 must stay put.
    const grownHistory = history.map((item, index) => (index === 16 ? row(16, 200) : item));
    timeline.render({ historyMounted: grownHistory });
    await timeline.settle();

    expect(timeline.rowTop("message-14")).toBe(readingTop);
  });
});

describe("web virtualizer reconcile stability", () => {
  it("settles without nested update loops when virtualized rows grow far past estimates above a mounted anchor", async () => {
    const mounted = Array.from({ length: 10 }, (_, index) => row(500 + index));
    const timeline = mountTimeline(mounted, { viewportHeight: 200 });
    await timeline.settle();
    timeline.scrollUp(200);
    await timeline.settle();
    const readingTop = timeline.rowTop("message-500");

    const virtualized = Array.from({ length: 500 }, (_, index) => thoughtRow(index, 800));
    timeline.render({ historyVirtualized: virtualized, historyMounted: mounted });
    await timeline.settle();

    expect(timeline.rowTop("message-500")).toBe(readingTop);
    expect(timeline.rowBottom("thought-499")).toBe(readingTop);
  });

  it("does not overflow React update depth via reconcileReadingPosition when growing virtualized rows reach the start on desktop", async () => {
    const mounted = Array.from({ length: 10 }, (_, index) => row(400 + index));
    const timeline = mountTimeline(mounted, {
      viewportHeight: 200,
      isMobileBreakpoint: false,
    });
    await timeline.settle();
    timeline.scrollUp(200);
    await timeline.settle();
    const readingTop = timeline.rowTop("message-400");

    const virtualized = Array.from({ length: 170 }, (_, index) => thoughtRow(index, 800));
    timeline.render({ historyVirtualized: virtualized, historyMounted: mounted });
    await timeline.settle();

    expect(timeline.rowTop("message-400")).toBe(readingTop);
    expect(timeline.rowBottom("thought-169")).toBe(readingTop);
  });

  it("does not runaway-loop when unmeasured virtualized rows shrink near the bottom of a long chat", async () => {
    const virtualized = Array.from({ length: 2000 }, (_, index) => assistantRow(index, 20));
    const mounted = Array.from({ length: 10 }, (_, index) => row(2000 + index, 40));
    const timeline = mountTimeline(mounted, {
      historyVirtualized: virtualized,
      viewportHeight: 600,
    });
    await timeline.settle(10);
    timeline.scrollUp(120);
    await timeline.settle(10);

    const readingTop = timeline.rowTop("message-2000");
    timeline.render({}, { contentMaxWidth: 360 });
    await timeline.settle(10);

    expect(timeline.rowTop("message-2000")).toBe(readingTop);
    expect(timeline.rowBottom("assistant-1999")).toBe(readingTop);
    expect(timeline.rowTop("assistant-1990")).toBe(readingTop - 200);
  });

  it("keeps a mounted anchor near the bottom when prepended virtualized rows shrink below estimate", async () => {
    const mounted = Array.from({ length: 10 }, (_, index) => row(40 + index, 40));
    const timeline = mountTimeline(mounted, { viewportHeight: 200 });
    await timeline.settle();
    timeline.scrollUp(60);
    await timeline.settle();
    const readingTop = timeline.rowTop("message-44");

    const virtualized = Array.from({ length: 40 }, (_, index) => assistantRow(index, 40));
    timeline.render({ historyVirtualized: virtualized, historyMounted: mounted });
    await timeline.settle();

    expect(timeline.rowTop("message-44")).toBe(readingTop);
    expect(timeline.rowBottom("assistant-39")).toBe(timeline.rowTop("message-40"));
  });

  it("settles across frames without hitting React update depth limits for hundreds of tiny virtualized rows", async () => {
    const mounted = Array.from({ length: 4 }, (_, index) => row(800 + index, 40));
    const virtualized = Array.from({ length: 800 }, (_, index) => assistantRow(index, 2));
    const timeline = mountTimeline(mounted, {
      historyVirtualized: virtualized,
      viewportHeight: 1200,
    });
    await timeline.settle(16);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    const readingTop = timeline.rowTop("message-800");
    timeline.hold("message-800", () => timeline.render({}, { contentMaxWidth: 360 }));
    await timeline.settle(16);

    expect(timeline.rowTop("message-800")).toBe(readingTop);
    expect(timeline.rowBottom("assistant-799")).toBe(readingTop);
    expect(timeline.rowTop("assistant-700")).toBe(readingTop - 200);
  });

  it("resumes following when a layout commit precedes the scroll event at the bottom", async () => {
    const mounted = Array.from({ length: 10 }, (_, index) => row(index, 40));
    const timeline = mountTimeline(mounted, { viewportHeight: 200 });
    await timeline.settle();
    timeline.scrollUp(120);
    await timeline.settle();

    timeline.scrollTo(1000);
    timeline.render({ historyMounted: [...mounted] });
    await timeline.settle();

    timeline.render({ liveHead: [row(10, 40)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBe(0);
  });

  it("mounts the top of a newly virtualized block when all history fits in the viewport", async () => {
    const timeline = mountTimeline([row(99, 40)], {
      viewportHeight: 1200,
      isMobileBreakpoint: false,
    });
    await timeline.settle();

    timeline.render({
      historyVirtualized: Array.from({ length: 24 }, (_, index) => thoughtRow(index, 40)),
    });
    await timeline.settle();

    expect(timeline.scrollTop()).toBe(0);
    expect(timeline.rowTop("thought-0")).toBe(48);
    expect(timeline.rowTop("message-99")).toBe(48 + 24 * 40);
  });

  it("mounts the top of a newly virtualized block when a mounted row shrinks in the same commit", async () => {
    const timeline = mountTimeline([row(99, 1100)], {
      viewportHeight: 1200,
      isMobileBreakpoint: false,
    });
    await timeline.settle();
    expect(timeline.scrollTop()).toBe(0);

    timeline.render({
      historyVirtualized: Array.from({ length: 24 }, (_, index) => thoughtRow(index, 40)),
      historyMounted: [row(99, 40)],
    });
    await timeline.settle();

    expect(timeline.scrollTop()).toBe(0);
    expect(timeline.rowTop("message-99")).toBe(1008);
    expect(timeline.rowTop("thought-0")).toBe(48);
  });

  it("scrolls smoothly up across mixed compact, 0px, and display:none plugin rows without anchor jumps", async () => {
    injectTestStyle(`[data-history-row-id^="hidden-plugin-"] { display: none !important; }`);
    const virtualized = Array.from({ length: 120 }, (_, index) => {
      if (index % 3 === 0) return pluginRow(index, 24, "hidden-plugin");
      if (index % 3 === 1) return pluginRow(index, null, "empty-plugin");
      return pluginRow(index, 24, "plugin");
    });
    const mounted = Array.from({ length: 10 }, (_, index) => row(120 + index, 40));
    const reportedReadingIds: (string | null)[] = [];
    const timeline = mountTimeline(mounted, {
      historyVirtualized: virtualized,
      viewportHeight: 320,
      hostMarginTop: 60,
      onReadingPositionChange: (rowId) => {
        reportedReadingIds.push(rowId);
      },
    });
    await timeline.settle(8);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    const scrollContainer = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
    expect(scrollContainer.getBoundingClientRect().top).toBeGreaterThanOrEqual(60);

    const findVisibleRowNearTop = () => {
      const containerTop = scrollContainer.getBoundingClientRect().top;
      for (const element of host.querySelectorAll<HTMLElement>("[data-history-row-id]")) {
        const bounds = element.getBoundingClientRect();
        if (bounds.height <= 0) continue;
        const relativeTop = bounds.top - containerTop;
        if (relativeTop >= 0 && relativeTop < 160) {
          return { id: element.dataset.historyRowId!, top: relativeTop };
        }
      }
      throw new Error("Expected a visible non-empty row near the top of the viewport");
    };

    const stepPx = 120;
    for (let step = 0; step < 6; step += 1) {
      const anchor = findVisibleRowNearTop();
      timeline.scrollUp(stepPx);
      await timeline.settle(8);
      expect(timeline.rowTop(anchor.id)).toBe(anchor.top + stepPx);
    }

    expect(reportedReadingIds.some((id) => id?.startsWith("hidden-plugin-"))).toBe(false);
    expect(reportedReadingIds.at(-1)).toMatch(/^(plugin|message)-/);
  });

  it("preserves mounted anchor projection when display:none plugin rows lead or precede the anchor", async () => {
    injectTestStyle(`[data-history-row-id^="hidden-plugin-"] { display: none !important; }`);
    const mounted: StreamItem[] = [
      pluginRow(200, 24, "hidden-plugin"),
      row(100, 40),
      pluginRow(201, 24, "hidden-plugin"),
      pluginRow(202, null, "empty-plugin"),
      ...Array.from({ length: 8 }, (_, index) => row(101 + index, 40)),
    ];
    const reportedReadingIds: (string | null)[] = [];
    const timeline = mountTimeline(mounted, {
      viewportHeight: 200,
      hostMarginTop: 60,
      onReadingPositionChange: (rowId) => {
        reportedReadingIds.push(rowId);
      },
    });
    await timeline.settle();
    timeline.scrollUp(120);
    await timeline.settle();

    const readingTop = timeline.rowTop("message-101");

    const firstVirtualizedBatch = Array.from({ length: 60 }, (_, index) => {
      if (index === 59) return pluginRow(index, 24, "plugin");
      if (index % 3 === 0) return pluginRow(index, 24, "hidden-plugin");
      if (index % 3 === 1) return pluginRow(index, null, "empty-plugin");
      return pluginRow(index, 24, "plugin");
    });
    timeline.render({
      historyVirtualized: firstVirtualizedBatch,
      historyMounted: mounted,
    });
    await timeline.settle(8);

    expect(timeline.rowTop("message-101")).toBe(readingTop);
    expect(timeline.rowBottom("plugin-59")).toBe(timeline.rowTop("message-100"));

    const olderVirtualizedBatch = Array.from({ length: 40 }, (_, index) =>
      index % 2 === 0
        ? pluginRow(1000 + index, 24, "hidden-plugin")
        : pluginRow(1000 + index, 24, "plugin"),
    );
    timeline.render({
      historyVirtualized: [...olderVirtualizedBatch, ...firstVirtualizedBatch],
      historyMounted: mounted,
    });
    await timeline.settle(8);

    expect(timeline.rowTop("message-101")).toBe(readingTop);
    expect(timeline.rowBottom("plugin-59")).toBe(timeline.rowTop("message-100"));
    expect(reportedReadingIds.some((id) => id?.startsWith("hidden-plugin-"))).toBe(false);
  });

  it.each(["historyMounted", "liveHead", "historyVirtualized"] as const)(
    "hands anchor ownership to the next visible row when the anchored %s plugin row becomes display:none",
    async (lane) => {
      const items: StreamItem[] = [
        ...Array.from({ length: 10 }, (_, index) => row(index, 40)),
        pluginRow(10, 40, "dynamic-anchor"),
        ...Array.from({ length: 9 }, (_, index) => row(11 + index, 40)),
      ];
      const splitSegments = (source: StreamItem[]) => {
        if (lane === "liveHead") {
          return {
            historyVirtualized: [],
            historyMounted: source.slice(0, 8),
            liveHead: source.slice(8),
          };
        }
        if (lane === "historyVirtualized") {
          return {
            historyVirtualized: source.slice(0, 16),
            historyMounted: source.slice(16),
            liveHead: [],
          };
        }
        return {
          historyVirtualized: [],
          historyMounted: source,
          liveHead: [],
        };
      };

      const initial = splitSegments(items);
      const reportedReadingIds: (string | null)[] = [];
      const timeline = mountTimeline(initial.historyMounted, {
        historyVirtualized: initial.historyVirtualized,
        liveHead: initial.liveHead,
        viewportHeight: 200,
        onReadingPositionChange: (rowId) => {
          reportedReadingIds.push(rowId);
        },
      });
      await timeline.settle(8);
      timeline.scrollUp(216);
      await timeline.settle(8);

      expect(reportedReadingIds.at(-1)).toBe("dynamic-anchor-10");
      const scrollTopBeforeHide = timeline.scrollTop();

      injectTestStyle(`[data-history-row-id="dynamic-anchor-10"] { display: none !important; }`);
      await timeline.settle(8);

      expect(reportedReadingIds.at(-1)).toBe("message-11");
      expect(timeline.scrollTop()).toBe(scrollTopBeforeHide);
      const nextVisibleTop = timeline.rowTop("message-11");

      const grownItems = items.map((item, index) => (index === 8 ? row(8, 120) : item));
      timeline.render(splitSegments(grownItems));
      await timeline.settle(8);

      expect(timeline.rowTop("message-11")).toBe(nextVisibleTop);
      expect(reportedReadingIds.at(-1)).toBe("message-11");
    },
  );

  it.each(["historyMounted", "liveHead", "historyVirtualized"] as const)(
    "compensates upper-row growth in the same commit when the anchored %s plugin row becomes display:none",
    async (lane) => {
      const items: StreamItem[] = [
        ...Array.from({ length: 10 }, (_, index) => row(index, 40)),
        pluginRow(10, 40, "same-commit-anchor"),
        ...Array.from({ length: 9 }, (_, index) => row(11 + index, 40)),
      ];
      const splitSegments = (source: StreamItem[]) => {
        if (lane === "liveHead") {
          return {
            historyVirtualized: [],
            historyMounted: source.slice(0, 8),
            liveHead: source.slice(8),
          };
        }
        if (lane === "historyVirtualized") {
          return {
            historyVirtualized: source.slice(0, 16),
            historyMounted: source.slice(16),
            liveHead: [],
          };
        }
        return {
          historyVirtualized: [],
          historyMounted: source,
          liveHead: [],
        };
      };

      const initial = splitSegments(items);
      const reportedReadingIds: (string | null)[] = [];
      const timeline = mountTimeline(initial.historyMounted, {
        historyVirtualized: initial.historyVirtualized,
        liveHead: initial.liveHead,
        viewportHeight: 200,
        onReadingPositionChange: (rowId) => {
          reportedReadingIds.push(rowId);
        },
      });
      await timeline.settle(8);
      timeline.scrollUp(216);
      await timeline.settle(8);

      expect(reportedReadingIds.at(-1)).toBe("same-commit-anchor-10");
      expect(timeline.rowTop("same-commit-anchor-10")).toBe(0);

      // Hide the current anchor and grow an upper row by 80px in the same layout commit.
      const grownItems = items.map((item, index) => (index === 8 ? row(8, 120) : item));
      injectTestStyle(
        `[data-history-row-id="same-commit-anchor-10"] { display: none !important; }`,
      );
      timeline.render(splitSegments(grownItems));
      await timeline.settle(8);

      expect(timeline.rowTop("message-11")).toBe(0);
      expect(reportedReadingIds.at(-1)).toBe("message-11");
    },
  );

  it("keeps the next visible virtualized row mounted and anchored when a hidden virtual anchor shifts past the viewport window", async () => {
    const virtualized: StreamItem[] = [
      ...Array.from({ length: 100 }, (_, index) => thoughtRow(index, 40)),
      pluginRow(100, 40, "cross-window-anchor"),
      row(101, 40),
      ...Array.from({ length: 38 }, (_, index) => thoughtRow(102 + index, 40)),
    ];
    const mounted = Array.from({ length: 10 }, (_, index) => row(140 + index, 40));
    const reportedReadingIds: (string | null)[] = [];
    const timeline = mountTimeline(mounted, {
      historyVirtualized: virtualized,
      viewportHeight: 200,
      onReadingPositionChange: (rowId) => {
        reportedReadingIds.push(rowId);
      },
    });
    await timeline.settle(8);
    timeline.scrollUp(1776);
    await timeline.settle(8);
    timeline.scrollUp(40);
    await timeline.settle(8);

    expect(reportedReadingIds.at(-1)).toBe("cross-window-anchor-100");
    expect(timeline.rowTop("cross-window-anchor-100")).toBe(0);

    // Hide the anchored virtual row and grow an upper row by +600px (> viewport + overscan) in one commit.
    const grownVirtualized = virtualized.map((item, index) =>
      index === 92 ? thoughtRow(92, 640) : item,
    );
    injectTestStyle(
      `[data-history-row-id="cross-window-anchor-100"] { display: none !important; }`,
    );
    timeline.render({
      historyVirtualized: grownVirtualized,
      historyMounted: mounted,
    });
    await timeline.settle(8);

    expect(host.querySelector('[data-history-row-id="message-101"]')).not.toBeNull();
    expect(timeline.rowTop("message-101")).toBe(0);
    expect(reportedReadingIds.at(-1)).toBe("message-101");
  });

  it("clears cached positive height when a measured mounted plugin row becomes display:none before virtualization", async () => {
    const tallPlugin = pluginRow(0, 800, "tall-plugin");
    const trailingRows = Array.from({ length: 50 }, (_, index) => row(index + 1, 40));
    const timeline = mountTimeline([tallPlugin, ...trailingRows], {
      viewportHeight: 200,
    });
    await timeline.settle(8);

    const scrollContainer = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
    expect(scrollContainer.scrollHeight).toBe(48 + 800 + 50 * 40 + 16);

    injectTestStyle(`[data-history-row-id="tall-plugin-0"] { display: none !important; }`);
    await timeline.settle(8);

    timeline.render({
      historyVirtualized: [tallPlugin, ...trailingRows.slice(0, 44)],
      historyMounted: trailingRows.slice(44),
    });
    await timeline.settle(8);

    expect(host.querySelector('[data-history-row-id="tall-plugin-0"]')).toBeNull();
    expect(scrollContainer.scrollHeight).toBe(48 + 50 * 40 + 16);
  });

  it("ignores layout and reading reports while an active viewport is hidden by an ancestor display:none", async () => {
    const mounted = Array.from({ length: 30 }, (_, index) => row(index, 40));
    const reportedReadingIds: (string | null)[] = [];
    const timeline = mountTimeline(mounted, {
      viewportHeight: 200,
      onReadingPositionChange: (rowId) => {
        reportedReadingIds.push(rowId);
      },
    });
    await timeline.settle(8);
    timeline.scrollUp(616);
    await timeline.settle(8);

    expect(reportedReadingIds.at(-1)).toBe("message-10");
    const readingTopBeforeHide = timeline.rowTop("message-10");
    const scrollTopBeforeHide = timeline.scrollTop();
    reportedReadingIds.length = 0;

    host.style.display = "none";
    await timeline.settle(4);
    timeline.render({ historyMounted: [...mounted] });
    await timeline.settle(4);

    expect(reportedReadingIds).toEqual([]);

    host.style.display = "flex";
    await timeline.settle(8);

    expect(reportedReadingIds.at(-1)).toBe("message-10");
    expect(timeline.scrollTop()).toBe(scrollTopBeforeHide);
    expect(timeline.rowTop("message-10")).toBe(readingTopBeforeHide);

    const grown = mounted.map((item, index) => (index === 5 ? row(5, 120) : item));
    timeline.render({ historyMounted: grown });
    await timeline.settle(8);

    expect(timeline.rowTop("message-10")).toBe(readingTopBeforeHide);

    // Jumping back to top right after becoming visible must not snap back to the pre-hide offset.
    host.style.display = "none";
    await timeline.settle(4);
    host.style.display = "flex";
    timeline.scrollTo(0);
    timeline.render({ historyMounted: [...grown] });
    await timeline.settle(4);

    expect(timeline.scrollTop()).toBe(0);
  });

  it("keeps empty-chat placeholder visible when pluginFooters mounts alongside null liveAuxiliary", async () => {
    const timeline = mountTimeline([], {
      viewportHeight: 200,
      listEmptyComponent: <div data-testid="empty-chat">Start chatting with this agent...</div>,
      pluginFooters: <div data-testid="null-footer-host" />,
    });
    await timeline.settle(4);

    expect(host.querySelector('[data-testid="empty-chat"]')?.textContent).toBe(
      "Start chatting with this agent...",
    );
    expect(host.querySelector('[data-testid="null-footer-host"]')).not.toBeNull();
  });

  it("keeps bottom pinned across async pluginFooters growth, shrink, and unmount without yanking a scrolled-up reader", async () => {
    let setFooterHeight: ((height: number | null) => void) | null = null;
    function DynamicPluginFooter() {
      const [height, setHeight] = React.useState<number | null>(40);
      setFooterHeight = setHeight;
      const boxStyle = React.useMemo(() => (height === null ? undefined : { height }), [height]);
      return height === null ? null : <div data-testid="dynamic-plugin-footer" style={boxStyle} />;
    }

    const rows = Array.from({ length: 12 }, (_, index) => row(index, 40));
    const timeline = mountTimeline(rows, {
      viewportHeight: 200,
      pluginFooters: <DynamicPluginFooter />,
    });
    await timeline.settle(8);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    // Grow asynchronously while following the bottom.
    act(() => setFooterHeight?.(140));
    await timeline.settle(8);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    // Shrink asynchronously while following the bottom.
    act(() => setFooterHeight?.(60));
    await timeline.settle(8);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    // Scroll up to read an earlier message, then grow footer: reader must stay put.
    timeline.scrollUp(240);
    await timeline.settle(8);
    const detachedScrollTop = timeline.scrollTop();
    const readingTopBeforeGrowth = timeline.rowTop("message-6");

    act(() => setFooterHeight?.(200));
    await timeline.settle(8);
    expect(timeline.scrollTop()).toBe(detachedScrollTop);
    expect(timeline.rowTop("message-6")).toBe(readingTopBeforeGrowth);

    // Return to bottom and unmount footer content (null): stays pinned to bottom.
    act(() => {
      const scrollContainer = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
      scrollContainer.dispatchEvent(new Event("scroll"));
    });
    await timeline.settle(4);
    act(() => setFooterHeight?.(null));
    await timeline.settle(8);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
  });

  it("projects cleanly to bottom when historyMounted shrinks in a >100 row virtualized timeline", async () => {
    const virtualized = Array.from({ length: 110 }, (_, index) => row(index, 40));
    const mounted = Array.from({ length: 14 }, (_, index) => assistantRow(110 + index, 80));
    const timeline = mountTimeline(mounted, {
      historyVirtualized: virtualized,
      viewportHeight: 300,
    });
    await timeline.settle(8);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    // Collapse mounted rows (e.g. turn_completed folds 10 rows into 1 summary row) while at bottom.
    const collapsedMounted = [mounted[0]!, mounted.at(-1)!];
    timeline.render({ historyVirtualized: virtualized, historyMounted: collapsedMounted });
    await timeline.settle(8);

    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
    // Ensure virtualized rows right above the collapsed window are mounted and visible (no blank range).
    expect(host.querySelector('[data-history-row-id="message-109"]')).not.toBeNull();
  });
});

describe("web retained panel", () => {
  const history = Array.from({ length: 30 }, (_, index) =>
    index % 2 === 0 ? row(index, 60) : assistantRow(index, 60),
  );

  it("releases timeline rows while inactive and restores the reading position on return", async () => {
    const reportedReadingIds: (string | null)[] = [];
    const timeline = mountTimeline(history, {
      viewportHeight: 200,
      onReadingPositionChange: (rowId) => {
        reportedReadingIds.push(rowId);
      },
    });
    await timeline.settle(8);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    timeline.scrollUp(700);
    await timeline.settle(8);
    const scrollTopBeforeHide = timeline.scrollTop();
    const readingIdBeforeHide = reportedReadingIds.at(-1);
    expect(scrollTopBeforeHide).toBeGreaterThan(0);
    expect(timeline.distanceFromEnd()).toBeGreaterThan(0);
    expect(readingIdBeforeHide).not.toBeNull();

    const scrollContainer = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer!.querySelectorAll("[data-history-row-id]").length).toBeGreaterThan(0);

    timeline.setActive(false);
    await timeline.settle(8);
    expect(host.querySelector('[data-testid="agent-chat-scroll"]')).toBe(scrollContainer);
    expect(scrollContainer!.querySelectorAll("[data-history-row-id]").length).toBe(0);

    timeline.setActive(true);
    await timeline.settle(8);
    expect(scrollContainer!.querySelectorAll("[data-history-row-id]").length).toBeGreaterThan(0);
    expect(Math.abs(timeline.scrollTop() - scrollTopBeforeHide)).toBeLessThanOrEqual(1);
    expect(reportedReadingIds.at(-1)).toBe(readingIdBeforeHide);
  });

  it("stays pinned to the bottom across an inactive retained panel cycle", async () => {
    const timeline = mountTimeline(history, { viewportHeight: 200 });
    await timeline.settle(8);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    timeline.setActive(false);
    await timeline.settle(8);
    const scrollContainer = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
    expect(scrollContainer.querySelectorAll("[data-history-row-id]").length).toBe(0);

    timeline.setActive(true);
    await timeline.settle(8);
    expect(scrollContainer.querySelectorAll("[data-history-row-id]").length).toBeGreaterThan(0);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
  });
});
