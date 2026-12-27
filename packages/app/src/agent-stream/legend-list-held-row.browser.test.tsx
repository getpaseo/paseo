import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import React, {
  act,
  createElement,
  forwardRef,
  useCallback,
  useMemo,
  useSyncExternalStore,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  Platform,
  ScrollView,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
  type LayoutChangeEvent,
} from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { disclosureAnchor } from "./native-disclosure-hold";

// The native chat timeline runs on the patched LegendList (patches/@legendapp+list+3.7.1.patch).
// A disclosure hold keeps only the held row in place: `shouldRestorePosition` accepts no other row.
// The native build applies its scroll adjustments through native scroll props that
// react-native-web ignores, so these tests read the offset LegendList holds, not the DOM's.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const VIEWPORT_HEIGHT = 100;

interface Row {
  id: string;
  height: number;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  host.style.cssText = `display:flex;flex-direction:column;width:300px;height:${VIEWPORT_HEIGHT}px`;
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  grownHeights.clear();
  host.remove();
});

function wait(ms: number): Promise<void> {
  return act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

function nextScrollEvent(element: HTMLElement): Promise<Event> {
  return new Promise((resolve) => element.addEventListener("scroll", resolve, { once: true }));
}

const LIST_STYLE = { flex: 1 };
const ESTIMATED_LIST_SIZE = { width: 300, height: VIEWPORT_HEIGHT };
const rowStyles = new Map<number, { height: number }>();

function rowStyle(height: number) {
  let style = rowStyles.get(height);
  if (!style) {
    style = { height };
    rowStyles.set(height, style);
  }
  return style;
}

// A row that changes its own height without a data change, like a todo card toggling its details.
const grownHeights = new Map<string, number>();
const heightListeners = new Set<() => void>();

function subscribeToHeights(listener: () => void) {
  heightListeners.add(listener);
  return () => heightListeners.delete(listener);
}

function growRow(id: string, height: number) {
  grownHeights.set(id, height);
  for (const listener of heightListeners) listener();
}

function RowView({ row }: { row: Row }) {
  const height = useSyncExternalStore(
    subscribeToHeights,
    () => grownHeights.get(row.id) ?? row.height,
  );
  return <View testID={`row-${row.id}`} style={rowStyle(height)} />;
}

function renderRow({ item }: { item: Row }) {
  return <RowView row={item} />;
}

function holdOnly(heldRowId: string) {
  return {
    data: true,
    size: true,
    shouldRestorePosition: (item: Row) => item.id === heldRowId,
  };
}

function keyExtractor(item: Row) {
  return item.id;
}

function rowHeight(item: Row) {
  return item.height;
}

function mountList(heldRowId: string) {
  const listRef = React.createRef<LegendListRef>();
  const maintainVisibleContentPosition = holdOnly(heldRowId);
  const render = (data: Row[]) =>
    act(() =>
      root.render(
        <LegendList
          ref={listRef}
          data={data}
          renderItem={renderRow}
          keyExtractor={keyExtractor}
          estimatedItemSize={40}
          recycleItems={false}
          scrollEventThrottle={16}
          maintainVisibleContentPosition={maintainVisibleContentPosition}
          style={LIST_STYLE}
        />,
      ),
    );
  const scrollElement = () => {
    const scroller = [...host.querySelectorAll<HTMLElement>("div")].find(
      (element) => element.scrollHeight > element.clientHeight + 1,
    );
    if (!scroller) throw new Error("The list has no scroll element");
    return scroller;
  };
  // Small steps: a large jump suspends LegendList's anchoring until the rows re-measure.
  const scrollTo = async (offset: number) => {
    // react-native-web reports the offset again from a timer after a scroll event. That report
    // carries the DOM's offset, so one that arrives after a row grows overwrites LegendList's
    // adjustment. Each step fires the timer itself, so none is pending when this returns.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (let step = 20; step <= offset; step += 20) {
        const scroller = scrollElement();
        const scrolled = nextScrollEvent(scroller);
        scroller.scrollTop = step;
        await scrolled;
        act(() => {
          vi.runOnlyPendingTimers();
        });
        await expect
          .poll(() => Math.abs((listRef.current?.getState().scroll ?? -1) - step))
          .toBeLessThanOrEqual(1);
      }
    } finally {
      vi.useRealTimers();
    }
    await expect.poll(() => listRef.current?.getState().scrollVelocity ?? 1).toBe(0);
  };
  const heldRowTop = () => {
    const state = listRef.current?.getState();
    const position = state?.positionByKey(heldRowId);
    if (state === undefined || position === undefined) {
      throw new Error("The held row is not laid out");
    }
    return position - state.scroll;
  };
  const rowSize = (rowId: string) => listRef.current?.getState().sizes.get(rowId);
  const rowBottom = (rowId: string) => {
    const state = listRef.current?.getState();
    const position = state?.positionByKey(rowId);
    const size = state?.sizes.get(rowId);
    if (state === undefined || position === undefined || size === undefined) {
      throw new Error(`Row ${rowId} is not laid out`);
    }
    return position + size - state.scroll;
  };
  return {
    render,
    scrollTo,
    heldRowTop,
    rowSize,
    rowBottom,
    getState: () => listRef.current?.getState(),
  };
}

it("anchors a data change on a held row whose top is above the viewport", async () => {
  // The held row is a turn host whose prompt bubble is cut off at the top of the viewport, with a
  // fully visible row below it. LegendList's ids in view start at that fully visible row.
  const rows: Row[] = Array.from({ length: 10 }, (_, index) => ({
    id: `row-${index}`,
    height: index === 3 ? 60 : 40,
  }));
  const list = mountList("row-3");
  list.render(rows);
  await wait(150);
  await list.scrollTo(140);
  expect(list.heldRowTop()).toBe(-20);

  const inserted: Row = { id: "inserted", height: 30 };
  list.render([...rows.slice(0, 2), inserted, ...rows.slice(2)]);
  await wait(150);

  expect(list.heldRowTop()).toBe(-20);
});

