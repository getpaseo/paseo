import React, {
  act,
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type RefObject,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { Platform, UIManager, View, type ScrollViewProps } from "react-native";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { LegendListRef } from "@legendapp/list/react-native";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import type { StreamItem } from "@/types/stream";
import type { EndPinMode } from "./native-end-pin";
import { NativeViewportShell, renderNativeViewport } from "./native-viewport.browser-support";
import type { StreamViewportHandle } from "./strategy";

// This suite exercises the Fabric (New Architecture) path of LegendList and EndPinnedScrollView.
// `IsNewArchitecture` is evaluated at module import time from `globalThis.nativeFabricUIManager`,
// so we install the Fabric globals before dynamically importing the modules under test.

interface Row {
  id: string;
  height: number;
  estimate: number;
}

const VIEWPORT_WIDTH = 360;
const VIEWPORT_HEIGHT = 400;
const ESTIMATED_LIST_SIZE = { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT };
const LIST_STYLE = { flex: 1 };
const CONTENT_CONTAINER_STYLE = { flexGrow: 1 };
const SYNC_ROW_STYLE = { height: 220 };

let LegendList: typeof import("@legendapp/list/react-native").LegendList;
let EndPinnedScrollView: typeof import("./native-end-pin").EndPinnedScrollView;
let createNativeStreamStrategy: typeof import("./strategy-native").createNativeStreamStrategy;
let scheduleListPlacedCommit: typeof import("./strategy-native").scheduleListPlacedCommit;

const originalFabricManager = (globalThis as { nativeFabricUIManager?: unknown })
  .nativeFabricUIManager;
const originalRuntimeScheduler = (globalThis as { nativeRuntimeScheduler?: unknown })
  .nativeRuntimeScheduler;
const originalMeasure = UIManager.measure;
const originalOS = Platform.OS;
const originalResizeObserver = globalThis.ResizeObserver;

const observerGate = {
  suppressed: false,
  deliveredCount: 0,
  observedTargets: new Set<Element>(),
  pending: [] as Array<() => void>,
  suppress() {
    this.suppressed = true;
    this.deliveredCount = 0;
    this.observedTargets.clear();
    this.pending.length = 0;
  },
  release() {
    this.suppressed = false;
    for (const flush of this.pending.splice(0)) {
      flush();
    }
  },
};

class GatedResizeObserver implements ResizeObserver {
  private readonly inner: ResizeObserver;

  constructor(callback: ResizeObserverCallback) {
    this.inner = new originalResizeObserver((entries, observer) => {
      if (observerGate.suppressed) {
        observerGate.pending.push(() => {
          observerGate.deliveredCount += 1;
          callback(entries, observer);
        });
        return;
      }
      observerGate.deliveredCount += 1;
      callback(entries, observer);
    });
  }

  observe(target: Element, options?: ResizeObserverOptions): void {
    observerGate.observedTargets.add(target);
    this.inner.observe(target, options);
  }

  unobserve(target: Element): void {
    observerGate.observedTargets.delete(target);
    this.inner.unobserve(target);
  }

  disconnect(): void {
    this.inner.disconnect();
  }
}

beforeAll(async () => {
  // Install the gated ResizeObserver before any react-native-web View renders so
  // `useElementLayout`'s module-scoped singleton observer consults `observerGate`.
  globalThis.ResizeObserver = GatedResizeObserver;
  // Match React Native Fabric's synchronous `measure()` and C++ `RuntimeScheduler`.
  (globalThis as { nativeFabricUIManager?: unknown }).nativeFabricUIManager = {};
  const schedulerMod = (await import("scheduler" as string)) as Record<string, unknown>;
  (globalThis as { nativeRuntimeScheduler?: unknown }).nativeRuntimeScheduler =
    schedulerMod.default ?? schedulerMod;
  UIManager.measure = ((node: unknown, callback: (...args: number[]) => void) => {
    const el = node as HTMLElement | null;
    if (!el || !el.isConnected) return;
    const rect = el.getBoundingClientRect();
    const parentRect = el.offsetParent?.getBoundingClientRect();
    const x = parentRect ? rect.left - parentRect.left : rect.left;
    const y = parentRect ? rect.top - parentRect.top : rect.top;
    callback(x, y, rect.width, rect.height, rect.left, rect.top);
  }) as typeof UIManager.measure;

  const listMod = await import("@legendapp/list/react-native");
  LegendList = listMod.LegendList;
  const pinMod = await import("./native-end-pin");
  EndPinnedScrollView = pinMod.EndPinnedScrollView;
  const strategyMod = await import("./strategy-native");
  createNativeStreamStrategy = strategyMod.createNativeStreamStrategy;
  scheduleListPlacedCommit = strategyMod.scheduleListPlacedCommit;
});

afterAll(() => {
  if (originalFabricManager === undefined) {
    delete (globalThis as { nativeFabricUIManager?: unknown }).nativeFabricUIManager;
  } else {
    (globalThis as { nativeFabricUIManager?: unknown }).nativeFabricUIManager =
      originalFabricManager;
  }
  if (originalRuntimeScheduler === undefined) {
    delete (globalThis as { nativeRuntimeScheduler?: unknown }).nativeRuntimeScheduler;
  } else {
    (globalThis as { nativeRuntimeScheduler?: unknown }).nativeRuntimeScheduler =
      originalRuntimeScheduler;
  }
  UIManager.measure = originalMeasure;
  (Platform as { OS: string }).OS = originalOS;
  globalThis.ResizeObserver = originalResizeObserver;
});

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  (Platform as { OS: string }).OS = "android";
  await page.viewport(VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
  host = document.createElement("div");
  host.style.cssText = `display:flex;flex-direction:column;width:${VIEWPORT_WIDTH}px;height:${VIEWPORT_HEIGHT}px`;
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  observerGate.release();
  vi.restoreAllMocks();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  act(() => root.unmount());
  host.remove();
});

