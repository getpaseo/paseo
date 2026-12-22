import React, { act, createRef, Profiler, useLayoutEffect, useMemo, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Platform, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import {
  ShellLayoutProvider,
  solveShellLayout,
  useCenterRegionLayout,
  type ShellIntent,
} from "@/shell-layout";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import type { StreamItem } from "@/types/stream";
import { EndPinnedScrollView, type EndPinMode } from "./native-end-pin";
import { useIsNearBottom, useNearBottom } from "./near-bottom";
import type { StreamRenderInput, StreamViewportHandle } from "./strategy";
import { computeEstimatedNativeListSize, createNativeStreamStrategy } from "./strategy-native";
import { useStreamHistoryWindow } from "./use-stream-history-window";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ROW_HEIGHT = 200;
const ROW_COUNT = 25;
const VIEWPORT_WIDTH = 390;
const VIEWPORT_HEIGHT = 400;
const FILL = { flex: 1 };
const ROW_STYLE = { height: ROW_HEIGHT };
const LIVE_FOOTER_STYLE = { height: 24 };

const INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: false,
  leadingPreferredWidth: 280,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
};

function makeRows(count: number): StreamItem[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "user_message" as const,
    id: `msg-${index}`,
    text: `Message ${index}`,
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  }));
}

/** A timeline whose rows are all mounted history, with the boundary flags that say so. */
function mountedHistory(rows: StreamItem[]): Pick<StreamRenderInput, "segments" | "boundary"> {
  return {
    segments: { historyVirtualized: [], historyMounted: rows, liveHead: [] },
    boundary: { hasVirtualizedHistory: false, hasMountedHistory: true, hasLiveHead: false },
  };
}

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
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
});

function countRenderedRows(): number {
  return host.querySelectorAll('[data-testid^="native-row-"]').length;
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={INTENT} reconcileOverlayStore={false}>
        <KeyboardShiftProvider>
          <MobilePanelsProvider>
            <RetainedPanelActivity active>{children}</RetainedPanelActivity>
          </MobilePanelsProvider>
        </KeyboardShiftProvider>
      </ShellLayoutProvider>
    </ViewportProvider>
  );
}