it("anchors a size change on a held row whose top is above the viewport", async () => {
  // The same cut-off row grows from its own state, so LegendList sees a size change only.
  const rows: Row[] = Array.from({ length: 10 }, (_, index) => ({
    id: `row-${index}`,
    height: index === 3 ? 60 : 40,
  }));
  const list = mountList("row-3");
  list.render(rows);
  await wait(150);
  await list.scrollTo(140);
  expect(list.heldRowTop()).toBe(-20);

  act(() => growRow("row-3", 260));
  await wait(150);

  expect(list.heldRowTop()).toBe(-20);
});

// A long message's show more sits under the text it opens, on the bottom edge of its row. The
// strategy anchors the row below it, whose top is that bottom edge.
const bottomTriggerRows: Row[] = Array.from({ length: 10 }, (_, index) => ({
  id: `row-${index}`,
  height: index === 3 ? 60 : 40,
}));

function mountBottomTriggerHold(rowId: string) {
  const anchor = disclosureAnchor(bottomTriggerRows, rowId, "bottom");
  if (anchor.kind !== "row") throw new Error(`Row ${rowId} has no row below it`);
  return mountList(anchor.rowId);
}

it("keeps the bottom of a row whose trigger sits under its growing content", async () => {
  const list = mountBottomTriggerHold("row-3");
  list.render(bottomTriggerRows);
  await wait(150);
  await list.scrollTo(100);
  const triggerBottom = list.rowBottom("row-3");
  expect(triggerBottom).toBe(80);

  act(() => growRow("row-3", 260));
  await wait(150);
  expect(list.rowBottom("row-3")).toBe(triggerBottom);

  act(() => growRow("row-3", 60));
  await wait(150);
  expect(list.rowBottom("row-3")).toBe(triggerBottom);
});

it("keeps the bottom of a bottom-trigger row whose top is above the viewport", async () => {
  const list = mountBottomTriggerHold("row-3");
  list.render(bottomTriggerRows);
  await wait(150);
  await list.scrollTo(140);
  const triggerBottom = list.rowBottom("row-3");
  expect(triggerBottom).toBe(40);

  act(() => growRow("row-3", 260));
  await wait(150);
  expect(list.rowBottom("row-3")).toBe(triggerBottom);

  act(() => growRow("row-3", 60));
  await wait(150);
  expect(list.rowBottom("row-3")).toBe(triggerBottom);
});

it("keeps the bottom of a bottom-trigger row that ends below the viewport", async () => {
  // In the app the row ends with the message's timestamp under the trigger, so a trigger near the
  // bottom of the viewport has its row's bottom, and the row below, out of view.
  const list = mountBottomTriggerHold("row-3");
  list.render(bottomTriggerRows);
  await wait(150);
  await list.scrollTo(40);
  const rowBottom = list.rowBottom("row-3");
  expect(rowBottom).toBe(140);

  act(() => growRow("row-3", 260));
  await wait(150);
  expect(list.rowBottom("row-3")).toBe(rowBottom);

  act(() => growRow("row-3", 60));
  await wait(150);
  expect(list.rowBottom("row-3")).toBe(rowBottom);
});

it("keeps measured row sizes while the list is not laid out", async () => {
  // A hidden retained tab is display: none. Its rows still render, and a row measured there
  // reports 0 x 0. When the tab shows again, a row whose frame did not change gets no new layout
  // event, so a 0 recorded while hidden would stay and the next row would overlap it.
  const rows: Row[] = Array.from({ length: 3 }, (_, index) => ({ id: `row-${index}`, height: 40 }));
  const list = mountList("row-0");
  list.render(rows);
  await wait(150);
  expect(rows.map((row) => list.rowSize(row.id))).toEqual([40, 40, 40]);

  host.style.display = "none";
  await wait(150);
  list.render(rows.map((row) => ({ ...row })));
  await wait(150);

  expect(rows.map((row) => list.rowSize(row.id))).toEqual([40, 40, 40]);
});

it("expands the draw distance of a placed end-anchored list without moving its bottom row", async () => {
  const rows: Row[] = Array.from({ length: 99 }, (_, index) => ({
    id: `row-${index}`,
    height: index % 2 === 0 ? 20 : 60,
  }));
  const lastRow = { id: "last-row", height: 180 };
  rows.push(lastRow);
  const listRef = React.createRef<LegendListRef>();

  function render(drawDistance: number) {
    act(() => {
      root.render(
        <LegendList
          ref={listRef}
          data={rows}
          renderItem={renderRow}
          keyExtractor={keyExtractor}
          estimatedListSize={ESTIMATED_LIST_SIZE}
          recycleItems={false}
          getEstimatedItemSize={rowHeight}
          drawDistance={drawDistance}
          alignItemsAtEnd
          initialScrollAtEnd
          style={LIST_STYLE}
        />,
      );
    });
  }

  render(50);
  await wait(300);
  const initial = listRef.current?.getState();
  const lastRowTop = initial?.positionByKey(lastRow.id);
  expect(initial?.sizes.get(lastRow.id)).toBe(lastRow.height);
  expect(initial?.sizes.size).toBeLessThan(8);
  expect(initial?.scroll).toBe(Number(lastRowTop) + lastRow.height - VIEWPORT_HEIGHT);

  render(1000);
  await wait(150);

  const expanded = listRef.current?.getState();
  expect(expanded?.sizes.size).toBeGreaterThan(20);
  expect(expanded?.scroll).toBe(initial?.scroll);
  expect(expanded?.positionByKey(lastRow.id)).toBe(lastRowTop);
});

