import React, {
  act,
  createElement,
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactElement,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { Platform, UIManager, View, type ScrollView, type ScrollViewProps } from "react-native";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { LegendListRef } from "@legendapp/list/react-native";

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

let LegendList: typeof import("@legendapp/list/react-native").LegendList;
let EndPinnedScrollView: typeof import("./native-end-pin").EndPinnedScrollView;

const originalFabricManager = (globalThis as { nativeFabricUIManager?: unknown })
  .nativeFabricUIManager;
const originalRuntimeScheduler = (globalThis as { nativeRuntimeScheduler?: unknown })
  .nativeRuntimeScheduler;
const originalMeasure = UIManager.measure;
const originalOS = Platform.OS;

beforeAll(async () => {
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

function createPinScrollView(options: { blockNativeContentSizeEvent?: boolean } = {}) {
  return forwardRef<ScrollView, ScrollViewProps>(function PinScrollView(props, ref) {
    const { onContentSizeChange, ...rest } = props;
    // react-native-web dispatches onContentSizeChange via ResizeObserver; wrapping through a
    // ref-only callback lets tests block native ResizeObserver delivery while still letting
    // EndPinnedScrollView's post-commit committed-size reader invoke `onContentSizeChange`.
    const gatedOnContentSizeChange = options.blockNativeContentSizeEvent
      ? (() => {
          let calls = 0;
          return (width: number, height: number) => {
            // Only the first post-commit call from EndPinnedScrollView should arrive before effects.
            calls += 1;
            if (calls === 1) onContentSizeChange?.(width, height);
          };
        })()
      : onContentSizeChange;
    return createElement(EndPinnedScrollView, {
      ...rest,
      ref,
      endPinMode: "initial",
      onContentSizeChange: gatedOnContentSizeChange,
    });
  });
}

describe("Fabric list_ready at first commit", () => {
  it("settles list_ready after Commit 1 and ahead of passive effects on an underestimated first visit with zero row jump", async () => {
    const rows = makeRows(8, 90, 40);
    const order: string[] = [];
    let commitRowRects: ReturnType<typeof measureVisibleRowRects> = [];
    let commitContentHeight = 0;
    const PinScroll = createPinScrollView();

    // Run outside `act` so React defers passive effects to a NormalPriority task, matching T8.
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    root.render(
      createElement(
        View,
        { style: LIST_STYLE },
        createElement(LegendList<Row>, {
          data: rows,
          renderItem: renderRow,
          keyExtractor,
          testID: "fabric-list",
          alignItemsAtEnd: true,
          initialScrollAtEnd: true,
          nativeInitialEndPin: true,
          suppressInitialHide: true,
          recycleItems: false,
          estimatedListSize: ESTIMATED_LIST_SIZE,
          estimatedItemSize: 40,
          drawDistance: 100,
          getEstimatedItemSize,
          contentContainerStyle: CONTENT_CONTAINER_STYLE,
          style: LIST_STYLE,
          renderScrollComponent: (scrollProps: ScrollViewProps) =>
            createElement(PinScroll, scrollProps),
          onReady: () => {
            order.push("list ready");
          },
        }),
        createElement(LifecycleProbe, {
          onCommit: () => {
            order.push("commit");
            commitRowRects = measureVisibleRowRects();
            commitContentHeight = measureContentHeight();
            queueMicrotask(() => order.push("task end"));
          },
          onEffects: () => {
            order.push("effects");
          },
        }),
      ),
    );

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    // 1. list_ready fires after Commit 1's task ends and BEFORE passive effects run.
    expect(order).toEqual(["commit", "task end", "list ready", "effects"]);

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
    const order: string[] = [];
    let commitRowRects: ReturnType<typeof measureVisibleRowRects> = [];
    let commitContentHeight = 0;
    const listRef = React.createRef<LegendListRef>();
    const PinScroll = createPinScrollView();

    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    root.render(
      createElement(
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
          nativeInitialEndPin: true,
          suppressInitialHide: true,
          recycleItems: false,
          estimatedListSize: ESTIMATED_LIST_SIZE,
          estimatedItemSize: 120,
          drawDistance: 100,
          getEstimatedItemSize,
          contentContainerStyle: CONTENT_CONTAINER_STYLE,
          style: LIST_STYLE,
          renderScrollComponent: (scrollProps: ScrollViewProps) =>
            createElement(PinScroll, scrollProps),
          onReady: () => {
            order.push("list ready");
          },
        }),
        createElement(LifecycleProbe, {
          onCommit: () => {
            order.push("commit");
            commitRowRects = measureVisibleRowRects();
            commitContentHeight = measureContentHeight();
            queueMicrotask(() => order.push("task end"));
          },
          onEffects: () => {
            order.push("effects");
          },
        }),
      ),
    );

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    expect(order).toEqual(["commit", "task end", "list ready", "effects"]);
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
    const order: string[] = [];
    let commitRowBottom = -1;
    let commitViewportBottom = -1;
    const PinScroll = createPinScrollView();

    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    root.render(
      createElement(
        View,
        { style: LIST_STYLE },
        createElement(LegendList<Row>, {
          data: rows,
          renderItem: renderRow,
          keyExtractor,
          testID: "fabric-list",
          alignItemsAtEnd: true,
          initialScrollAtEnd: true,
          nativeInitialEndPin: true,
          suppressInitialHide: true,
          recycleItems: false,
          estimatedListSize: ESTIMATED_LIST_SIZE,
          estimatedItemSize: 160,
          drawDistance: 100,
          getEstimatedItemSize,
          contentContainerStyle: CONTENT_CONTAINER_STYLE,
          style: LIST_STYLE,
          renderScrollComponent: (scrollProps: ScrollViewProps) =>
            createElement(PinScroll, scrollProps),
          onReady: () => {
            order.push("list ready");
          },
        }),
        createElement(LifecycleProbe, {
          onCommit: () => {
            order.push("commit");
            const scroller = host.querySelector<HTMLElement>('[data-testid="fabric-list"]');
            commitViewportBottom = scroller?.getBoundingClientRect().bottom ?? -1;
            commitRowBottom = measureVisibleRowRects()[0]?.bottom ?? -1;
            queueMicrotask(() => order.push("task end"));
          },
          onEffects: () => {
            order.push("effects");
          },
        }),
      ),
    );

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    expect(order).toEqual(["commit", "task end", "list ready", "effects"]);
    // Row is pinned to the exact bottom of the viewport at Commit 1 (no bottom-gap flash).
    expect(Math.abs(commitViewportBottom - commitRowBottom)).toBeLessThanOrEqual(1);

    await new Promise((resolve) => requestAnimationFrame(resolve));
    const settledRowBottom = measureVisibleRowRects()[0]?.bottom ?? -1;
    expect(Math.abs(settledRowBottom - commitRowBottom)).toBeLessThanOrEqual(1);
  });

  it("settles at Commit 1 with a non-zero footer flush below the last row", async () => {
    const rows = makeRows(6, 90, 60);
    const FOOTER_HEIGHT = 48;
    const order: string[] = [];
    const listRef = React.createRef<LegendListRef>();
    let commitFooterTop = -1;
    let commitLastRowBottom = -1;
    const PinScroll = createPinScrollView();

    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    root.render(
      createElement(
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
          nativeInitialEndPin: true,
          suppressInitialHide: true,
          recycleItems: false,
          estimatedListSize: ESTIMATED_LIST_SIZE,
          estimatedItemSize: 60,
          drawDistance: 100,
          getEstimatedItemSize,
          contentContainerStyle: CONTENT_CONTAINER_STYLE,
          style: LIST_STYLE,
          ListFooterComponent: createElement(View, {
            testID: "chat-footer",
            style: { height: FOOTER_HEIGHT },
          }),
          renderScrollComponent: (scrollProps: ScrollViewProps) =>
            createElement(PinScroll, scrollProps),
          onReady: () => {
            order.push("list ready");
          },
        }),
        createElement(LifecycleProbe, {
          onCommit: () => {
            order.push("commit");
            const footer = host.querySelector<HTMLElement>('[data-testid="chat-footer"]');
            commitFooterTop = footer?.getBoundingClientRect().top ?? -1;
            commitLastRowBottom = measureVisibleRowRects().at(-1)?.bottom ?? -1;
            queueMicrotask(() => order.push("task end"));
          },
          onEffects: () => {
            order.push("effects");
          },
        }),
      ),
    );

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");

    expect(order).toEqual(["commit", "task end", "list ready", "effects"]);
    expect(commitFooterTop).toBe(commitLastRowBottom);
    // Settled offset includes the 48px footer: 6 * 90 + 48 - 400 = 188.
    expect(listRef.current?.getState().scroll).toBe(6 * 90 + FOOTER_HEIGHT - VIEWPORT_HEIGHT);
  });

  it("settles a revisit with exact cached heights ahead of passive effects without waiting for native onContentSizeChange", async () => {
    const rows = makeRows(8, 90, 90);
    const order: string[] = [];
    const PinScroll = createPinScrollView({ blockNativeContentSizeEvent: true });

    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    root.render(
      createElement(
        View,
        { style: LIST_STYLE },
        createElement(LegendList<Row>, {
          data: rows,
          renderItem: renderRow,
          keyExtractor,
          testID: "fabric-list",
          alignItemsAtEnd: true,
          initialScrollAtEnd: true,
          nativeInitialEndPin: true,
          suppressInitialHide: true,
          recycleItems: false,
          estimatedListSize: ESTIMATED_LIST_SIZE,
          estimatedItemSize: 90,
          drawDistance: 100,
          getEstimatedItemSize,
          contentContainerStyle: CONTENT_CONTAINER_STYLE,
          style: LIST_STYLE,
          renderScrollComponent: (scrollProps: ScrollViewProps) =>
            createElement(PinScroll, scrollProps),
          onReady: () => {
            order.push("list ready");
          },
        }),
        createElement(LifecycleProbe, {
          onCommit: () => {
            order.push("commit");
            queueMicrotask(() => order.push("task end"));
          },
          onEffects: () => {
            order.push("effects");
          },
        }),
      ),
    );

    await expect.poll(() => order).toContain("effects");
    await expect.poll(() => order).toContain("list ready");
    expect(order).toEqual(["commit", "task end", "list ready", "effects"]);
  });

  it("refuses to settle at Commit 1 when an extreme overestimate leaves visible rows unmounted, then settles cleanly without convergence abort", async () => {
    // 20 rows: estimated 250px each (so Commit 1 mounts only ~3 rows = 750px), actual 50px each
    // (3 * 50 = 150px < 400px viewport -> rows above the mounted 3 are visible and unmounted!).
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rows = makeRows(20, 50, 250);
    const order: string[] = [];
    const PinScroll = createPinScrollView();

    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    root.render(
      createElement(
        View,
        { style: LIST_STYLE },
        createElement(LegendList<Row>, {
          data: rows,
          renderItem: renderRow,
          keyExtractor,
          testID: "fabric-list",
          alignItemsAtEnd: true,
          initialScrollAtEnd: true,
          nativeInitialEndPin: true,
          suppressInitialHide: true,
          recycleItems: false,
          estimatedListSize: ESTIMATED_LIST_SIZE,
          estimatedItemSize: 250,
          drawDistance: 100,
          getEstimatedItemSize,
          contentContainerStyle: CONTENT_CONTAINER_STYLE,
          style: LIST_STYLE,
          renderScrollComponent: (scrollProps: ScrollViewProps) =>
            createElement(PinScroll, scrollProps),
          onReady: () => {
            order.push("list ready");
          },
        }),
        createElement(LifecycleProbe, {
          onCommit: () => {
            order.push("commit");
            queueMicrotask(() => order.push("task end"));
          },
          onEffects: () => {
            order.push("effects");
          },
        }),
      ),
    );

    await expect.poll(() => order).toContain("list ready");
    // Must wait for passive effects to mount the missing visible rows before declaring list_ready.
    expect(order.indexOf("effects")).toBeLessThan(order.indexOf("list ready"));
    expect(measureVisibleRowRects().length).toBeGreaterThanOrEqual(8);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("convergence bounds"));
  });

  it("handles live streaming row growth cleanly after transitioning out of initial flow placement", async () => {
    const initialRows = makeRows(6, 90, 40);
    const order: string[] = [];
    const PinScroll = createPinScrollView();

    const renderList = (rows: Row[], mode: "initial" | "following") =>
      createElement(
        View,
        { style: LIST_STYLE },
        createElement(LegendList<Row>, {
          data: rows,
          renderItem: renderRow,
          keyExtractor,
          testID: "fabric-list",
          alignItemsAtEnd: true,
          initialScrollAtEnd: true,
          nativeInitialEndPin: mode === "initial",
          projectWindowToEnd: mode === "following",
          suppressInitialHide: true,
          recycleItems: false,
          estimatedListSize: ESTIMATED_LIST_SIZE,
          estimatedItemSize: 40,
          drawDistance: 100,
          getEstimatedItemSize,
          contentContainerStyle: CONTENT_CONTAINER_STYLE,
          style: LIST_STYLE,
          renderScrollComponent: (scrollProps: ScrollViewProps) =>
            mode === "initial"
              ? createElement(PinScroll, scrollProps)
              : createElement(EndPinnedScrollView, { ...scrollProps, endPinMode: "following" }),
          onReady: () => {
            order.push("list ready");
          },
        }),
      );

    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    root.render(renderList(initialRows, "initial"));
    await expect.poll(() => order).toEqual(["list ready"]);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(measureContentHeight()).toBe(540);

    // Transition to following mode and append a streamed row.
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const grownRows = [...initialRows, { id: "row-6", height: 110, estimate: 40 }];
    await act(async () => {
      root.render(renderList(grownRows, "following"));
    });

    await expect.poll(measureContentHeight).toBe(650);
    const rects = measureVisibleRowRects();
    expect(rects.at(-1)?.id).toBe("chat-row-6");
    for (let i = 1; i < rects.length; i += 1) {
      expect(rects[i]!.top).toBe(rects[i - 1]!.bottom);
    }
  });
});
