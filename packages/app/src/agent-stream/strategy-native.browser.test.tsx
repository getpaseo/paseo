import React, {
  act,
  createRef,
  Profiler,
  useLayoutEffect,
  type ReactNode,
  type RefObject,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { Platform, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { usePanelStore } from "@/stores/panel-store";
import { solveShellLayout } from "@/shell-layout";
import {
  NATIVE_VIEWPORT_SHELL_INTENT,
  NativeViewportShell,
  mountedHistory,
  renderNativeViewport,
} from "./native-viewport.browser-support";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import type { StreamItem } from "@/types/stream";
import { estimateInitialStreamItemHeight } from "./initial-row-estimate";
import { EndPinnedScrollView, type EndPinMode } from "./native-end-pin";
import { useIsNearBottom, useNearBottom } from "./near-bottom";
import type { StreamRenderInput, StreamViewportHandle } from "./strategy";
import { ChatFindPendingJumpProvider, ChatFindSelectionProvider } from "@/agent-stream/chat-find";
import { StreamTopCoverProvider, StreamTopOverlayProvider } from "./top-overlay";
import {
  computeEstimatedNativeListSize,
  createNativeStreamStrategy,
  shouldEnableMvcp,
} from "./strategy-native";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ROW_HEIGHT = 120;
const REVISIT_ROW_STYLE = { height: 200 };
const ROW_COUNT = 30;
const VIEWPORT_WIDTH = 390;
const VIEWPORT_HEIGHT = 400;
const FILL = { flex: 1 };
const ROW_STYLE = { height: ROW_HEIGHT };
const LIVE_FOOTER_STYLE = { height: 24 };
// Rows drawn at exactly the list's first guess. LegendList corrects a wrong guess through the native
// scroll view's visible-content keeping, which a browser lacks, so rows would drift after a jump.
const ESTIMATED_ROW_HEIGHT = estimateInitialStreamItemHeight(makeRows(1)[0]!, VIEWPORT_WIDTH)!;
const ESTIMATED_ROW_STYLE = { height: ESTIMATED_ROW_HEIGHT };

const INTENT = NATIVE_VIEWPORT_SHELL_INTENT;

function makeRows(count: number, idPrefix = "msg-"): StreamItem[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "user_message" as const,
    id: `${idPrefix}${index}`,
    text: `Message ${index}`,
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  }));
}

/** A timeline whose rows are all mounted history, with the boundary flags that say so. */
let root: Root;
let host: HTMLDivElement;
const initialPanelState = usePanelStore.getState();