it("prunes off-screen containers when drawDistance shrinks without moving visible rows or scroll offset", async () => {
  const rows: Row[] = Array.from({ length: 40 }, (_, index) => ({
    id: `row-${index}`,
    height: 100,
  }));
  const lastRow = rows[rows.length - 1]!;
  const listRef = React.createRef<LegendListRef>();

  function render(drawDistance: number) {
    act(() => {
      root.render(
        <LegendList
          ref={listRef}
          data={rows}
          renderItem={renderRow}
          keyExtractor={keyExtractor}
          estimatedListSize={ESTIMATED_LIST_SIZE}
          recycleItems={false}
          getEstimatedItemSize={rowHeight}
          drawDistance={drawDistance}
          alignItemsAtEnd
          initialScrollAtEnd
          style={LIST_STYLE}
        />,
      );
    });
  }

  const countMountedRows = () => host.querySelectorAll('[data-testid^="row-"]').length;

  render(100);
  await expect.poll(() => listRef.current?.getState().sizes.get(lastRow.id)).toBe(lastRow.height);
  const initialMounted = countMountedRows();
  const initialScroll = listRef.current?.getState().scroll;
  const lastRowTop = listRef.current?.getState().positionByKey(lastRow.id);

  render(1500);
  await expect.poll(countMountedRows).toBeGreaterThan(initialMounted + 10);
  const expandedMounted = countMountedRows();
  expect(listRef.current?.getState().scroll).toBe(initialScroll);

  // Shrinking drawDistance prunes off-screen containers while leaving visible rows & scroll intact.
  render(100);
  await expect.poll(countMountedRows).toBeLessThan(expandedMounted - 8);
  expect(countMountedRows()).toBeLessThanOrEqual(initialMounted + 2);
  expect(host.querySelector(`[data-testid="row-${lastRow.id}"]`)).not.toBeNull();
  expect(listRef.current?.getState().scroll).toBe(initialScroll);
  expect(listRef.current?.getState().positionByKey(lastRow.id)).toBe(lastRowTop);

  // Re-expanding restores off-screen reserve cleanly with zero scroll jump.
  render(500);
  await expect.poll(countMountedRows).toBeGreaterThan(initialMounted + 2);
  expect(listRef.current?.getState().scroll).toBe(initialScroll);
  expect(listRef.current?.getState().positionByKey(lastRow.id)).toBe(lastRowTop);
});

it.each([2, 4])("reveals an end-anchored list with a footer %sx the viewport", async (scale) => {
  const rows: Row[] = Array.from({ length: 10 }, (_, index) => ({
    id: `row-${index}`,
    height: 40,
  }));
  const footerHeight = VIEWPORT_HEIGHT * scale;
  const listRef = React.createRef<LegendListRef>();
  const footer = React.createElement(View, { style: rowStyle(footerHeight) });
  const onReady = vi.fn();

  act(() => {
    root.render(
      <LegendList
        ref={listRef}
        data={rows}
        renderItem={renderRow}
        keyExtractor={keyExtractor}
        estimatedListSize={ESTIMATED_LIST_SIZE}
        getEstimatedItemSize={rowHeight}
        drawDistance={50}
        recycleItems={false}
        alignItemsAtEnd
        initialScrollAtEnd
        ListFooterComponent={footer}
        onReady={onReady}
        style={LIST_STYLE}
      />,
    );
  });
  await expect
    .poll(async () => {
      await wait(16);
      return onReady.mock.calls.length;
    })
    .toBe(1);
  expect(listRef.current?.getState().scroll).toBe(
    rows.length * 40 + footerHeight - VIEWPORT_HEIGHT,
  );
});

const END_PADDED_CONTENT_STYLE = { paddingBottom: 125 };

it("reveals buffered rows when the scroll view takes over initial end positioning", () => {
  const rowSize = 40;
  const rows: Row[] = Array.from({ length: 10 }, (_, index) => ({
    id: `row-${index}`,
    height: rowSize,
  }));
  const listRef = React.createRef<LegendListRef>();
  const onReady = vi.fn();

  act(() => {
    root.render(
      <LegendList
        ref={listRef}
        data={rows}
        renderItem={renderRow}
        keyExtractor={keyExtractor}
        estimatedListSize={ESTIMATED_LIST_SIZE}
        getFixedItemSize={rowHeight}
        drawDistance={120}
        recycleItems={false}
        alignItemsAtEnd
        initialScrollAtEnd
        contentContainerStyle={END_PADDED_CONTENT_STYLE}
        onReady={onReady}
        style={LIST_STYLE}
      />,
    );
  });
  const list = listRef.current;
  if (!list) throw new Error("The list did not mount");
  const scroller: unknown = list.getScrollableNode();
  if (!(scroller instanceof HTMLElement)) throw new Error("The list has no scroll element");
  const endOffset =
    rows.length * rowSize + END_PADDED_CONTENT_STYLE.paddingBottom - VIEWPORT_HEIGHT;

  act(() => {
    // Deliver the scroll view's observed end offset before canceling the list's initial scroll.
    // Keep both calls in one task so a later layout pass cannot complete the reveal for them.
    scroller.scrollTop = endOffset;
    scroller.dispatchEvent(new Event("scroll"));
    expect(onReady).not.toHaveBeenCalled();
    list.cancelScroll();
  });
  const state = list.getState();
  expect(state.scroll).toBe(endOffset);
  expect(state.start).toBeNull();
  expect(state.endBuffered).toBe(rows.length - 1);
  expect(state.sizeAtIndex(rows.length - 1)).toBe(rowSize);
  expect(onReady).toHaveBeenCalledTimes(1);
});