// Forty short rows fit inside the draw distance, so scrolling them mounts and unmounts nothing.
const SHORT_ROW_COUNT = 40;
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
    onInitialHistoryVisibilityChange?: (visible: boolean) => void;
    onNearBottomChange?: (nearBottom: boolean) => void;
  }) {
    const viewportRef = createRef<StreamViewportHandle | null>();
    return act(async () => {
      root.render(
        <Shell>
          <Profiler id="timeline" onRender={countCommit}>
            <View style={FILL}>
              {options.strategy.render({
                agentId: options.agentId,
                ...mountedHistory(options.rows),
                renderers: {
                  renderHistoryVirtualizedRow: () => null,
                  renderHistoryMountedRow: (item) => (
                    <View testID={`native-row-${item.id}`} style={ROW_STYLE} />
                  ),
                  renderLiveHeadRow: (item) => (
                    <View testID={`native-row-${item.id}`} style={ROW_STYLE} />
                  ),
                  renderLiveAuxiliary: () => null,
                },
                listEmptyComponent: null,
                viewportRef,
                routeBottomAnchorRequest: null,
                isAuthoritativeHistoryReady: true,
                isInitialHistoryLoading: false,
                revealInitialHistory: true,
                onInitialHistoryVisibilityChange: options.onInitialHistoryVisibilityChange,
                onNearBottomChange: options.onNearBottomChange ?? (() => {}),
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

    // Wait for initial visibility transition, then confirm drawDistance expands past it.
    await expect.poll(() => rowsAtFirstVisibility).not.toBeNull();
    expect(rowsAtFirstVisibility).toBeGreaterThan(0);
    expect(rowsAtFirstVisibility).toBeLessThan(10);
    // Near-bottom events must stay quiet before onReady fires.
    expect(nearBottomCountAtFirstVisibility).toBe(0);

    await expect.poll(countRenderedRows).toBeGreaterThan((rowsAtFirstVisibility ?? 0) + 4);
    // Check the full event sequence after expansion finishes so late duplicates fail.
    expect(visibilityEvents).toEqual([false, true]);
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

    await expect.poll(countRenderedRows).toBeGreaterThan(rowsAtPlacement + 4);
  });

  it("keeps the pending commit when the tab retargets to another agent", async () => {
    const { afterPaint, visibilityEvents, render } = await placeListWithHeldFrame();
    const rowsAtPlacement = countRenderedRows();

    visibilityEvents.length = 0;
    await render("agent-2");
    expect(visibilityEvents).toEqual([true]);
    expect(afterPaint.scheduledCount()).toBe(1);
    act(() => afterPaint.run());

    await expect.poll(countRenderedRows).toBeGreaterThan(rowsAtPlacement + 4);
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
    await scrollTo(end() - 400);
    expect(button()).not.toBeNull();
    expect(commits).toBeGreaterThan(commitsAtEnd);
    await waitForCommitsToStop();

    const settledCommits = commits;
    for (const offset of [420, 460, 520, 600, 700, 640, 560, 500]) {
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

describe("NativeStreamViewport opening on a sliced tail", () => {
  // A row as tall as its estimate, so the content does not shrink under the list as it measures.
  const ESTIMATED_ROW_STYLE = { height: 101 };
  const TALL_ROW_STYLE = { height: 160 };
  // The mounted window of thirty rows starts at row 10. The slice is the last few of them.
  const MOUNTED_WINDOW = Array.from({ length: 20 }, (_, index) => `msg-${index + 10}`);

  function mountedRowIds(): string[] {
    return Array.from(host.querySelectorAll('[data-testid^="native-row-"]'))
      .map((row) => row.getAttribute("data-testid")!.replace("native-row-", ""))
      .toSorted((left, right) => Number(left.slice(4)) - Number(right.slice(4)));
  }

  const originalOS = Platform.OS;
  // LegendList forwards drag events only on a device platform.
  beforeEach(() => {
    (Platform as { OS: string }).OS = "android";
  });
  afterEach(() => {
    (Platform as { OS: string }).OS = originalOS;
  });

  async function openSlicedTimeline(rowStyle: { height: number } = ESTIMATED_ROW_STYLE) {
    const afterPaint = createManualAfterPaintScheduler();
    const strategy = createNativeStreamStrategy({ afterPaint });
    const viewportRef = createRef<StreamViewportHandle | null>();
    const visibility: boolean[] = [];
    let hostFetches = 0;
    let windowIds: string[] = [];
    async function loadRemoteOlder() {
      hostFetches += 1;
      return true;
    }
    const renderRow = (item: StreamItem) => (
      <View testID={`native-row-${item.id}`} style={rowStyle} />
    );
    const renderers: StreamRenderInput["renderers"] = {
      renderHistoryVirtualizedRow: () => null,
      renderHistoryMountedRow: renderRow,
      renderLiveHeadRow: renderRow,
      renderLiveAuxiliary: () => null,
    };

    function Timeline({ items }: { items: StreamItem[] }) {
      const centerLayout = useCenterRegionLayout();
      const historyWindow = useStreamHistoryWindow({
        items,
        loadRemoteOlder,
        initialTailSlice: strategy.getInitialTailSlice({
          centerLayout,
          contentMaxWidth: undefined,
        }),
      });
      const rows = useMemo(() => items.slice(historyWindow.start), [items, historyWindow.start]);
      windowIds = rows.map((row) => row.id);
      return strategy.render({
        agentId: "agent-sliced",
        ...mountedHistory(rows),
        renderers,
        listEmptyComponent: null,
        viewportRef,
        routeBottomAnchorRequest: null,
        isAuthoritativeHistoryReady: true,
        onInitialHistoryVisibilityChange: (visible) => visibility.push(visible),
        onNearBottomChange: () => {},
        onNearHistoryStart: historyWindow.loadOlder,
        isLoadingOlderHistory: false,
        hasOlderHistory: historyWindow.hasLocalHistory,
        olderHistoryProgressKey: `local:${historyWindow.start}`,
        expandInitialTail: historyWindow.expandInitialTail,
        scrollEnabled: true,
        listStyle: FILL,
        baseListContentContainerStyle: undefined,
        forwardListContentContainerStyle: undefined,
        contentMaxWidth: undefined,
      });
    }

    const render = (items: StreamItem[]) =>
      act(async () => {
        root.render(
          <Shell>
            <Profiler id="timeline" onRender={countCommit}>
              <View style={FILL}>
                <Timeline items={items} />
              </View>
            </Profiler>
          </Shell>,
        );
      });

    await render(makeRows(30));
    await expect.poll(() => visibility.at(-1)).toBe(true);
    await waitForCommitsToStop();
    return { afterPaint, render, hostFetches: () => hostFetches, windowIds: () => windowIds };
  }

  function scroller(): HTMLElement & { getScrollResponder: () => ScrollResponder } {
    const node = host.querySelector('[data-testid="agent-chat-scroll"]');
    if (!node) throw new Error("Expected agent chat scroll container");
    return node as HTMLElement & { getScrollResponder: () => ScrollResponder };
  }

  interface ScrollResponder {
    scrollResponderHandleScrollBeginDrag: (event: unknown) => void;
    scrollResponderHandleScrollEndDrag: (event: unknown) => void;
  }

  // react-native-web raises no drag events of its own, so the gesture goes in through the
  // ScrollView's responder.
  function scrollEvent() {
    const node = scroller();
    return {
      nativeEvent: {
        contentOffset: { x: 0, y: node.scrollTop },
        contentSize: { width: node.scrollWidth, height: node.scrollHeight },
        layoutMeasurement: { width: node.clientWidth, height: node.clientHeight },
      },
    };
  }

  const beginDrag = () =>
    act(async () => {
      scroller().getScrollResponder().scrollResponderHandleScrollBeginDrag(scrollEvent());
    });

  const endDrag = () =>
    act(async () => {
      scroller().getScrollResponder().scrollResponderHandleScrollEndDrag(scrollEvent());
    });

  it.each(["android", "ios"])(
    "expands only after the frame that mounts the end pin on %s",
    async (os) => {
      (Platform as { OS: string }).OS = os;
      let frame = 0;
      let counting = true;
      const countFrame = () => {
        frame += 1;
        if (counting) requestAnimationFrame(countFrame);
      };
      requestAnimationFrame(countFrame);
      const frames: { pin?: number; olderRows?: number } = {};
      const observer = new MutationObserver(() => {
        if (host.querySelector("#paseo-end-pin")) frames.pin ??= frame;
        if (host.querySelector('[data-testid="native-row-msg-20"]')) frames.olderRows ??= frame;
      });

      try {
        const { afterPaint, windowIds } = await openSlicedTimeline();
        const slice = mountedRowIds();
        expect(slice.length).toBeGreaterThan(1);
        expect(slice.length).toBeLessThan(10);
        expect(slice).toEqual(MOUNTED_WINDOW.slice(-slice.length));
        // Placed and revealed, with no end pin yet: nothing may be prepended.
        expect(host.querySelector("#paseo-end-pin")).toBeNull();

        observer.observe(host, { childList: true, subtree: true, attributes: true });
        act(() => afterPaint.run());

        await expect.poll(() => frames.olderRows).toBeDefined();
        expect(windowIds()).toEqual(MOUNTED_WINDOW);
        expect(frames.olderRows! - frames.pin!).toBeGreaterThanOrEqual(1);
      } finally {
        counting = false;
        observer.disconnect();
      }
    },
  );

  it("holds the slice while the reader drags and expands once the drag ends", async () => {
    // Rows tall enough that the reader, resting at the end, is nowhere near the top of the slice.
    const { afterPaint, windowIds } = await openSlicedTimeline(TALL_ROW_STYLE);
    const slice = windowIds();

    await beginDrag();
    act(() => afterPaint.run());
    await waitForCommitsToStop();
    expect(windowIds()).toEqual(slice);

    await endDrag();
    await expect.poll(windowIds).toEqual(MOUNTED_WINDOW);
  });

  it("reveals rows from memory when the drag reaches the top of the slice", async () => {
    const { hostFetches, windowIds } = await openSlicedTimeline();

    await beginDrag();
    await act(async () => {
      scroller().scrollTop = 0;
      await nextFrame();
    });

    await expect.poll(windowIds).toContain("msg-10");
    expect(hostFetches()).toBe(0);
  });

  it("keeps the rows of a turn that arrives before the expansion", async () => {
    const { afterPaint, render, windowIds } = await openSlicedTimeline();

    await render(makeRows(32));
    act(() => afterPaint.run());

    await expect.poll(windowIds).toEqual([...MOUNTED_WINDOW, "msg-30", "msg-31"]);
  });

  it("leaves a slice shorter than the viewport to the expansion, not to history paging", async () => {
    const { afterPaint, hostFetches, windowIds } = await openSlicedTimeline(SHORT_ROW_STYLE);
    expect(windowIds().length).toBeLessThan(10);

    act(() => afterPaint.run());

    await expect.poll(windowIds).toEqual(MOUNTED_WINDOW);
    await waitForCommitsToStop();
    expect(windowIds()).toEqual(MOUNTED_WINDOW);
    expect(hostFetches()).toBe(0);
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