function makeRows(count: number, actualHeight: number, estimatedHeight: number): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `row-${index}`,
    height: actualHeight,
    estimate: estimatedHeight,
  }));
}

function keyExtractor(item: Row): string {
  return item.id;
}

function getEstimatedItemSize(item: Row): number {
  return item.estimate;
}

function renderRow({ item }: { item: Row }): ReactElement {
  return createElement(View, {
    testID: `chat-${item.id}`,
    style: { height: item.height },
  });
}

function measureVisibleRowRects() {
  const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-testid^="chat-row-"]'));
  return rows
    .map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        id: el.dataset.testid ?? "",
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
      };
    })
    .sort((a, b) => a.top - b.top);
}

function measureContentHeight(): number {
  const scroller = host.querySelector<HTMLElement>('[data-testid="fabric-list"]');
  const inner = scroller?.firstElementChild as HTMLElement | null;
  return inner ? inner.getBoundingClientRect().height : 0;
}

function LifecycleProbe({ onCommit, onEffects }: { onCommit: () => void; onEffects: () => void }) {
  const committedRef = useRef(false);
  useLayoutEffect(() => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCommit();
  }, [onCommit]);
  useEffect(() => {
    onEffects();
  }, [onEffects]);
  return null;
}

interface MountListOptions {
  rows: Row[];
  estimatedItemSize: number;
  endPinMode?: EndPinMode;
  listRef?: RefObject<LegendListRef | null>;
  footer?: ReactElement;
  onCommit?: () => void;
  onReady?: () => void;
  trackLifecycle?: boolean;
}

function buildChatListTree({
  rows,
  estimatedItemSize,
  endPinMode = "initial",
  listRef,
  footer,
  onCommit,
  onReady,
  order,
  trackLifecycle = true,
}: MountListOptions & { order: string[] }): ReactElement {
  return createElement(
    View,
    { style: LIST_STYLE },
    createElement(LegendList<Row>, {
      ref: listRef,
      data: rows,
      renderItem: renderRow,
      keyExtractor,
      testID: "fabric-list",
      alignItemsAtEnd: true,
      initialScrollAtEnd: true,
      nativeInitialEndPin: endPinMode === "initial",
      projectWindowToEnd: endPinMode === "following",
      suppressInitialHide: true,
      recycleItems: false,
      estimatedListSize: ESTIMATED_LIST_SIZE,
      estimatedItemSize,
      drawDistance: 100,
      getEstimatedItemSize,
      contentContainerStyle: CONTENT_CONTAINER_STYLE,
      style: LIST_STYLE,
      ListFooterComponent: footer,
      renderScrollComponent: (scrollProps: ScrollViewProps) =>
        createElement(EndPinnedScrollView, { ...scrollProps, endPinMode }),
      onReady: () => {
        order.push("list ready");
        onReady?.();
      },
    }),
    trackLifecycle
      ? createElement(LifecycleProbe, {
          onCommit: () => {
            order.push("commit");
            onCommit?.();
            queueMicrotask(() => order.push("task end"));
          },
          onEffects: () => {
            order.push("effects");
          },
        })
      : null,
  );
}