async function mountEndPinnedList(initialRows: Row[]) {
  const listRef = React.createRef<LegendListRef>();
  const onReady = vi.fn();
  const expectedInitialTotalSize = initialRows.reduce((sum, row) => sum + row.height, 0);
  const expectedInitialScroll = Math.max(0, expectedInitialTotalSize - VIEWPORT_HEIGHT);
  const lastInitialId = initialRows[initialRows.length - 1]?.id;

  const render = (data: Row[], projectWindowToEnd = true) => {
    act(() => {
      root.render(
        <LegendList
          ref={listRef}
          data={data}
          renderItem={renderRow}
          keyExtractor={keyExtractor}
          estimatedListSize={ESTIMATED_LIST_SIZE}
          getEstimatedItemSize={rowHeight}
          drawDistance={120}
          recycleItems={false}
          alignItemsAtEnd
          initialScrollAtEnd
          maintainVisibleContentPosition={false}
          projectWindowToEnd={projectWindowToEnd}
          onReady={onReady}
          style={LIST_STYLE}
        />,
      );
    });
  };

  render(initialRows, false);
  await expect
    .poll(() => {
      const state = listRef.current?.getState();
      return (
        onReady.mock.calls.length === 1 &&
        state !== undefined &&
        state.contentLength === expectedInitialTotalSize &&
        Math.abs(state.scroll - expectedInitialScroll) <= 1 &&
        (lastInitialId === undefined ||
          host.querySelector(`[data-testid="row-${lastInitialId}"]`) !== null)
      );
    })
    .toBe(true);

  render(initialRows, true);
  return {
    list: listRef.current!,
    render,
  };
}

it("projects the virtual window to the new end on growth beyond drawDistance when projectWindowToEnd is true", async () => {
  const rowSize = 40;
  const initialRows: Row[] = Array.from({ length: 16 }, (_, index) => ({
    id: `row-${index}`,
    height: rowSize,
  }));
  const { list, render } = await mountEndPinnedList(initialRows);

  const beforeScroll = list.getState().scroll;
  const scroller = list.getScrollableNode() as HTMLElement;
  const beforeScrollTop = scroller.scrollTop;

  // Grow by +40 rows (+1600px, >13x drawDistance) without emitting any scroll event.
  const grownRows: Row[] = Array.from({ length: 56 }, (_, index) => ({
    id: `row-${index}`,
    height: rowSize,
  }));
  render(grownRows);

  // Synchronous assertion immediately after replacement so no later scroll can mask a regression.
  const after = list.getState();
  expect(after.endBuffered).toBe(grownRows.length - 1);
  expect(after.startBuffered).toBeLessThanOrEqual(grownRows.length - 3);
  expect(host.querySelector('[data-testid="row-row-55"]')).not.toBeNull();
  // EndPinnedScrollView owns native scrolling; LegendList must not call scrollToEnd() itself.
  expect(after.scroll).toBe(beforeScroll);
  expect(scroller.scrollTop).toBe(beforeScrollTop);
});

it("projects the virtual window to the new end on tail replacement (both shrink and growth) when projectWindowToEnd is true", async () => {
  const rowSize = 40;
  const initialRows: Row[] = Array.from({ length: 56 }, (_, index) => ({
    id: `old-${index}`,
    height: rowSize,
  }));
  const { list, render } = await mountEndPinnedList(initialRows);

  // 1. Tail replacement that shrinks total height below the stale scroll offset (56 -> 40 new IDs).
  const shorterReplacement: Row[] = Array.from({ length: 40 }, (_, index) => ({
    id: `short-${index}`,
    height: rowSize,
  }));
  render(shorterReplacement);

  const afterShrink = list.getState();
  expect(afterShrink.endBuffered).toBe(39);
  expect(afterShrink.startBuffered).toBeLessThanOrEqual(37);
  expect(host.querySelector('[data-testid="row-short-39"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="row-short-38"]')).not.toBeNull();

  // 2. Tail replacement that grows total height well beyond drawDistance (40 -> 80 new IDs).
  const tallerReplacement: Row[] = Array.from({ length: 80 }, (_, index) => ({
    id: `tall-${index}`,
    height: rowSize,
  }));
  render(tallerReplacement);

  const afterGrow = list.getState();
  expect(afterGrow.endBuffered).toBe(79);
  expect(afterGrow.startBuffered).toBeLessThanOrEqual(77);
  expect(host.querySelector('[data-testid="row-tall-79"]')).not.toBeNull();
});

it("keeps the last row mounted when an already-mounted row grows beyond drawDistance with stable data", async () => {
  const rowSize = 40;
  const stableRows: Row[] = Array.from({ length: 16 }, (_, index) => ({
    id: `row-${index}`,
    height: rowSize,
  }));
  const { list } = await mountEndPinnedList(stableRows);

  const beforeScroll = list.getState().scroll;
  const scroller = list.getScrollableNode() as HTMLElement;
  const beforeScrollTop = scroller.scrollTop;

  // Grow row-12 by +600px (>5x drawDistance) without changing the `data` reference or scrolling.
  act(() => {
    growRow("row-12", 640);
  });

  // Wait for LegendList to record the measured height of row-12; no scroll event occurs.
  await expect.poll(() => list.getState().sizeAtIndex(12)).toBe(640);

  const after = list.getState();
  expect(after.scroll).toBe(beforeScroll);
  expect(scroller.scrollTop).toBe(beforeScrollTop);
  expect(after.endBuffered).toBe(stableRows.length - 1);
  expect(host.querySelector('[data-testid="row-row-15"]')).not.toBeNull();
});