beforeEach(async () => {
  usePanelStore.setState(initialPanelState, true);
  await page.viewport(VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
  host = document.createElement("div");
  host.style.cssText = `display:flex;flex-direction:column;width:${VIEWPORT_WIDTH}px;height:${VIEWPORT_HEIGHT}px`;
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
  usePanelStore.setState(initialPanelState, true);
});

function countRenderedRows(): number {
  return host.querySelectorAll('[data-testid^="native-row-"]').length;
}

const Shell = NativeViewportShell;

function triggerScrollDragEvent(
  scroller: HTMLElement,
  eventName:
    | "onScrollBeginDrag"
    | "onScrollEndDrag"
    | "onMomentumScrollBegin"
    | "onMomentumScrollEnd",
) {
  const fiberKey = Object.keys(scroller).find((key) => key.startsWith("__reactFiber$"));
  if (!fiberKey) throw new Error("Expected React fiber on scroller element");
  let fiber = (
    scroller as unknown as Record<
      string,
      { return?: unknown; memoizedProps?: Record<string, unknown> }
    >
  )[fiberKey];
  while (fiber) {
    const handler = fiber.memoizedProps?.[eventName];
    if (typeof handler === "function") {
      handler({
        nativeEvent: {
          contentOffset: { x: scroller.scrollLeft, y: scroller.scrollTop },
          contentSize: { width: scroller.scrollWidth, height: scroller.scrollHeight },
          layoutMeasurement: { width: scroller.clientWidth, height: scroller.clientHeight },
        },
        timeStamp: Date.now(),
      });
      return;
    }
    fiber = fiber.return as typeof fiber;
  }
  throw new Error(`Expected ${eventName} handler in ScrollView fiber tree`);
}

async function openMobileSidebar() {
  await act(async () => {
    usePanelStore.getState().showMobileAgentList();
  });
}

async function closeMobileSidebar() {
  await act(async () => {
    usePanelStore.getState().showMobileAgent();
  });
}

// Twenty short rows (800 px) fit inside the 500 dp idle draw distance (100 px viewport + 750 px
// top buffer), so scrolling them between thresholds mounts and unmounts nothing.
const SHORT_ROW_COUNT = 20;
const SHORT_ROW_STYLE = { height: 40 };
const SHORT_VIEWPORT_STYLE = { height: 100 };

function renderShortRow(item: StreamItem) {
  return <View testID={`native-row-${item.id}`} style={SHORT_ROW_STYLE} />;
}

let commits = 0;
function countCommit() {
  commits += 1;
}

async function loadNoHistory() {
  return true;
}

function nextFrame() {
  return new Promise<number>((resolve) => requestAnimationFrame(resolve));
}

// The list places itself and widens its draw distance over several frames. Counting in frames lets
// a loaded machine take as long as it needs.
async function waitForCommitsToStop() {
  let seen = -1;
  while (seen !== commits) {
    seen = commits;
    await act(async () => {
      for (let frame = 0; frame < 10; frame += 1) await nextFrame();
    });
  }
}

function effectiveOpacity(node: Element): number {
  let opacity = 1;
  for (let el: Element | null = node; el && el !== host; el = el.parentElement) {
    opacity *= Number(getComputedStyle(el).opacity);
  }
  return opacity;
}

describe("computeEstimatedNativeListSize", () => {
  it("leaves out the docked composer, and the header only when it does not float over the list", () => {
    const viewport = {
      width: 390,
      height: 844,
      safeArea: { top: 47, bottom: 34, left: 0, right: 0 },
      topBand: null,
      divisions: [],
      verticalBarEdge: "none" as const,
      verticalBar: null,
      occlusions: [],
      fontScale: 1,
    };

    // The resting dock in this web build: a 120dp input box above the 34dp safe area.
    const dockHeight = 154;
    const nonFloating = solveShellLayout(viewport, { ...INTENT, floatingHeaderEligible: false });
    expect(nonFloating.center.chrome.floatingHeader).toBe(false);
    expect(computeEstimatedNativeListSize(nonFloating.center)).toEqual({
      width: nonFloating.center.width,
      height: nonFloating.center.height - nonFloating.center.chrome.headerHeight - dockHeight,
    });

    const floating = solveShellLayout(viewport, { ...INTENT, floatingHeaderEligible: true });
    expect(floating.center.chrome.floatingHeader).toBe(true);
    expect(computeEstimatedNativeListSize(floating.center)).toEqual({
      width: floating.center.width,
      // The header lies over the list, so neither it nor the top inset shortens the list.
      height: floating.center.height - dockHeight,
    });

    expect(
      computeEstimatedNativeListSize({
        ...nonFloating.center,
        width: -10,
        height: 20,
      }),
    ).toEqual({ width: 0, height: 0 });
  });
});

describe("NativeStreamViewport", () => {
  function renderMountedHistory(options: {
    strategy: ReturnType<typeof createNativeStreamStrategy>;
    agentId: string;
    rows: StreamItem[];
    rowStyle?: { height: number };
    onInitialHistoryVisibilityChange?: (visible: boolean) => void;
    onNearBottomChange?: (nearBottom: boolean) => void;
    onReadingPositionChange?: (rowId: string | null) => void;
    onRenderRow?: (item: StreamItem) => void;
    viewportRef?: RefObject<StreamViewportHandle | null>;
    topOverlayInset?: number;
    topCoverHeight?: number;
    findSelectedMessageId?: string | null;
    findPendingJumpTarget?: boolean;
    hasPendingJumpTarget?: boolean;
  }) {
    const viewportRef = options.viewportRef ?? createRef<StreamViewportHandle | null>();
    const rowStyle = options.rowStyle ?? ROW_STYLE;
    return act(async () => {
      root.render(
        <Shell>
          <Profiler id="timeline" onRender={countCommit}>
            <View style={FILL}>
              <StreamTopOverlayProvider value={options.topOverlayInset ?? 0}>
                <StreamTopCoverProvider value={options.topCoverHeight ?? 0}>
                  <ChatFindSelectionProvider value={options.findSelectedMessageId ?? null}>
                    <ChatFindPendingJumpProvider value={options.findPendingJumpTarget ?? false}>
                      {renderNativeViewport({
                        strategy: options.strategy,
                        viewportRef,
                        agentId: options.agentId,
                        rows: options.rows,
                        rowStyle,
                        hasPendingJumpTarget: options.hasPendingJumpTarget,
                        onInitialHistoryVisibilityChange: options.onInitialHistoryVisibilityChange,
                        onNearBottomChange: options.onNearBottomChange,
                        onReadingPositionChange: options.onReadingPositionChange,
                        onRenderRow: options.onRenderRow,
                      })}
                    </ChatFindPendingJumpProvider>
                  </ChatFindSelectionProvider>
                </StreamTopCoverProvider>
              </StreamTopOverlayProvider>
            </View>
          </Profiler>
        </Shell>,
      );
    });
  }

  it("mounts with a viewport-first drawDistance, expands after onReady, and reports visibility once", async () => {
    const strategy = createNativeStreamStrategy();
    const rows = makeRows(ROW_COUNT);
    const visibilityEvents: boolean[] = [];
    const nearBottomEvents: boolean[] = [];
    let rowsAtFirstVisibility: number | null = null;
    let nearBottomCountAtFirstVisibility: number | null = null;

    await renderMountedHistory({
      strategy,
      agentId: "agent-1",
      rows,
      onInitialHistoryVisibilityChange: (visible) => {
        visibilityEvents.push(visible);
        if (visible && rowsAtFirstVisibility === null) {
          rowsAtFirstVisibility = countRenderedRows();
          nearBottomCountAtFirstVisibility = nearBottomEvents.length;
        }
      },
      onNearBottomChange: (value) => nearBottomEvents.push(value),
    });

    // Wait for initial visibility transition, then confirm drawDistance expands to the compact idle
    // reserve (500 dp) rather than the full 2000 dp scroll reserve.
    await expect.poll(() => rowsAtFirstVisibility).not.toBeNull();
    expect(rowsAtFirstVisibility).toBeGreaterThan(0);
    expect(rowsAtFirstVisibility).toBeLessThan(10);
    // Near-bottom events must stay quiet before onReady fires.
    expect(nearBottomCountAtFirstVisibility).toBe(0);

    await expect.poll(countRenderedRows).toBeGreaterThan((rowsAtFirstVisibility ?? 0) + 1);
    await waitForCommitsToStop();
    const rowsAtIdle = countRenderedRows();
    expect(rowsAtIdle).toBeLessThan(16);
    // Check the full event sequence after expansion finishes so late duplicates fail.
    expect(visibilityEvents).toEqual([false, true]);
  });

  it("promotes reserve from idle (500) to full scroll (2000) on drag, collapses to 100 on sidebar open, and restores idle (500) on sidebar close without jump", async () => {
    const originalOS = Platform.OS;
    // Use iOS so LegendList attaches native onScrollBeginDrag/onScrollEndDrag while JS scrolls
    // the DOM scroller to the bottom (Android's nativeInitialEndPin relies on Kotlin ScrollView).
    (Platform as { OS: string }).OS = "ios";
    try {
      const strategy = createNativeStreamStrategy();
      const rows = makeRows(ROW_COUNT);
      const lastRowTestId = `native-row-msg-${ROW_COUNT - 1}`;
      // 30 rows x 120px = 3600px, viewport = 400px -> visible rows ~26..29.
      // Idle reserve (500dp -> 750px top buffer) covers rows ~20..29; scroll reserve (2000dp -> 3000px) covers rows ~1..29.
      const idleReserveRowTestId = "native-row-msg-22";
      const scrollReserveRowTestId = "native-row-msg-14";

      await renderMountedHistory({
        strategy,
        agentId: "agent-two-stage",
        rows,
      });

      const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
      if (!scroller) throw new Error("Expected agent chat scroll container");

      // 1. Settle at compact idle reserve (500 dp): idle-buffer row mounts, far scroll-reserve row stays unmounted.
      await expect
        .poll(() => host.querySelector(`[data-testid="${idleReserveRowTestId}"]`))
        .not.toBeNull();
      await waitForCommitsToStop();
      const rowsAtIdle = countRenderedRows();
      expect(host.querySelector(`[data-testid="${scrollReserveRowTestId}"]`)).toBeNull();
      const scrollBeforeSidebar = scroller.scrollTop;
      const lastRowRectBeforeSidebar = host
        .querySelector(`[data-testid="${lastRowTestId}"]`)
        ?.getBoundingClientRect();
      expect(lastRowRectBeforeSidebar).toBeDefined();

      // 2. Open sidebar while at idle (500 dp) -> collapses off-screen reserve back to 100 dp.
      await openMobileSidebar();
      await expect
        .poll(() => host.querySelector(`[data-testid="${idleReserveRowTestId}"]`))
        .toBeNull();
      const rowsCollapsedFromIdle = countRenderedRows();
      expect(rowsCollapsedFromIdle).toBeLessThan(rowsAtIdle);
      expect(host.querySelector(`[data-testid="${lastRowTestId}"]`)).not.toBeNull();
      expect(scroller.scrollTop).toBe(scrollBeforeSidebar);
      expect(
        host.querySelector(`[data-testid="${lastRowTestId}"]`)?.getBoundingClientRect().top,
      ).toBe(lastRowRectBeforeSidebar!.top);

      // 3. Close sidebar WITHOUT switching -> restores compact idle reserve (500 dp) with zero jump.
      await closeMobileSidebar();
      await expect
        .poll(() => host.querySelector(`[data-testid="${idleReserveRowTestId}"]`))
        .not.toBeNull();
      await waitForCommitsToStop();
      expect(host.querySelector(`[data-testid="${scrollReserveRowTestId}"]`)).toBeNull();
      const rowsRestoredIdle = countRenderedRows();
      expect(rowsRestoredIdle).toBeGreaterThan(rowsCollapsedFromIdle);
      expect(scroller.scrollTop).toBe(scrollBeforeSidebar);
      expect(
        host.querySelector(`[data-testid="${lastRowTestId}"]`)?.getBoundingClientRect().top,
      ).toBe(lastRowRectBeforeSidebar!.top);

      // 4. Begin user drag -> immediately promotes reserve to full 2000 dp.
      await act(async () => {
        triggerScrollDragEvent(scroller, "onScrollBeginDrag");
      });
      await expect.poll(countRenderedRows).toBeGreaterThan(rowsRestoredIdle + 6);
      expect(host.querySelector(`[data-testid="${scrollReserveRowTestId}"]`)).not.toBeNull();
      const rowsAtScroll = countRenderedRows();
      await act(async () => {
        triggerScrollDragEvent(scroller, "onScrollEndDrag");
      });
      await waitForCommitsToStop();
      expect(countRenderedRows()).toBe(rowsAtScroll);

      // 5. Open sidebar while at full scroll reserve (2000 dp) -> collapses back to 100 dp.
      const scrollAfterDrag = scroller.scrollTop;
      await openMobileSidebar();
      await expect
        .poll(() => host.querySelector(`[data-testid="${idleReserveRowTestId}"]`))
        .toBeNull();
      expect(host.querySelector(`[data-testid="${scrollReserveRowTestId}"]`)).toBeNull();
      expect(countRenderedRows()).toBeLessThanOrEqual(rowsCollapsedFromIdle + 1);
      expect(host.querySelector(`[data-testid="${lastRowTestId}"]`)).not.toBeNull();
      expect(scroller.scrollTop).toBe(scrollAfterDrag);

      // 6. Close sidebar without switching -> restores compact idle reserve (500 dp), not 2000 dp.
      await closeMobileSidebar();
      await expect
        .poll(() => host.querySelector(`[data-testid="${idleReserveRowTestId}"]`))
        .not.toBeNull();
      await waitForCommitsToStop();
      expect(host.querySelector(`[data-testid="${scrollReserveRowTestId}"]`)).toBeNull();
      expect(countRenderedRows()).toBeLessThan(rowsAtScroll - 6);
      expect(countRenderedRows()).toBeLessThanOrEqual(rowsRestoredIdle + 1);
      expect(scroller.scrollTop).toBe(scrollAfterDrag);
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it("renders fewer distinct rows on a revisit and mounts the last row by placement", async () => {
    async function visit(agentId: string) {
      const afterPaint = createManualAfterPaintScheduler();
      const renderedRowIds = new Set<string>();
      await renderMountedHistory({
        strategy: createNativeStreamStrategy({ afterPaint }),
        agentId,
        rows: makeRows(ROW_COUNT),
        rowStyle: REVISIT_ROW_STYLE,
        onRenderRow: (item) => renderedRowIds.add(item.id),
      });
      await expect.poll(() => afterPaint.scheduledCount()).toBe(1);
      expect(host.querySelector(`[data-testid="native-row-msg-${ROW_COUNT - 1}"]`)).not.toBeNull();
      act(() => root.render(null));
      return renderedRowIds.size;
    }
    await visit("warm-shell");
    const first = await visit("revisited");
    expect(await visit("revisited")).toBeLessThan(first);
  });

  async function renderTimeline(options: {
    agentId: string;
    topOverlayInset?: number;
    topCoverHeight?: number;
  }) {
    const strategy = createNativeStreamStrategy();
    const viewportRef = createRef<StreamViewportHandle | null>();
    const readingRowIds: (string | null)[] = [];
    let isNearBottom = true;
    let rows = makeRows(ROW_COUNT);
    let findSelectedMessageId: string | null = null;
    let topCoverHeight = options.topCoverHeight;
    const render = (nextRows: StreamItem[] = rows) => {
      rows = nextRows;
      return renderMountedHistory({
        findSelectedMessageId,
        strategy,
        viewportRef,
        agentId: options.agentId,
        rows,
        rowStyle: ESTIMATED_ROW_STYLE,
        topOverlayInset: options.topOverlayInset,
        topCoverHeight,
        onNearBottomChange: (value) => {
          isNearBottom = value;
        },
        onReadingPositionChange: (rowId) => readingRowIds.push(rowId),
      });
    };
    await render();
    await waitForCommitsToStop();
    const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    if (!scroller) throw new Error("Expected agent chat scroll container");
    const handle = () => {
      if (!viewportRef.current) throw new Error("Expected a viewport handle");
      return viewportRef.current;
    };
    const selectInFind = (messageId: string | null) => {
      findSelectedMessageId = messageId;
      return render();
    };
    const coverTop = (height: number) => {
      topCoverHeight = height;
      return render();
    };
    return {
      render,
      coverTop,
      selectInFind,
      scroller,
      handle,
      isNearBottom: () => isNearBottom,
      readingRowId: () => readingRowIds.at(-1),
    };
  }

  function findRow(id: string) {
    return host.querySelector(`[data-testid="native-row-${id}"]`);
  }

  /** How far a row's top is below the top of the viewport. */
  function rowTop(id: string) {
    const row = findRow(id);
    const scroller = host.querySelector('[data-testid="agent-chat-scroll"]');
    if (!row || !scroller) return null;
    return Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
  }

  async function passFrames(count: number) {
    await act(async () => {
      for (let frame = 0; frame < count; frame += 1) await nextFrame();
    });
  }

  function distanceToEnd(scroller: HTMLElement) {
    return Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
  }

  it("jumps to an unmounted message and lands it 8 px below the top", async () => {
    const timeline = await renderTimeline({ agentId: "agent-jump" });
    expect(findRow("msg-5")).toBeNull();

    await act(async () => timeline.handle().scrollToMessage("msg-5"));

    await expect.poll(() => rowTop("msg-5")).toBe(8);
    await expect.poll(timeline.isNearBottom).toBe(false);
  });

  it("lands below whatever covers the top of the timeline", async () => {
    const timeline = await renderTimeline({ agentId: "agent-jump-overlay", topOverlayInset: 60 });

    await act(async () => timeline.handle().scrollToMessage("msg-5"));

    await expect.poll(() => rowTop("msg-5")).toBe(68);
    await passFrames(30);
    expect(rowTop("msg-5")).toBe(68);
    await expect.poll(timeline.readingRowId).toBe("msg-5");
  });

  it("lands below a bar floating over the content without moving the content", async () => {
    const timeline = await renderTimeline({ agentId: "agent-jump-cover", topCoverHeight: 60 });
    // The history header and the rows are all the content: nothing is padded for the bar.
    expect(timeline.scroller.scrollHeight).toBe(32 + ROW_COUNT * ESTIMATED_ROW_HEIGHT);

    await act(async () => timeline.handle().scrollToMessage("msg-5"));

    await expect.poll(() => rowTop("msg-5")).toBe(68);
    await expect.poll(timeline.readingRowId).toBe("msg-5");
  });

  it("brings a spot inside a message into view from either side", async () => {
    const timeline = await renderTimeline({ agentId: "agent-jump-region", topOverlayInset: 60 });
    const spot = (rowId: string) => () => ({ rowId, top: 40, height: 20 });

    // From below, the spot stops under the overlay.
    await act(async () => timeline.handle().scrollToMessage("msg-5", { region: spot("msg-5") }));
    await expect.poll(() => rowTop("msg-5")).toBe(68 - 40);
    await passFrames(30);
    expect(rowTop("msg-5")).toBe(68 - 40);

    // From above, it stops 24 px short of the bottom.
    await act(async () => timeline.handle().scrollToMessage("msg-20", { region: spot("msg-20") }));
    await expect.poll(() => rowTop("msg-20")).toBe(VIEWPORT_HEIGHT - 24 - 20 - 40);
    await passFrames(30);
    expect(rowTop("msg-20")).toBe(VIEWPORT_HEIGHT - 24 - 20 - 40);
  });

  it("lands on the same message when older history arrives mid-jump", async () => {
    const timeline = await renderTimeline({ agentId: "agent-jump-prepend" });
    const older = makeRows(10, "older-");

    await act(async () => timeline.handle().scrollToMessage("msg-5"));
    await timeline.render([...older, ...makeRows(ROW_COUNT)]);

    await expect.poll(() => rowTop("msg-5")).toBe(8);
    await passFrames(30);
    expect(rowTop("msg-5")).toBe(8);
  });

  it("stops following the end after a jump until the reader jumps to the bottom", async () => {
    const timeline = await renderTimeline({ agentId: "agent-jump-detach" });
    const atEnd = timeline.scroller.scrollTop;
    // The second to last message cannot reach the top, so the jump itself scrolls nowhere.
    await act(async () => timeline.handle().scrollToMessage("msg-28"));
    await passFrames(30);

    // A viewport resize is what a following list scrolls to the end for.
    host.style.height = "300px";
    await expect.poll(() => timeline.scroller.clientHeight).toBe(300);
    await passFrames(30);
    expect(timeline.scroller.scrollTop).toBe(atEnd);

    await act(async () => timeline.handle().scrollToBottom());
    await expect.poll(() => distanceToEnd(timeline.scroller)).toBe(0);
    host.style.height = "250px";
    await expect.poll(() => timeline.scroller.clientHeight).toBe(250);
    await expect.poll(() => distanceToEnd(timeline.scroller)).toBe(0);
    expect(timeline.isNearBottom()).toBe(true);
  });

  it("gives up a jump the moment the reader takes over the scroll", async () => {
    const originalOS = Platform.OS;
    // LegendList reports drags only off web.
    (Platform as { OS: string }).OS = "ios";
    try {
      const timeline = await renderTimeline({ agentId: "agent-jump-drag" });
      const before = timeline.scroller.scrollTop;

      await act(async () => {
        timeline.handle().scrollToMessage("msg-5");
        triggerScrollDragEvent(timeline.scroller, "onScrollBeginDrag");
        timeline.scroller.scrollTop = before;
      });
      await passFrames(30);

      expect(timeline.scroller.scrollTop).toBe(before);
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it("keeps a jump made while the last gesture is still coasting to the end", async () => {
    const originalOS = Platform.OS;
    // LegendList reports drags only off web.
    (Platform as { OS: string }).OS = "ios";
    try {
      const timeline = await renderTimeline({ agentId: "agent-jump-momentum" });
      // The finger lifts at the end and the list is still bouncing.
      await act(async () => {
        triggerScrollDragEvent(timeline.scroller, "onScrollBeginDrag");
        triggerScrollDragEvent(timeline.scroller, "onScrollEndDrag");
        triggerScrollDragEvent(timeline.scroller, "onMomentumScrollBegin");
      });

      await act(async () => timeline.handle().scrollToMessage("msg-5"));
      await act(async () => triggerScrollDragEvent(timeline.scroller, "onMomentumScrollEnd"));
      await passFrames(30);

      expect(rowTop("msg-5")).toBe(8);
      expect(timeline.isNearBottom()).toBe(false);
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it("gives up a jump when momentum starts carrying the scroll", async () => {
    const originalOS = Platform.OS;
    (Platform as { OS: string }).OS = "ios";
    try {
      const timeline = await renderTimeline({ agentId: "agent-jump-coast" });
      const before = timeline.scroller.scrollTop;

      await act(async () => {
        timeline.handle().scrollToMessage("msg-5");
        triggerScrollDragEvent(timeline.scroller, "onMomentumScrollBegin");
        timeline.scroller.scrollTop = before;
      });
      await passFrames(30);

      expect(timeline.scroller.scrollTop).toBe(before);
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it("keeps the message selected by find mounted while it is off screen", async () => {
    const timeline = await renderTimeline({ agentId: "agent-keep-mounted" });
    expect(findRow("msg-2")).toBeNull();

    await timeline.selectInFind("msg-2");
    await expect.poll(() => findRow("msg-2")).not.toBeNull();

    // Opening the sidebar makes the list drop the rows it holds off screen.
    await openMobileSidebar();
    await waitForCommitsToStop();
    expect(findRow("msg-2")).not.toBeNull();

    await closeMobileSidebar();
    await waitForCommitsToStop();
    await timeline.selectInFind(null);
    await openMobileSidebar();
    await expect.poll(() => findRow("msg-2")).toBeNull();
  });

  it("leaves a reader inside a collapsing row at its start, and one past it alone", async () => {
    const timeline = await renderTimeline({ agentId: "agent-collapse" });
    await act(async () => timeline.handle().scrollToMessage("msg-5"));
    await expect.poll(() => rowTop("msg-5")).toBe(8);
    await passFrames(30);
    const collapse = async (scrollBy: number) => {
      await act(async () => {
        timeline.scroller.scrollTop += scrollBy;
      });
      await passFrames(5);
      let applied = false;
      const apply = () => {
        applied = true;
      };
      await act(async () => timeline.handle().collapseRow("msg-5", apply));
      await passFrames(30);
      expect(applied).toBe(true);
    };

    // 30 px into the row.
    await collapse(38);
    expect(rowTop("msg-5")).toBe(8);

    // The whole row is above the viewport.
    await collapse(ESTIMATED_ROW_HEIGHT + 20);
    expect(rowTop("msg-5")).toBe(8 - ESTIMATED_ROW_HEIGHT - 20);
  });

  it("reports the first row whose bottom is more than 8 px below the top", async () => {
    const timeline = await renderTimeline({ agentId: "agent-reading" });
    // The 32 px history header sits above the first row.
    const rowBottom = (index: number) => 32 + (index + 1) * ESTIMATED_ROW_HEIGHT;
    const atEnd = rowBottom(ROW_COUNT - 1) - VIEWPORT_HEIGHT;
    const readAtEnd = makeRows(ROW_COUNT).findIndex((_, index) => rowBottom(index) > atEnd + 8);
    await expect.poll(timeline.readingRowId).toBe(`msg-${readAtEnd}`);

    await act(async () => {
      timeline.scroller.scrollTop = rowBottom(5) - 9;
    });
    await expect.poll(timeline.readingRowId).toBe("msg-5");

    await act(async () => {
      timeline.scroller.scrollTop = rowBottom(5) - 8;
    });
    await expect.poll(timeline.readingRowId).toBe("msg-6");
  });

  it("moves the reading row when a bar opens or closes over a list at rest", async () => {
    const timeline = await renderTimeline({ agentId: "agent-reading-cover" });
    const uncovered = timeline.readingRowId();

    await timeline.coverTop(2 * ESTIMATED_ROW_HEIGHT);
    const index = Number(uncovered?.replace("msg-", ""));
    await expect.poll(timeline.readingRowId).toBe(`msg-${index + 2}`);

    await timeline.coverTop(0);
    await expect.poll(timeline.readingRowId).toBe(uncovered);
  });

  async function placeListWithHeldFrame() {
    const afterPaint = createManualAfterPaintScheduler();
    const strategy = createNativeStreamStrategy({ afterPaint });
    const visibilityEvents: boolean[] = [];
    const render = (agentId: string) =>
      renderMountedHistory({
        strategy,
        agentId,
        rows: makeRows(ROW_COUNT),
        onInitialHistoryVisibilityChange: (visible) => visibilityEvents.push(visible),
      });
    await render("agent-1");
    await expect.poll(() => visibilityEvents.at(-1)).toBe(true);
    return { afterPaint, visibilityEvents, render };
  }

  it("reports the placed list at once and widens it only after that frame paints", async () => {
    const { afterPaint } = await placeListWithHeldFrame();
    const rowsAtPlacement = countRenderedRows();
    expect(afterPaint.scheduledCount()).toBe(1);
    await waitForCommitsToStop();
    expect(countRenderedRows()).toBe(rowsAtPlacement);

    act(() => afterPaint.run());

    await expect.poll(countRenderedRows).toBeGreaterThan(rowsAtPlacement + 1);
  });

  it("keeps the pending commit when the tab retargets to another agent", async () => {
    const { afterPaint, visibilityEvents, render } = await placeListWithHeldFrame();
    const rowsAtPlacement = countRenderedRows();

    visibilityEvents.length = 0;
    await render("agent-2");
    expect(visibilityEvents).toEqual([true]);
    expect(afterPaint.scheduledCount()).toBe(1);
    act(() => afterPaint.run());

    await expect.poll(countRenderedRows).toBeGreaterThan(rowsAtPlacement + 1);
  });

  it("drops the pending commit when the list unmounts before the paint", async () => {
    const { afterPaint } = await placeListWithHeldFrame();

    act(() => root.render(null));

    expect(afterPaint.scheduledCount()).toBe(0);
  });

  function renderShortHistoryViewport(options: {
    strategy: ReturnType<typeof createNativeStreamStrategy>;
    viewportRef: React.RefObject<StreamViewportHandle | null>;
    agentId: string;
    rows: StreamItem[];
    isInitialHistoryLoading?: boolean;
    revealInitialHistory: boolean;
    suppressInitialHide: boolean;
    probe?: ReactNode;
    liveAuxiliary?: ReactNode;
    bottomOverlayInset?: number;
  }) {
    return (
      <Shell>
        <View style={FILL}>
          {options.strategy.render({
            agentId: options.agentId,
            ...mountedHistory(options.rows),
            renderers: {
              renderHistoryVirtualizedRow: () => null,
              renderHistoryMountedRow: renderShortRow,
              renderLiveHeadRow: renderShortRow,
              renderLiveAuxiliary: () => options.liveAuxiliary ?? null,
            },
            bottomOverlayInset: options.bottomOverlayInset,
            listEmptyComponent: null,
            viewportRef: options.viewportRef,
            routeBottomAnchorRequest: null,
            isAuthoritativeHistoryReady: !options.isInitialHistoryLoading,
            isInitialHistoryLoading: options.isInitialHistoryLoading,
            revealInitialHistory: options.revealInitialHistory,
            suppressInitialHide: options.suppressInitialHide,
            onNearBottomChange: () => {},
            onNearHistoryStart: loadNoHistory,
            isLoadingOlderHistory: false,
            hasOlderHistory: false,
            olderHistoryProgressKey: null,
            scrollEnabled: true,
            listStyle: FILL,
            baseListContentContainerStyle: undefined,
            forwardListContentContainerStyle: undefined,
            contentMaxWidth: undefined,
          })}
        </View>
        {options.probe}
      </Shell>
    );
  }

  it.each([
    { suppressInitialHide: false, opacityAtFirstRow: 0 },
    { suppressInitialHide: true, opacityAtFirstRow: 1 },
  ])(
    "draws history at opacity $opacityAtFirstRow before the list is ready when suppressInitialHide is $suppressInitialHide",
    async ({ suppressInitialHide, opacityAtFirstRow }) => {
      const strategy = createNativeStreamStrategy();
      const viewportRef = createRef<StreamViewportHandle | null>();
      const firstRowOpacities: number[] = [];
      // Read in the mutation that adds the first row, which is before the list can report ready.
      const observer = new MutationObserver(() => {
        const row = host.querySelector('[data-testid^="native-row-"]');
        if (!row || firstRowOpacities.length > 0) return;
        firstRowOpacities.push(effectiveOpacity(row));
      });
      observer.observe(host, { childList: true, subtree: true });

      await act(async () => {
        root.render(
          renderShortHistoryViewport({
            strategy,
            viewportRef,
            agentId: "agent-1",
            rows: makeRows(ROW_COUNT),
            revealInitialHistory: true,
            suppressInitialHide,
          }),
        );
      });

      await expect.poll(() => firstRowOpacities).toEqual([opacityAtFirstRow]);
      observer.disconnect();
    },
  );

  it.each([
    { turn: "idle", footerHeight: 0, liveAuxiliary: null },
    {
      turn: "running",
      footerHeight: LIVE_FOOTER_STYLE.height,
      liveAuxiliary: <View testID="live-footer" style={LIVE_FOOTER_STYLE} />,
    },
  ])(
    "keeps the overlay clearance under the last content of an $turn chat",
    async ({ footerHeight, liveAuxiliary }) => {
      const OVERLAY_INSET = 32;
      const strategy = createNativeStreamStrategy();
      const viewportRef = createRef<StreamViewportHandle | null>();

      await act(async () => {
        root.render(
          renderShortHistoryViewport({
            strategy,
            viewportRef,
            agentId: "agent-1",
            rows: makeRows(ROW_COUNT),
            revealInitialHistory: true,
            suppressInitialHide: true,
            bottomOverlayInset: OVERLAY_INSET,
            liveAuxiliary,
          }),
        );
      });

      const gapBelow = (testID: string) => {
        const scroller = host.querySelector('[data-testid="agent-chat-scroll"]');
        const element = host.querySelector(`[data-testid="${testID}"]`);
        if (!scroller || !element) return null;
        return scroller.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom;
      };
      const lastRow = `native-row-msg-${ROW_COUNT - 1}`;
      await expect.poll(() => gapBelow(lastRow)).toBe(OVERLAY_INSET + footerHeight);
      if (footerHeight) await expect.poll(() => gapBelow("live-footer")).toBe(OVERLAY_INSET);
    },
  );

  it("draws cold-fetched history at opacity 1 in the same commit revealInitialHistory turns true", async () => {
    const strategy = createNativeStreamStrategy();
    const viewportRef = createRef<StreamViewportHandle | null>();
    const layoutOpacities: number[] = [];

    function LayoutOpacityProbe({ active }: { active: boolean }) {
      useLayoutEffect(() => {
        if (!active) return;
        const el = host.querySelector('[data-testid="agent-chat-scroll"]');
        if (el) layoutOpacities.push(effectiveOpacity(el));
      });
      return null;
    }

    await act(async () => {
      root.render(
        renderShortHistoryViewport({
          strategy,
          viewportRef,
          agentId: "agent-cold-reveal",
          rows: [],
          isInitialHistoryLoading: true,
          revealInitialHistory: false,
          suppressInitialHide: false,
          probe: <LayoutOpacityProbe active={false} />,
        }),
      );
    });

    const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    expect(scroller).not.toBeNull();
    expect(effectiveOpacity(scroller!)).toBe(0);

    await act(async () => {
      root.render(
        renderShortHistoryViewport({
          strategy,
          viewportRef,
          agentId: "agent-cold-reveal",
          rows: makeRows(ROW_COUNT),
          isInitialHistoryLoading: false,
          revealInitialHistory: true,
          suppressInitialHide: true,
          probe: <LayoutOpacityProbe active />,
        }),
      );
    });

    expect(layoutOpacities.length).toBeGreaterThan(0);
    expect(layoutOpacities[0]).toBe(1);
    await expect.poll(countRenderedRows).toBeGreaterThan(0);
    const firstRow = host.querySelector('[data-testid^="native-row-"]');
    expect(firstRow).not.toBeNull();
    expect(effectiveOpacity(firstRow!)).toBe(1);
  });

  it("commits nothing while a reader scrolls between the thresholds", async () => {
    const strategy = createNativeStreamStrategy();
    const rows = makeRows(SHORT_ROW_COUNT);
    const viewportRef = createRef<StreamViewportHandle | null>();
    const renderers: StreamRenderInput["renderers"] = {
      renderHistoryVirtualizedRow: () => null,
      renderHistoryMountedRow: renderShortRow,
      renderLiveHeadRow: renderShortRow,
      renderLiveAuxiliary: () => null,
    };
    const visibility: boolean[] = [];
    commits = 0;

    // The stream with the one subscriber `onNearBottomChange` has in the app: the button.
    function Timeline() {
      const nearBottom = useNearBottom("agent");
      const isNearBottom = useIsNearBottom(nearBottom);
      return (
        <View style={SHORT_VIEWPORT_STYLE}>
          {strategy.render({
            agentId: "agent",
            ...mountedHistory(rows),
            renderers,
            listEmptyComponent: null,
            viewportRef,
            routeBottomAnchorRequest: null,
            isAuthoritativeHistoryReady: true,
            onInitialHistoryVisibilityChange: (visible) => visibility.push(visible),
            onNearBottomChange: nearBottom.set,
            onNearHistoryStart: loadNoHistory,
            isLoadingOlderHistory: false,
            hasOlderHistory: true,
            olderHistoryProgressKey: "page-1",
            scrollEnabled: true,
            listStyle: FILL,
            baseListContentContainerStyle: undefined,
            forwardListContentContainerStyle: undefined,
            contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
          })}
          {isNearBottom ? null : <View testID="scroll-to-bottom" />}
        </View>
      );
    }

    await act(async () => {
      root.render(
        <Shell>
          <Profiler id="timeline" onRender={countCommit}>
            <Timeline />
          </Profiler>
        </Shell>,
      );
    });
    const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    if (!scroller) throw new Error("Expected agent chat scroll container");
    const end = () => scroller.scrollHeight - scroller.clientHeight;
    // react-native-web hands the viewport the first event of a scroll, then another after 100ms of
    // quiet. Running that timer by hand makes every offset its own scroll on any machine.
    const scrollTo = (top: number) =>
      act(async () => {
        const dispatched = new Promise((resolve) =>
          scroller.addEventListener("scroll", resolve, { once: true }),
        );
        scroller.scrollTop = top;
        await dispatched;
        vi.advanceTimersByTime(100);
      });
    const button = () => host.querySelector('[data-testid="scroll-to-bottom"]');
    await expect.poll(countRenderedRows).toBe(SHORT_ROW_COUNT);
    await expect.poll(() => visibility.at(-1)).toBe(true);
    await expect.poll(() => end() - scroller.scrollTop).toBeLessThanOrEqual(1);
    await waitForCommitsToStop();
    expect(button()).toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    // Leaving the end flips following and shows the button.
    const commitsAtEnd = commits;
    await scrollTo(end() - 200);
    expect(button()).not.toBeNull();
    expect(commits).toBeGreaterThan(commitsAtEnd);
    await waitForCommitsToStop();

    const settledCommits = commits;
    for (const offset of [220, 260, 320, 400, 480, 420, 360, 300]) {
      await scrollTo(end() - offset);
    }
    expect(commits - settledCommits).toBe(0);

    // Returning to the end hides the button, so the viewport was reporting throughout.
    await scrollTo(end());
    expect(button()).toBeNull();
  });

  function observePinIdTransitions() {
    const transitions: Array<{ from: string | null; to: string | null }> = [];
    let sawInitialPin = false;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "childList") {
          for (const node of record.addedNodes) {
            if (
              node instanceof Element &&
              (node.id === "paseo-initial-end-pin" || node.querySelector("#paseo-initial-end-pin"))
            ) {
              sawInitialPin = true;
            }
          }
          continue;
        }
        if (record.type !== "attributes" || record.attributeName !== "id") continue;
        const target = record.target as Element;
        if (record.oldValue === "paseo-initial-end-pin" || target.id === "paseo-initial-end-pin") {
          sawInitialPin = true;
        }
        if (record.oldValue === "paseo-initial-end-pin" || target.id === "paseo-end-pin") {
          transitions.push({ from: record.oldValue, to: target.getAttribute("id") });
        }
      }
    });
    observer.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["id"],
      attributeOldValue: true,
    });
    return {
      transitions,
      sawInitialPin: () => sawInitialPin,
      disconnect: () => observer.disconnect(),
    };
  }

  it("renders paseo-initial-end-pin before placement on Android and swaps to paseo-end-pin once ready", async () => {
    const originalOS = Platform.OS;
    (Platform as { OS: string }).OS = "android";
    const strategy = createNativeStreamStrategy();
    const pinObserver = observePinIdTransitions();

    try {
      await renderMountedHistory({
        strategy,
        agentId: "agent-pin-android",
        rows: makeRows(ROW_COUNT),
      });

      await expect.poll(() => host.querySelector("#paseo-end-pin")).not.toBeNull();
      expect(pinObserver.transitions).toEqual([
        { from: "paseo-initial-end-pin", to: "paseo-end-pin" },
      ]);
      expect(host.querySelector("#paseo-initial-end-pin")).toBeNull();
    } finally {
      pinObserver.disconnect();
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it("skips paseo-initial-end-pin before placement on iOS and attaches paseo-end-pin once ready", async () => {
    const originalOS = Platform.OS;
    (Platform as { OS: string }).OS = "ios";
    const strategy = createNativeStreamStrategy();
    const pinObserver = observePinIdTransitions();

    try {
      await renderMountedHistory({
        strategy,
        agentId: "agent-pin-ios",
        rows: makeRows(ROW_COUNT),
      });

      await expect.poll(() => host.querySelector("#paseo-end-pin")).not.toBeNull();
      expect(pinObserver.sawInitialPin()).toBe(false);
    } finally {
      pinObserver.disconnect();
      (Platform as { OS: string }).OS = originalOS;
    }
  });
});

describe("shouldEnableMvcp", () => {
  it("enables MVCP only when detached with no pending jump target and no active jump settle", () => {
    expect(
      shouldEnableMvcp({
        isEndPinned: false,
        hasPendingJumpTarget: false,
        isJumpSettling: false,
      }),
    ).toBe(true);
    expect(
      shouldEnableMvcp({
        isEndPinned: true,
        hasPendingJumpTarget: false,
        isJumpSettling: false,
      }),
    ).toBe(false);
    expect(
      shouldEnableMvcp({
        isEndPinned: false,
        hasPendingJumpTarget: true,
        isJumpSettling: false,
      }),
    ).toBe(false);
    expect(
      shouldEnableMvcp({
        isEndPinned: false,
        hasPendingJumpTarget: false,
        isJumpSettling: true,
      }),
    ).toBe(false);
  });
});

describe("EndPinnedScrollView", () => {
  it("transitions nativeID from paseo-initial-end-pin to paseo-end-pin and omits it when unpinned", async () => {
    const renderView = (endPinMode: EndPinMode) =>
      act(() => {
        root.render(
          <EndPinnedScrollView endPinMode={endPinMode}>
            <View testID="child" />
          </EndPinnedScrollView>,
        );
      });

    renderView("initial");
    const initialAnchor = host.querySelector("#paseo-initial-end-pin");
    expect(initialAnchor).not.toBeNull();
    expect(host.querySelector("#paseo-end-pin")).toBeNull();

    renderView("following");
    const endAnchor = host.querySelector("#paseo-end-pin");
    expect(endAnchor).not.toBeNull();
    expect(host.querySelector("#paseo-initial-end-pin")).toBeNull();
    // Same slot-0 node is updated in place rather than torn down.
    expect(endAnchor).toBe(initialAnchor);

    renderView("off");
    expect(host.querySelector("#paseo-initial-end-pin")).toBeNull();
    expect(host.querySelector("#paseo-end-pin")).toBeNull();
  });
});

function readLegendListMvcp(scroller: HTMLElement): unknown {
  const fiberKey = Object.keys(scroller).find((key) => key.startsWith("__reactFiber$"));
  if (!fiberKey) throw new Error("Expected React fiber on scroller element");
  let fiber = (
    scroller as unknown as Record<
      string,
      { return?: unknown; memoizedProps?: Record<string, unknown> }
    >
  )[fiberKey];
  while (fiber) {
    if (
      fiber.memoizedProps &&
      "maintainVisibleContentPosition" in fiber.memoizedProps &&
      "data" in fiber.memoizedProps
    ) {
      return fiber.memoizedProps.maintainVisibleContentPosition;
    }
    fiber = fiber.return as typeof fiber;
  }
  throw new Error("Expected LegendList maintainVisibleContentPosition prop in fiber tree");
}

describe("NativeStreamViewport MVCP jump gating", () => {
  it("disables MVCP when outline or find has a pending jump target and keeps it enabled while detached", async () => {
    const strategy = createNativeStreamStrategy();
    const viewportRef = createRef<StreamViewportHandle | null>();
    const rows = makeRows(ROW_COUNT);
    const renderWith = (options: {
      hasPendingJumpTarget?: boolean;
      findPendingJumpTarget?: boolean;
    }) =>
      act(async () => {
        root.render(
          <Shell>
            <View style={FILL}>
              <StreamTopOverlayProvider value={0}>
                <StreamTopCoverProvider value={0}>
                  <ChatFindSelectionProvider value={null}>
                    <ChatFindPendingJumpProvider value={options.findPendingJumpTarget ?? false}>
                      {renderNativeViewport({
                        strategy,
                        viewportRef,
                        agentId: "agent-mvcp-gate",
                        rows,
                        rowStyle: ESTIMATED_ROW_STYLE,
                        hasPendingJumpTarget: options.hasPendingJumpTarget,
                      })}
                    </ChatFindPendingJumpProvider>
                  </ChatFindSelectionProvider>
                </StreamTopCoverProvider>
              </StreamTopOverlayProvider>
            </View>
          </Shell>,
        );
      });

    await renderWith({});
    await waitForCommitsToStop();
    const scroller = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    if (!scroller) throw new Error("Expected agent chat scroll container");

    // End-pinned initially -> MVCP is off.
    expect(readLegendListMvcp(scroller)).toBe(false);

    // Jump to an older row and let it settle -> detached, MVCP turns back on (manual scroll-up).
    await act(async () => viewportRef.current?.scrollToMessage("msg-5"));
    await waitForCommitsToStop();
    expect(readLegendListMvcp(scroller)).toEqual(
      expect.objectContaining({ data: true, size: true }),
    );

    // Outline jump target arrives in timeline -> MVCP disabled synchronously.
    await renderWith({ hasPendingJumpTarget: true });
    expect(readLegendListMvcp(scroller)).toBe(false);

    // Target absent during network wait -> MVCP remains enabled.
    await renderWith({ hasPendingJumpTarget: false });
    expect(readLegendListMvcp(scroller)).toEqual(
      expect.objectContaining({ data: true, size: true }),
    );

    // Chat find jump target arrives in timeline -> MVCP disabled synchronously.
    await renderWith({ findPendingJumpTarget: true });
    expect(readLegendListMvcp(scroller)).toBe(false);

    // Cleared -> MVCP enabled again.
    await renderWith({ findPendingJumpTarget: false });
    expect(readLegendListMvcp(scroller)).toEqual(
      expect.objectContaining({ data: true, size: true }),
    );
  });
});