function renderEndPinnedChatList(options: MountListOptions) {
  const order: string[] = [];
  // Run outside `act` so React defers passive effects to a NormalPriority task, matching T8.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  root.render(buildChatListTree({ ...options, order }));
  return { order };
}

describe("Fabric list_ready at first commit", () => {
  it("settles list_ready after Commit 1 and ahead of passive effects on an underestimated first visit with zero row jump", async () => {
    const rows = makeRows(8, 90, 40);
    let commitRowRects: ReturnType<typeof measureVisibleRowRects> = [];
    let commitContentHeight = 0;

    const { order } = renderEndPinnedChatList({
      rows,
      estimatedItemSize: 40,
      onCommit: () => {
        commitRowRects = measureVisibleRowRects();
        commitContentHeight = measureContentHeight();
      },
    });

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    // 1. list_ready fires in a post-commit microtask: strictly after Commit 1's layout effects
    // finish and strictly BEFORE deferred passive effects run.
    expect(order).toEqual(["commit", "list ready", "task end", "effects"]);

    // 2. At Commit 1, content height and row geometry are already exact (0 overlap, 0 gap).
    expect(commitContentHeight).toBe(720);
    expect(commitRowRects.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < commitRowRects.length; i += 1) {
      expect(commitRowRects[i]!.top).toBe(commitRowRects[i - 1]!.bottom);
    }

    // 3. After passive effects transition to absolute mode, row positions do not jump.
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const settledRowRects = measureVisibleRowRects();
    const settledContentHeight = measureContentHeight();
    expect(settledContentHeight).toBe(commitContentHeight);
    for (const commitRect of commitRowRects) {
      const settledRect = settledRowRects.find((r) => r.id === commitRect.id);
      expect(settledRect).toBeDefined();
      expect(Math.abs(settledRect!.top - commitRect.top)).toBeLessThanOrEqual(1);
    }
  });

  it("settles list_ready at Commit 1 for a long chat with unmounted rows above (initialFlowTopOffset > 0) and zero jump", async () => {
    // 20 rows: estimated 120px each, actual 90px each -> Commit 1 mounts the bottom ~6 rows
    // with paddingTop = positions[startBuffered] > 0; 6 * 90 = 540px > 400px viewport.
    const rows = makeRows(20, 90, 120);
    let commitRowRects: ReturnType<typeof measureVisibleRowRects> = [];
    let commitContentHeight = 0;
    const listRef = React.createRef<LegendListRef>();

    const { order } = renderEndPinnedChatList({
      rows,
      estimatedItemSize: 120,
      listRef,
      onCommit: () => {
        commitRowRects = measureVisibleRowRects();
        commitContentHeight = measureContentHeight();
      },
    });

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    expect(order).toEqual(["commit", "list ready", "task end", "effects"]);
    // Mounted subset ends at row-19, has unmounted rows above (top > 0), and zero gap/overlap.
    expect(commitRowRects.at(-1)?.id).toBe("chat-row-19");
    expect(commitRowRects[0]!.top).toBeGreaterThan(0);
    for (let i = 1; i < commitRowRects.length; i += 1) {
      expect(commitRowRects[i]!.top).toBe(commitRowRects[i - 1]!.bottom);
    }

    await new Promise((resolve) => requestAnimationFrame(resolve));
    const settledRowRects = measureVisibleRowRects();
    const settledContentHeight = measureContentHeight();
    // Bottom-anchored rows keep the exact same distance from the content bottom after transitioning
    // from flow mode to absolute mode (even if an off-screen buffer row above mounted).
    for (const commitRect of commitRowRects) {
      const settledRect = settledRowRects.find((r) => r.id === commitRect.id);
      expect(settledRect).toBeDefined();
      const commitDistFromBottom = commitContentHeight - commitRect.bottom;
      const settledDistFromBottom = settledContentHeight - settledRect!.bottom;
      expect(Math.abs(settledDistFromBottom - commitDistFromBottom)).toBeLessThanOrEqual(1);
    }
  });

  it("settles short 1-row chats bottom-aligned at Commit 1 ahead of passive effects with zero jump", async () => {
    const rows = makeRows(1, 60, 160);
    let commitRowBottom = -1;
    let commitViewportBottom = -1;

    const { order } = renderEndPinnedChatList({
      rows,
      estimatedItemSize: 160,
      onCommit: () => {
        const scroller = host.querySelector<HTMLElement>('[data-testid="fabric-list"]');
        commitViewportBottom = scroller?.getBoundingClientRect().bottom ?? -1;
        commitRowBottom = measureVisibleRowRects()[0]?.bottom ?? -1;
      },
    });

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    expect(order).toEqual(["commit", "list ready", "task end", "effects"]);
    // Row is pinned to the exact bottom of the viewport at Commit 1 (no bottom-gap flash).
    expect(Math.abs(commitViewportBottom - commitRowBottom)).toBeLessThanOrEqual(1);

    await new Promise((resolve) => requestAnimationFrame(resolve));
    const settledRowBottom = measureVisibleRowRects()[0]?.bottom ?? -1;
    expect(Math.abs(settledRowBottom - commitRowBottom)).toBeLessThanOrEqual(1);
  });

  it("settles at Commit 1 with a non-zero footer flush below the last row", async () => {
    const rows = makeRows(6, 90, 60);
    const FOOTER_HEIGHT = 48;
    const listRef = React.createRef<LegendListRef>();
    let commitFooterTop = -1;
    let commitLastRowBottom = -1;

    const { order } = renderEndPinnedChatList({
      rows,
      estimatedItemSize: 60,
      listRef,
      footer: createElement(View, {
        testID: "chat-footer",
        style: { height: FOOTER_HEIGHT },
      }),
      onCommit: () => {
        const footer = host.querySelector<HTMLElement>('[data-testid="chat-footer"]');
        commitFooterTop = footer?.getBoundingClientRect().top ?? -1;
        commitLastRowBottom = measureVisibleRowRects().at(-1)?.bottom ?? -1;
      },
    });

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    expect(order).toEqual(["commit", "list ready", "task end", "effects"]);
    expect(commitFooterTop).toBe(commitLastRowBottom);
    // Settled offset includes the 48px footer: 6 * 90 + 48 - 400 = 188.
    expect(listRef.current?.getState().scroll).toBe(6 * 90 + FOOTER_HEIGHT - VIEWPORT_HEIGHT);
  });

  it("settles a revisit with exact cached heights ahead of passive effects while ResizeObserver delivery is suppressed", async () => {
    // Suppress the cached ResizeObserver singleton used by react-native-web's `useElementLayout`
    // so native onLayout / onContentSizeChange cannot deliver before release. Readiness must come
    // solely from EndPinnedScrollView's post-commit committed-size read.
    observerGate.suppress();
    let observerDeliveriesAtReady = -1;
    const rows = makeRows(8, 90, 90);

    const { order } = renderEndPinnedChatList({
      rows,
      estimatedItemSize: 90,
      onReady: () => {
        observerDeliveriesAtReady = observerGate.deliveredCount;
      },
    });

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    const scroller = host.querySelector<HTMLElement>('[data-testid="fabric-list"]');
    const contentNode = scroller?.firstElementChild as Element | null;
    expect(contentNode).not.toBeNull();
    expect(observerGate.observedTargets.has(contentNode!)).toBe(true);
    expect(order).toEqual(["commit", "list ready", "task end", "effects"]);
    expect(observerDeliveriesAtReady).toBe(0);
    expect(observerGate.deliveredCount).toBe(0);

    observerGate.release();
  });

  it("refuses to settle at Commit 1 when an extreme overestimate leaves visible rows unmounted, then settles cleanly without convergence abort", async () => {
    // 20 rows: estimated 250px each (so Commit 1 mounts only ~3 rows = 750px), actual 50px each
    // (3 * 50 = 150px < 400px viewport -> rows above the mounted 3 are visible and unmounted!).
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rows = makeRows(20, 50, 250);

    const { order } = renderEndPinnedChatList({
      rows,
      estimatedItemSize: 250,
    });

    await expect.poll(() => order).toContain("list ready");
    // Must wait for passive effects to mount the missing visible rows before declaring list_ready.
    expect(order.indexOf("effects")).toBeLessThan(order.indexOf("list ready"));
    expect(measureVisibleRowRects().length).toBeGreaterThanOrEqual(8);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("convergence bounds"));
  });

  it("handles live streaming row growth cleanly on the same mounted scroll view after transitioning to following mode", async () => {
    const initialRows = makeRows(6, 90, 40);
    const { order } = renderEndPinnedChatList({
      rows: initialRows,
      estimatedItemSize: 40,
      endPinMode: "initial",
      trackLifecycle: false,
    });

    await expect.poll(() => order).toEqual(["list ready"]);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(measureContentHeight()).toBe(540);
    const initialScrollNode = host.querySelector<HTMLElement>('[data-testid="fabric-list"]');
    expect(initialScrollNode).not.toBeNull();

    // Transition the same EndPinnedScrollView instance to following mode and append a streamed row.
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const grownRows = [...initialRows, { id: "row-6", height: 110, estimate: 40 }];
    await act(async () => {
      root.render(
        buildChatListTree({
          rows: grownRows,
          estimatedItemSize: 40,
          endPinMode: "following",
          order,
          trackLifecycle: false,
        }),
      );
    });

    await expect.poll(measureContentHeight).toBe(650);
    // Verify the scroll view updated in place without remounting.
    expect(host.querySelector<HTMLElement>('[data-testid="fabric-list"]')).toBe(initialScrollNode);
    const rects = measureVisibleRowRects();
    expect(rects.at(-1)?.id).toBe("chat-row-6");
    for (let i = 1; i < rects.length; i += 1) {
      expect(rects[i]!.top).toBe(rects[i - 1]!.bottom);
    }
  });

  function createOrderProbeCallbacks(order: string[]) {
    return {
      onCommit: () => {
        order.push("commit");
        queueMicrotask(() => order.push("task end"));
      },
      onEffects: () => {
        order.push("effects");
      },
    };
  }

  function renderNativeViewportForMode(options: {
    mode: "synchronous" | "native";
    afterPaint: ReturnType<typeof createManualAfterPaintScheduler>;
    onVisibility: (visible: boolean) => void;
    agentId: string;
    onCommit: () => void;
    onEffects: () => void;
  }) {
    const strategy = createNativeStreamStrategy({
      afterPaint: options.afterPaint,
      resolveEndPinMode: () => options.mode,
    });
    const viewportRef = React.createRef<StreamViewportHandle | null>();
    const streamRows: StreamItem[] = Array.from({ length: 8 }, (_, index) => ({
      kind: "user_message" as const,
      id: `msg-${index}`,
      text: `Message ${index}`,
      timestamp: new Date(`2026-04-20T00:00:${String(index).padStart(2, "0")}.000Z`),
    }));

    return (
      <NativeViewportShell>
        <View style={LIST_STYLE}>
          {renderNativeViewport({
            strategy,
            viewportRef,
            agentId: options.agentId,
            rows: streamRows,
            rowStyle: SYNC_ROW_STYLE,
            rowTestIdPrefix: "sync-row-",
            suppressInitialHide: true,
            onInitialHistoryVisibilityChange: options.onVisibility,
          })}
        </View>
        <LifecycleProbe onCommit={options.onCommit} onEffects={options.onEffects} />
      </NativeViewportShell>
    );
  }

  function observeFollowingAnchor(order: string[]) {
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes" && record.attributeName === "id") {
          const target = record.target as Element;
          if (target.id === "paseo-end-pin") {
            order.push("following");
          }
        }
      }
    });
    observer.observe(host, {
      subtree: true,
      attributes: true,
      attributeFilter: ["id"],
    });
    return () => observer.disconnect();
  }

  function gateAnimationFramesAndObserver() {
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    const pendingFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      pendingFrames.set(id, callback);
      return id;
    };
    window.cancelAnimationFrame = ((id: number | null | undefined) => {
      if (id !== null && id !== undefined) pendingFrames.delete(id);
    }) as typeof window.cancelAnimationFrame;
    observerGate.suppress();

    return () => {
      observerGate.release();
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    };
  }

  it("transitions isListPlaced synchronously on Commit 1 without scheduling afterPaint when initialEndPinMode is synchronous", async () => {
    const restore = gateAnimationFramesAndObserver();
    const order: string[] = [];
    const disconnectAnchorObserver = observeFollowingAnchor(order);
    try {
      const afterPaint = createManualAfterPaintScheduler();
      const visibilityEvents: boolean[] = [];

      // Run outside `act` so React defers passive effects, matching real scheduling.
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
      root.render(
        renderNativeViewportForMode({
          mode: "synchronous",
          afterPaint,
          onVisibility: (visible) => {
            visibilityEvents.push(visible);
            if (visible) order.push("list ready");
          },
          agentId: "agent-fabric-sync",
          ...createOrderProbeCallbacks(order),
        }),
      );

      await expect.poll(() => order).toContain("effects");
      await expect.poll(() => order).toContain("following");

      expect(visibilityEvents.at(-1)).toBe(true);
      expect(afterPaint.scheduledCount()).toBe(0);
      // Commit 1's post-commit microtask fires `list ready` strictly ahead of passive effects and
      // calls `setIsListPlaced(true)` without scheduling `afterPaint`; React commits the
      // `following` anchor in the immediate follow-up task with zero animation frames executed.
      expect(order).toEqual(["commit", "list ready", "task end", "effects", "following"]);
      expect(host.querySelector("#paseo-end-pin")).not.toBeNull();
      expect(host.querySelector("#paseo-initial-end-pin")).toBeNull();
    } finally {
      disconnectAnchorObserver();
      restore();
    }
  });

  it("keeps the afterPaint path unchanged on Commit 1 when initialEndPinMode is native", async () => {
    const restore = gateAnimationFramesAndObserver();
    const order: string[] = [];
    const disconnectAnchorObserver = observeFollowingAnchor(order);
    try {
      const afterPaint = createManualAfterPaintScheduler();
      const visibilityEvents: boolean[] = [];

      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
      root.render(
        renderNativeViewportForMode({
          mode: "native",
          afterPaint,
          onVisibility: (visible) => {
            visibilityEvents.push(visible);
            if (visible) order.push("list ready");
          },
          agentId: "agent-fabric-native",
          ...createOrderProbeCallbacks(order),
        }),
      );

      await expect.poll(() => order).toContain("effects");

      expect(visibilityEvents.at(-1)).toBe(true);
      expect(afterPaint.scheduledCount()).toBe(1);
      expect(order).toEqual(["commit", "list ready", "task end", "effects"]);
      expect(host.querySelector("#paseo-end-pin")).toBeNull();
      expect(host.querySelector("#paseo-initial-end-pin")).not.toBeNull();

      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      await act(async () => {
        afterPaint.run();
      });

      expect(afterPaint.scheduledCount()).toBe(0);
      expect(order).toContain("following");
      expect(host.querySelector("#paseo-end-pin")).not.toBeNull();
      expect(host.querySelector("#paseo-initial-end-pin")).toBeNull();
    } finally {
      disconnectAnchorObserver();
      restore();
    }
  });

  it("invokes onPlaced synchronously before returning in synchronous mode and defers via afterPaint otherwise", () => {
    const syncAfterPaint = createManualAfterPaintScheduler();
    const syncPlaced = vi.fn();
    const syncCancel = scheduleListPlacedCommit("synchronous", syncAfterPaint, syncPlaced);

    expect(syncPlaced).toHaveBeenCalledTimes(1);
    expect(syncCancel).toBeNull();
    expect(syncAfterPaint.scheduledCount()).toBe(0);

    for (const mode of ["native", "none"] as const) {
      const deferredAfterPaint = createManualAfterPaintScheduler();
      const deferredPlaced = vi.fn();
      const cancel = scheduleListPlacedCommit(mode, deferredAfterPaint, deferredPlaced);

      expect(deferredPlaced, mode).toHaveBeenCalledTimes(0);
      expect(deferredAfterPaint.scheduledCount(), mode).toBe(1);
      expect(cancel, mode).not.toBeNull();

      deferredAfterPaint.run();
      expect(deferredPlaced, mode).toHaveBeenCalledTimes(1);
      expect(deferredAfterPaint.scheduledCount(), mode).toBe(0);

      const cancelledPlaced = vi.fn();
      const cancelPending = scheduleListPlacedCommit(mode, deferredAfterPaint, cancelledPlaced);
      cancelPending?.();
      deferredAfterPaint.run();
      expect(cancelledPlaced, mode).toHaveBeenCalledTimes(0);
    }
  });
});