it("keeps detached scroll anchored when projectWindowToEnd is false and data grows beyond drawDistance", async () => {
  const rowSize = 40;
  const initialRows: Row[] = Array.from({ length: 20 }, (_, index) => ({
    id: `row-${index}`,
    height: rowSize,
  }));
  const list = mountList("row-5");
  list.render(initialRows);
  await expect.poll(() => list.getState()?.contentLength).toBe(20 * rowSize);
  await list.scrollTo(200);
  const topBefore = list.heldRowTop();

  const grownRows: Row[] = Array.from({ length: 70 }, (_, index) => ({
    id: `row-${index}`,
    height: rowSize,
  }));
  list.render(grownRows);
  await expect.poll(() => list.getState()?.contentLength).toBe(70 * rowSize);

  expect(list.heldRowTop()).toBe(topBefore);
  expect(host.querySelector('[data-testid="row-row-69"]')).toBeNull();
});

let mismatchedReadyCapture: (() => void) | null = null;
let footerReadyCapture: (() => void) | null = null;
let initialFooterLayoutCapture: ((height: number) => void) | null = null;
function handleMismatchedReady() {
  mismatchedReadyCapture?.();
}
function handleFooterReady() {
  footerReadyCapture?.();
}
function handleInitialFooterLayout(event: { nativeEvent: { layout: { height: number } } }) {
  initialFooterLayoutCapture?.(event.nativeEvent.layout.height);
}

function NativeFooterInitial() {
  return <View testID="async-footer" style={rowStyle(0)} onLayout={handleInitialFooterLayout} />;
}
function NativeFooterGrown() {
  return <View testID="async-footer" style={rowStyle(120)} />;
}

function readScrollTop(listRef: React.RefObject<LegendListRef | null>): number {
  const scroller = listRef.current?.getScrollableNode() as HTMLElement | null;
  if (!scroller) {
    throw new Error("Expected LegendList scroll element to be mounted");
  }
  return scroller.scrollTop;
}

it("settles Android initialScrollAtEnd at the true end when observed offset mismatches or a footer grows", async () => {
  const originalOS = Platform.OS;
  (Platform as { OS: string }).OS = "android";
  try {
    const rows: Row[] = Array.from({ length: 10 }, (_, index) => ({
      id: `native-${index}`,
      height: 40,
    }));
    const listRef = React.createRef<LegendListRef>();
    let scrollTopAtReady: number | null = null;
    mismatchedReadyCapture = () => {
      scrollTopAtReady = readScrollTop(listRef);
    };

    // 1. Mismatched native scroll offset (0 vs 300): assert actual DOM scrollTop inside onReady
    // so finishing early with state.scroll set to target while the viewport stays at 0 fails.
    act(() => {
      root.render(
        <LegendList
          ref={listRef}
          data={rows}
          renderItem={renderRow}
          keyExtractor={keyExtractor}
          estimatedListSize={ESTIMATED_LIST_SIZE}
          estimatedItemSize={40}
          alignItemsAtEnd
          initialScrollAtEnd
          onReady={handleMismatchedReady}
          style={LIST_STYLE}
        />,
      );
    });
    const scroller = listRef.current?.getScrollableNode() as HTMLElement;
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));

    await expect.poll(() => scrollTopAtReady).not.toBeNull();
    const expectedRowEnd = rows.length * 40 - VIEWPORT_HEIGHT;
    expect(Math.abs((scrollTopAtReady ?? -1) - expectedRowEnd)).toBeLessThanOrEqual(1);

    // 2. Footer growing after an observed 0 px layout changes the target offset: check the actual
    // DOM scrollTop at reveal (inside onReady), not after post-reveal polling.
    const footerRows: Row[] = Array.from({ length: 10 }, (_, index) => ({
      id: `footer-native-${index}`,
      height: 40,
    }));
    const footerListRef = React.createRef<LegendListRef>();
    const footerHost = document.createElement("div");
    footerHost.style.cssText = `display:flex;flex-direction:column;width:300px;height:${VIEWPORT_HEIGHT}px`;
    document.body.appendChild(footerHost);
    const footerRoot = createRoot(footerHost);
    let initialFooterHeight: number | null = null;
    let footerScrollAtZeroLayout: number | null = null;
    let footerScrollTopAtReady: number | null = null;
    const renderWithFooter = (Footer: React.ComponentType) => {
      act(() => {
        footerRoot.render(
          <LegendList
            ref={footerListRef}
            data={footerRows}
            renderItem={renderRow}
            keyExtractor={keyExtractor}
            estimatedListSize={ESTIMATED_LIST_SIZE}
            estimatedItemSize={40}
            alignItemsAtEnd
            initialScrollAtEnd
            ListFooterComponent={Footer}
            onReady={handleFooterReady}
            style={LIST_STYLE}
          />,
        );
      });
    };
    initialFooterLayoutCapture = (height) => {
      if (height === 0 && initialFooterHeight === null) {
        initialFooterHeight = height;
        footerScrollAtZeroLayout = footerScrollTopAtReady;
        queueMicrotask(() => renderWithFooter(NativeFooterGrown));
      }
    };
    footerReadyCapture = () => {
      footerScrollTopAtReady = readScrollTop(footerListRef);
    };
    try {
      renderWithFooter(NativeFooterInitial);
      await expect.poll(() => initialFooterHeight).toBe(0);
      expect(footerScrollAtZeroLayout).toBeNull();

      await expect.poll(() => footerScrollTopAtReady).not.toBeNull();
      const expectedFooterEnd = footerRows.length * 40 + 120 - VIEWPORT_HEIGHT;
      expect(Math.abs((footerScrollTopAtReady ?? -1) - expectedFooterEnd)).toBeLessThanOrEqual(1);
    } finally {
      act(() => footerRoot.unmount());
      footerHost.remove();
    }
  } finally {
    mismatchedReadyCapture = null;
    footerReadyCapture = null;
    initialFooterLayoutCapture = null;
    (Platform as { OS: string }).OS = originalOS;
  }
});

// Stands in for a native scroll view that takes scroll commands before it has mounted the content
// that could hold them: until `mountContent`, it drops them and reports no content size. It comes to
// rest at `restingOffset` as soon as its content fits, unannounced, as a native initial content
// offset does. A command to the offset it already sits at moves nothing and emits no scroll event.
function createNativeScroller(input: { isContentMounted: boolean; restingOffset: number }) {
  let isContentMounted = input.isContentMounted;
  let offset = 0;
  let isRestingEventPending = false;
  let isResting = false;
  let contentSize: [number, number] = [0, 0];
  let moveTo: ScrollView["scrollTo"] | null = null;
  let reportContentSize: ((width: number, height: number) => void) | undefined;
  const commands: number[] = [];
  const contentHeights: number[] = [];

  const Scroller = forwardRef<ScrollView, ScrollViewProps>(function Scroller(
    { onContentSizeChange, onScroll, ...props },
    ref,
  ) {
    reportContentSize = onContentSizeChange;
    const attach = useCallback(
      (node: ScrollView | null) => {
        if (node) {
          const scrollTo = node.scrollTo.bind(node);
          moveTo = scrollTo;
          node.scrollTo = (to) => {
            const { y } = to as { y: number };
            commands.push(y);
            if (!isContentMounted || y === offset) return;
            offset = y;
            scrollTo(to);
          };
        }
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );
    const handleContentSizeChange = useCallback((width: number, height: number) => {
      contentSize = [width, height];
      contentHeights.push(height);
      if (!isContentMounted) return;
      const fits = height - VIEWPORT_HEIGHT >= input.restingOffset;
      if (!isResting && fits && input.restingOffset > 0) {
        isResting = true;
        isRestingEventPending = true;
        offset = input.restingOffset;
        moveTo?.({ y: offset, animated: false });
      }
      reportContentSize?.(width, height);
    }, []);
    const handleScroll = useCallback(
      (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        if (isRestingEventPending) isRestingEventPending = false;
        else onScroll?.(event);
      },
      [onScroll],
    );
    return (
      <ScrollView
        {...props}
        ref={attach}
        onScroll={handleScroll}
        // Unthrottled, react-native-web drops every event after the first until a timer ends the
        // scroll, and these tests hold timers.
        scrollEventThrottle={1}
        onContentSizeChange={handleContentSizeChange}
      />
    );
  });

  return {
    commands,
    contentHeights,
    renderScrollComponent: (props: ScrollViewProps) => <Scroller {...props} />,
    contentHeight: () => contentSize[1],
    // The browser still owes the event of coming to rest, which would merge with a later move.
    isComingToRest: () => isRestingEventPending,
    mountContent: (overrideHeight?: number) => {
      isContentMounted = true;
      reportContentSize?.(contentSize[0], overrideHeight ?? contentSize[1]);
    },
    reportHeight: (height: number) => {
      reportContentSize?.(contentSize[0], height);
    },
  };
}

const INITIAL_END_ROWS: Row[] = Array.from({ length: 10 }, (_, index) => ({
  id: `late-${index}`,
  height: 40,
}));
const INITIAL_END_CONTENT_HEIGHT = INITIAL_END_ROWS.length * 40;
const INITIAL_END_OFFSET = INITIAL_END_CONTENT_HEIGHT - VIEWPORT_HEIGHT;

function InitialEndList(props: {
  listRef: React.RefObject<LegendListRef | null>;
  data?: Row[];
  estimatedItemSize: number;
  nativeInitialEndPin?: boolean;
  renderScrollComponent?: (props: ScrollViewProps) => React.ReactElement<ScrollViewProps>;
  footer?: React.ReactElement;
  onFooterLayout?: () => void;
  onReady: () => void;
}) {
  const { onFooterLayout, footer: customFooter } = props;
  const footer = useMemo(
    () =>
      customFooter ??
      (onFooterLayout ? <View style={rowStyle(20)} onLayout={onFooterLayout} /> : undefined),
    [customFooter, onFooterLayout],
  );
  return (
    <LegendList
      ref={props.listRef}
      data={props.data ?? INITIAL_END_ROWS}
      renderItem={renderRow}
      keyExtractor={keyExtractor}
      renderScrollComponent={props.renderScrollComponent}
      estimatedListSize={ESTIMATED_LIST_SIZE}
      estimatedItemSize={props.estimatedItemSize}
      initialScrollAtEnd
      nativeInitialEndPin={props.nativeInitialEndPin}
      ListFooterComponent={footer}
      onReady={props.onReady}
      style={LIST_STYLE}
    />
  );
}

async function onPlatform(os: "ios" | "android", run: () => Promise<void>) {
  const originalOS = Platform.OS;
  (Platform as { OS: string }).OS = os;
  // LegendList's fallback checks run on timers; a test that never advances them proves that
  // something else moved the list.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await run();
  } finally {
    vi.useRealTimers();
    (Platform as { OS: string }).OS = originalOS;
  }
}

async function onIos(run: () => Promise<void>) {
  return onPlatform("ios", run);
}

let frameCount = 0;

// react-native-web measures layout from 0 ms timers, so each frame runs those and no later ones.
function browserFrame(requestFrame: typeof requestAnimationFrame = requestAnimationFrame) {
  frameCount += 1;
  return act(async () => {
    await new Promise<void>((resolve) => requestFrame(() => resolve()));
    vi.advanceTimersByTime(0);
  });
}

function areAllRowsMeasured(listRef: React.RefObject<LegendListRef | null>, rows: readonly Row[]) {
  const sizes = listRef.current?.getState().sizes;
  return sizes !== undefined && rows.every((row) => sizes.has(row.id));
}

// Runs frames until the list gets there. The bound only ends a failing run.
async function framesUntil(isDone: () => boolean, frame: () => Promise<void> = browserFrame) {
  for (let count = 0; count < 120 && !isDone(); count += 1) await frame();
  expect(isDone()).toBe(true);
}

function mountInitialEndList(scroller: ReturnType<typeof createNativeScroller>) {
  const listRef = React.createRef<LegendListRef>();
  const ready: number[] = [];
  act(() => {
    root.render(
      createElement(InitialEndList, {
        listRef,
        estimatedItemSize: 20,
        renderScrollComponent: scroller.renderScrollComponent,
        onReady: () => ready.push(readScrollTop(listRef)),
      }),
    );
  });
  // Every row is measured, the view is still and the list has asked for its end.
  const isScrollRequested = () =>
    scroller.contentHeight() === INITIAL_END_CONTENT_HEIGHT &&
    !scroller.isComingToRest() &&
    scroller.commands.at(-1) === INITIAL_END_OFFSET;
  return { ready, isScrollRequested };
}

it("sends a clamped initial end scroll again as soon as native reports the content", async () => {
  await onIos(async () => {
    const scroller = createNativeScroller({ isContentMounted: false, restingOffset: 0 });
    const list = mountInitialEndList(scroller);
    await framesUntil(list.isScrollRequested);
    expect(list.ready).toEqual([]);

    act(() => scroller.mountContent());
    await framesUntil(() => list.ready.length > 0);

    expect(list.ready).toEqual([INITIAL_END_OFFSET]);
  });
});

it("finishes an iOS initial scroll that emits no scroll event after one nudge", async () => {
  await onIos(async () => {
    const scroller = createNativeScroller({
      isContentMounted: true,
      restingOffset: INITIAL_END_OFFSET,
    });
    const list = mountInitialEndList(scroller);
    await framesUntil(list.isScrollRequested);
    expect(list.ready).toEqual([]);
    const requestedCommands = scroller.commands.length;

    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    await framesUntil(() => list.ready.length > 0);

    // One move off the end and one back to it.
    const nudge = scroller.commands.slice(requestedCommands);
    expect(nudge).toHaveLength(2);
    expect(nudge[0]).not.toBe(INITIAL_END_OFFSET);
    expect(nudge[1]).toBe(INITIAL_END_OFFSET);
    expect(list.ready).toEqual([INITIAL_END_OFFSET]);
  });
});

it("settles an initial end one frame after its footer reports", async () => {
  await onIos(async () => {
    const listRef = React.createRef<LegendListRef>();
    const footerFrames: number[] = [];
    const ready: { frame: number; scrollTop: number }[] = [];
    act(() => {
      root.render(
        createElement(InitialEndList, {
          listRef,
          estimatedItemSize: 40,
          onFooterLayout: () => footerFrames.push(frameCount),
          onReady: () => ready.push({ frame: frameCount, scrollTop: readScrollTop(listRef) }),
        }),
      );
    });
    await framesUntil(() => ready.length > 0);

    expect(ready).toEqual([{ frame: footerFrames[0] + 1, scrollTop: INITIAL_END_OFFSET + 20 }]);
  });
});

function mountNativeInitialEndList(options: {
  data?: Row[];
  estimatedItemSize: number;
  restingOffset: number;
  isContentMounted?: boolean;
  footer?: React.ReactElement;
}) {
  const scroller = createNativeScroller({
    isContentMounted: options.isContentMounted ?? false,
    restingOffset: options.restingOffset,
  });
  const listRef = React.createRef<LegendListRef>();
  const ready: number[] = [];
  act(() => {
    root.render(
      createElement(InitialEndList, {
        listRef,
        data: options.data,
        estimatedItemSize: options.estimatedItemSize,
        nativeInitialEndPin: true,
        renderScrollComponent: scroller.renderScrollComponent,
        footer: options.footer,
        onReady: () => ready.push(listRef.current?.getState().scroll ?? -1),
      }),
    );
  });
  return { scroller, listRef, ready };
}

it.each(["android", "ios"] as const)(
  "settles nativeInitialEndPin synchronously on onContentSizeChange with zero scrollTo commands on %s",
  async (os) => {
    await onPlatform(os, async () => {
      const { scroller, ready } = mountNativeInitialEndList({
        estimatedItemSize: 20,
        restingOffset: INITIAL_END_OFFSET,
      });
      await framesUntil(() => scroller.contentHeight() === INITIAL_END_CONTENT_HEIGHT);
      expect(ready).toEqual([]);
      expect(scroller.commands).toEqual([]);

      // Reporting native contentSize settles synchronously without waiting for timers or scrollTo.
      act(() => scroller.mountContent());

      expect(ready).toEqual([INITIAL_END_OFFSET]);
      expect(scroller.commands).toEqual([]);
    });
  },
);

it("settles short nativeInitialEndPin chats at offset 0 with zero scrollTo commands", async () => {
  await onPlatform("android", async () => {
    const shortRows: Row[] = [{ id: "short-0", height: 40 }];
    const { scroller, ready } = mountNativeInitialEndList({
      data: shortRows,
      estimatedItemSize: 40,
      restingOffset: 0,
    });
    await framesUntil(() => scroller.contentHeight() >= 40);
    expect(ready).toEqual([]);
    expect(scroller.commands).toEqual([]);

    act(() => scroller.mountContent());

    expect(ready).toEqual([0]);
    expect(scroller.commands).toEqual([]);
  });
});

it("settles empty nativeInitialEndPin chats cleanly at offset 0 with zero scrollTo commands", async () => {
  await onPlatform("android", async () => {
    const { scroller, ready } = mountNativeInitialEndList({
      data: [],
      estimatedItemSize: 40,
      isContentMounted: true,
      restingOffset: 0,
    });
    await framesUntil(() => ready.length > 0);

    expect(ready).toEqual([0]);
    expect(scroller.commands).toEqual([]);
  });
});

it("settles nativeInitialEndPin at the smaller measured offset when an estimate shrinks", async () => {
  await onPlatform("android", async () => {
    const ESTIMATED_HEIGHT = 80;
    const INITIAL_ESTIMATED_HEIGHT = INITIAL_END_ROWS.length * ESTIMATED_HEIGHT;
    const { scroller, listRef, ready } = mountNativeInitialEndList({
      estimatedItemSize: ESTIMATED_HEIGHT,
      restingOffset: INITIAL_END_OFFSET,
    });
    await framesUntil(
      () =>
        scroller.contentHeights.includes(INITIAL_ESTIMATED_HEIGHT) &&
        areAllRowsMeasured(listRef, INITIAL_END_ROWS),
    );
    expect(ready).toEqual([]);

    // Native reports the stale 800px overestimate; LegendList settles at the shrunk 400px end (300).
    act(() => scroller.mountContent(INITIAL_ESTIMATED_HEIGHT));

    expect(ready).toEqual([INITIAL_END_OFFSET]);
    expect(scroller.commands).toEqual([]);
  });
});

it("waits for a tall footer and updated contentSize before settling nativeInitialEndPin", async () => {
  await onPlatform("android", async () => {
    const FOOTER_HEIGHT = 120;
    const WITH_FOOTER_HEIGHT = INITIAL_END_CONTENT_HEIGHT + FOOTER_HEIGHT;
    const { scroller, ready } = mountNativeInitialEndList({
      estimatedItemSize: 40,
      restingOffset: INITIAL_END_OFFSET + FOOTER_HEIGHT,
      footer: <View style={rowStyle(FOOTER_HEIGHT)} />,
    });
    await framesUntil(() => scroller.contentHeight() === WITH_FOOTER_HEIGHT);
    // Explicitly deliver the stale rows-only height first; readiness must remain pending.
    act(() => scroller.reportHeight(INITIAL_END_CONTENT_HEIGHT));
    expect(ready).toEqual([]);
    expect(scroller.commands).toEqual([]);

    // Once native reports the full height including the tall footer, settle synchronously.
    act(() => scroller.reportHeight(WITH_FOOTER_HEIGHT));
    expect(ready).toEqual([INITIAL_END_OFFSET + FOOTER_HEIGHT]);
    expect(scroller.commands).toEqual([]);
  });
});

it.each(["android", "ios"] as const)(
  "settles nativeInitialEndPin in the footer layout that moves its end target on %s",
  async (os) => {
    await onPlatform(os, async () => {
      const FOOTER_HEIGHT = 60;
      const SHRUNK_FOOTER_HEIGHT = 20;
      const scroller = createNativeScroller({ isContentMounted: false, restingOffset: 0 });
      const listRef = React.createRef<LegendListRef>();
      const ready: number[] = [];
      const footerHeights: number[] = [];
      const recordFooterHeight = (event: LayoutChangeEvent) =>
        footerHeights.push(event.nativeEvent.layout.height);
      const renderWithFooter = (height: number) =>
        act(() => {
          root.render(
            createElement(InitialEndList, {
              listRef,
              estimatedItemSize: 40,
              nativeInitialEndPin: true,
              renderScrollComponent: scroller.renderScrollComponent,
              footer: createElement(View, {
                style: rowStyle(height),
                onLayout: recordFooterHeight,
              }),
              onReady: () => ready.push(listRef.current?.getState().scroll ?? -1),
            }),
          );
        });

      renderWithFooter(FOOTER_HEIGHT);
      await framesUntil(
        () =>
          footerHeights.includes(FOOTER_HEIGHT) && areAllRowsMeasured(listRef, INITIAL_END_ROWS),
      );

      // The list looks at its initial scroll again on an animation frame. Holding its frames from
      // here on leaves only native's reports to settle it.
      const paint = window.requestAnimationFrame.bind(window);
      const paintFrame = () => browserFrame(paint);
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
      });
      await paintFrame();
      await paintFrame();
      expect(ready).toEqual([]);

      // The footer shrinks, and native reports the shorter content before the footer reports.
      renderWithFooter(SHRUNK_FOOTER_HEIGHT);
      act(() => scroller.reportHeight(INITIAL_END_CONTENT_HEIGHT + SHRUNK_FOOTER_HEIGHT));
      expect(ready).toEqual([]);
      await framesUntil(() => footerHeights.includes(SHRUNK_FOOTER_HEIGHT), paintFrame);

      expect(ready).toEqual([INITIAL_END_OFFSET + SHRUNK_FOOTER_HEIGHT]);
      expect(scroller.commands).toEqual([]);
    });
  },
);
