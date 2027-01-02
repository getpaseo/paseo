import React, { act, createRef, useCallback, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type LayoutChangeEvent, Pressable, ScrollView, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { layoutDelivery, nextFrames } from "@/test/resize";
import * as gpuiHost from "./index.gpui";
import * as webHost from "./index.web";

const VIEWPORT = { width: 200, height: 200 };
const RESIZABLE_VIEWPORT = { height: VIEWPORT.height };
const HIDDEN = { ...VIEWPORT, display: "none" as const };
const ITEM_HEIGHT = 40;
const ITEM_STYLE = { height: ITEM_HEIGHT, flexDirection: "row" as const };
const PRIMARY_BUTTON_STYLE = { flex: 1 };
const SECONDARY_BUTTON_STYLE = { width: 20 };
const LEADING_STYLES: Record<number, { height: number }> = {
  0: { height: 0 },
  700: { height: 700 },
};
const ESTIMATE_ITEM_0_20 = (id: number) => (id === 0 ? 20 : ITEM_HEIGHT);
const ESTIMATE_ITEM_0_50 = (id: number) => (id === 0 ? 50 : ITEM_HEIGHT);
const ESTIMATE_ITEM_0_10 = (id: number) => (id === 0 ? 10 : ITEM_HEIGHT);
const ITEM_IDS = Array.from({ length: 50 }, (_, index) => index);

type ViewportWindowHost = typeof webHost;

const HOSTS: ReadonlyArray<{ name: string; host: ViewportWindowHost }> = [
  { name: "web", host: webHost },
  { name: "gpui", host: gpuiHost },
];

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(node: React.ReactElement): void {
  act(() => root.render(node));
}

function byId(testId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function mountedItems(): number {
  return container.querySelectorAll('[data-testid^="item-"]').length;
}

function scroller(): HTMLElement {
  return byId("scroll")!;
}

function scrollToEnd(): void {
  act(() => {
    scroller().scrollTop = scroller().scrollHeight;
  });
}

describe.each(HOSTS)("ViewportWindow ($name)", ({ host }) => {
  const { ViewportWindow, ViewportWindowCell, useViewportWindowHold } = host;

  function Item({ id, held = false }: { id: string; held?: boolean }) {
    useViewportWindowHold(held);
    return (
      <View style={ITEM_STYLE}>
        <Pressable style={PRIMARY_BUTTON_STYLE} testID={id}>
          <Text>{id}</Text>
        </Pressable>
        <Pressable style={SECONDARY_BUTTON_STYLE} testID={`${id}-secondary`}>
          <Text>x</Text>
        </Pressable>
      </View>
    );
  }

  function List({
    ids = ITEM_IDS,
    hidden = false,
    heldId = null,
    estimatedHeight = ITEM_HEIGHT,
    estimateForId,
    leadingHeight = 0,
  }: {
    ids?: readonly number[];
    hidden?: boolean;
    heldId?: number | null;
    estimatedHeight?: number;
    estimateForId?: (id: number) => number;
    leadingHeight?: number;
  }) {
    const scrollRef = useRef<ScrollView>(null);
    return (
      <View style={hidden ? HIDDEN : VIEWPORT}>
        <ViewportWindow scrollRef={scrollRef}>
          {({ scrollProps, onContentLayout }) => (
            <ScrollView ref={scrollRef} style={VIEWPORT} testID="scroll" {...scrollProps}>
              <View
                onLayout={onContentLayout}
                style={LEADING_STYLES[leadingHeight]}
                testID="leading"
              />
              <View onLayout={onContentLayout} testID="rows">
                {ids.map((id) => (
                  <ViewportWindowCell
                    key={id}
                    estimatedHeight={estimateForId ? estimateForId(id) : estimatedHeight}
                  >
                    <Item id={`item-${id}`} held={heldId === id} />
                  </ViewportWindowCell>
                ))}
              </View>
            </ScrollView>
          )}
        </ViewportWindow>
      </View>
    );
  }

  it("mounts what is near the viewport in the first commit and leaves the rest as space", () => {
    render(<List />);

    expect(byId("item-0")).not.toBeNull();
    expect(byId("item-4")).not.toBeNull();
    expect(byId("item-30")).toBeNull();
    expect(scroller().scrollHeight).toBe(ITEM_IDS.length * ITEM_HEIGHT);
  });

  it("mounts items as they scroll in and unmounts the ones left behind", async () => {
    render(<List />);

    scrollToEnd();

    await expect.poll(() => byId("item-49")).not.toBeNull();
    await expect.poll(() => byId("item-0")).toBeNull();
  });

  it("keeps an item's real height after unmounting it", async () => {
    render(<List estimatedHeight={10} />);
    await expect.poll(() => mountedItems()).toBeLessThan(ITEM_IDS.length);
    const estimated = ITEM_IDS.length * 10;
    expect(scroller().scrollHeight).toBeGreaterThan(estimated);

    act(() => {
      scroller().scrollTop = 5 * ITEM_HEIGHT;
    });
    const topOfItemTen = () => byId("item-10")!.getBoundingClientRect().top + scroller().scrollTop;
    await expect.poll(() => byId("item-10")).not.toBeNull();
    const before = topOfItemTen();

    scrollToEnd();
    await expect.poll(() => byId("item-0")).toBeNull();
    act(() => {
      scroller().scrollTop = 11 * ITEM_HEIGHT;
    });
    await expect.poll(() => byId("item-10")).not.toBeNull();
    expect(topOfItemTen()).toBe(before);
  });

  it("updates an offscreen cell's placeholder height by the estimate delta when estimatedHeight changes", async () => {
    // Item 0 mounts with real height 40 while its estimate is 20 -> measured = { height: 40, estimate: 20 }.
    render(<List estimateForId={ESTIMATE_ITEM_0_20} />);
    expect(byId("item-0")).not.toBeNull();

    // Scroll far away so item-0 unmounts and becomes a 40px placeholder.
    scrollToEnd();
    await expect.poll(() => byId("item-0")).toBeNull();
    const cellZero = byId("rows")!.children[0] as HTMLElement;
    expect(cellZero.getBoundingClientRect().height).toBe(40);

    // Grow item-0's estimate by +30 while offscreen -> placeholder becomes 40 + (50 - 20) = 70.
    render(<List estimateForId={ESTIMATE_ITEM_0_50} />);
    expect(byId("item-0")).toBeNull();
    expect(cellZero.getBoundingClientRect().height).toBe(70);

    // Shrink item-0's estimate to 10 while still offscreen -> placeholder becomes 40 + (10 - 20) = 30.
    render(<List estimateForId={ESTIMATE_ITEM_0_10} />);
    expect(byId("item-0")).toBeNull();
    expect(cellZero.getBoundingClientRect().height).toBe(30);
  });

  it("re-measures cells when leading content above the rows grows or shrinks", async () => {
    render(<List leadingHeight={700} />);
    expect(byId("item-0")).toBeNull();

    // Shrinking the leading block pulls item-0 into the viewport without scrolling.
    render(<List leadingHeight={0} />);
    await expect.poll(() => byId("item-0")).not.toBeNull();

    // Growing the leading block pushes item-0 back past the overscan window.
    render(<List leadingHeight={700} />);
    await expect.poll(() => byId("item-0")).toBeNull();
  });

  it("mounts an unmounted item that a reorder moves into view", async () => {
    render(<List />);
    expect(byId("item-49")).toBeNull();

    render(<List ids={[49, ...ITEM_IDS.slice(0, 49)]} />);

    await expect.poll(() => byId("item-49")).not.toBeNull();
  });

  it("unmounts everything while the container is hidden and restores the same place", async () => {
    render(<List />);
    act(() => {
      scroller().scrollTop = 20 * ITEM_HEIGHT;
    });
    await expect.poll(() => byId("item-21")).not.toBeNull();

    render(<List hidden />);
    await expect.poll(mountedItems).toBe(0);

    render(<List />);
    await expect.poll(() => byId("item-21")).not.toBeNull();
    expect(scroller().scrollTop).toBe(20 * ITEM_HEIGHT);
  });

  it("keeps the focused item mounted across internal focus moves until focus leaves it", async () => {
    render(<List />);
    act(() => byId("item-0")!.focus());

    scrollToEnd();
    await expect.poll(() => byId("item-1")).toBeNull();
    expect(byId("item-0")).toBe(document.activeElement);

    // Moving focus to another control inside the same offscreen cell keeps it mounted.
    act(() => byId("item-0-secondary")!.focus());
    await expect.poll(() => byId("item-49")).not.toBeNull();
    expect(byId("item-0-secondary")).toBe(document.activeElement);

    act(() => byId("item-49")!.focus());
    await expect.poll(() => byId("item-0")).toBeNull();
  });

  it("keeps a held item mounted until its hold ends", async () => {
    render(<List heldId={0} />);

    scrollToEnd();
    await expect.poll(() => byId("item-1")).toBeNull();
    expect(byId("item-0")).not.toBeNull();

    render(<List />);
    await expect.poll(() => byId("item-0")).toBeNull();
  });

  it("windows nested cells, and a nested hold keeps the cell around it", async () => {
    function Group({ name, heldId }: { name: string; heldId?: number }) {
      return (
        <View testID={`group-${name}`}>
          {ITEM_IDS.map((id) => (
            <ViewportWindowCell key={id} estimatedHeight={ITEM_HEIGHT}>
              <Item id={`item-${name}-${id}`} held={id === heldId} />
            </ViewportWindowCell>
          ))}
        </View>
      );
    }
    function Nested({ held }: { held: boolean }) {
      const scrollRef = useRef<ScrollView>(null);
      return (
        <ViewportWindow scrollRef={scrollRef}>
          {({ scrollProps }) => (
            <ScrollView ref={scrollRef} style={VIEWPORT} testID="scroll" {...scrollProps}>
              <ViewportWindowCell estimatedHeight={ITEM_IDS.length * ITEM_HEIGHT}>
                <Group name="a" heldId={held ? 0 : undefined} />
              </ViewportWindowCell>
              <ViewportWindowCell estimatedHeight={ITEM_IDS.length * ITEM_HEIGHT}>
                <Group name="b" />
              </ViewportWindowCell>
            </ScrollView>
          )}
        </ViewportWindow>
      );
    }
    render(<Nested held />);
    expect(byId("item-a-0")).not.toBeNull();
    expect(byId("item-a-40")).toBeNull();
    expect(byId("group-b")).toBeNull();

    scrollToEnd();
    await expect.poll(() => byId("item-b-49")).not.toBeNull();
    await expect.poll(() => byId("item-a-1")).toBeNull();
    expect(byId("item-a-0")).not.toBeNull();

    render(<Nested held={false} />);
    await expect.poll(() => byId("group-a")).toBeNull();
  });

  it("keeps contents mounted outside a window", () => {
    render(
      <ViewportWindowCell estimatedHeight={ITEM_HEIGHT}>
        <Item id="item-alone" held />
      </ViewportWindowCell>,
    );
    expect(byId("item-alone")).not.toBeNull();
  });
});

describe("ViewportWindow (gpui retained panel activity)", () => {
  function RetainedList({ active, heldId = null }: { active: boolean; heldId?: number | null }) {
    const scrollRef = useRef<ScrollView>(null);
    return (
      <RetainedPanelActivity active={active}>
        <View style={VIEWPORT}>
          <gpuiHost.ViewportWindow scrollRef={scrollRef}>
            {({ scrollProps }) => (
              <ScrollView ref={scrollRef} style={VIEWPORT} testID="scroll" {...scrollProps}>
                {ITEM_IDS.map((id) => (
                  <gpuiHost.ViewportWindowCell key={id} estimatedHeight={ITEM_HEIGHT}>
                    <RetainedItem id={`item-${id}`} held={heldId === id} />
                  </gpuiHost.ViewportWindowCell>
                ))}
              </ScrollView>
            )}
          </gpuiHost.ViewportWindow>
        </View>
      </RetainedPanelActivity>
    );
  }

  function RetainedItem({ id, held }: { id: string; held: boolean }) {
    gpuiHost.useViewportWindowHold(held);
    return (
      <Pressable style={ITEM_STYLE} testID={id}>
        <Text>{id}</Text>
      </Pressable>
    );
  }

  it("unmounts non-held cells when the retained panel goes inactive and restores them when active", async () => {
    render(<RetainedList active heldId={0} />);
    act(() => {
      scroller().scrollTop = 20 * ITEM_HEIGHT;
    });
    await expect.poll(() => byId("item-21")).not.toBeNull();
    expect(byId("item-0")).not.toBeNull();

    render(<RetainedList active={false} heldId={0} />);
    expect(byId("item-21")).toBeNull();
    expect(byId("item-0")).not.toBeNull();

    render(<RetainedList active heldId={0} />);
    expect(byId("item-21")).not.toBeNull();
    expect(scroller().scrollTop).toBe(20 * ITEM_HEIGHT);
  });

  it("skips measurement passes on width-only content region layouts through onContentLayout", async () => {
    let leadingLayoutEvents = 0;
    let rowsLayoutEvents = 0;
    let updateLeadingHeight: ((next: number) => void) | null = null;
    const scrollRef = createRef<ScrollView>();

    function ResizableContent({
      scrollProps,
      onContentLayout,
    }: {
      scrollProps: React.ComponentProps<typeof ScrollView>;
      onContentLayout: (event?: LayoutChangeEvent) => void;
    }) {
      // Keep leadingHeight inside the child and balance it with a trailing spacer so changing it
      // keeps ViewportWindow un-rerendered and total content height unchanged; only onContentLayout
      // can move item-0 out of reach.
      const [leadingHeight, setLeadingHeight] = useState(0);
      updateLeadingHeight = setLeadingHeight;
      const trailingHeight = 700 - leadingHeight;

      const handleLeadingLayout = useCallback(
        (event: LayoutChangeEvent) => {
          leadingLayoutEvents += 1;
          onContentLayout(event);
        },
        [onContentLayout],
      );
      const handleRowsLayout = useCallback(
        (event: LayoutChangeEvent) => {
          rowsLayoutEvents += 1;
          onContentLayout(event);
        },
        [onContentLayout],
      );
      return (
        <ScrollView ref={scrollRef} style={RESIZABLE_VIEWPORT} testID="scroll" {...scrollProps}>
          <View
            onLayout={handleLeadingLayout}
            style={LEADING_STYLES[leadingHeight]}
            testID="leading"
          />
          <View onLayout={handleRowsLayout} testID="rows">
            {ITEM_IDS.map((id) => (
              <gpuiHost.ViewportWindowCell key={id} estimatedHeight={ITEM_HEIGHT}>
                <RetainedItem id={`item-${id}`} held={false} />
              </gpuiHost.ViewportWindowCell>
            ))}
          </View>
          <View style={LEADING_STYLES[trailingHeight]} testID="trailing" />
        </ScrollView>
      );
    }

    function ResizableList() {
      const renderContent = useCallback(
        ({
          scrollProps,
          onContentLayout,
        }: Parameters<React.ComponentProps<typeof gpuiHost.ViewportWindow>["children"]>[0]) => (
          <ResizableContent scrollProps={scrollProps} onContentLayout={onContentLayout} />
        ),
        [],
      );
      return (
        <gpuiHost.ViewportWindow scrollRef={scrollRef}>{renderContent}</gpuiHost.ViewportWindow>
      );
    }

    container.style.width = "200px";
    render(<ResizableList />);
    // Wait for react-native-web's initial ResizeObserver -> UIManager.measure onLayout batch to
    // populate regionLayouts, content height, and cell heights, then flush the single animation
    // frame those initial layouts schedule before spying on width-only resizes.
    await layoutDelivery(
      container,
      (entry) => Math.round(entry.borderBoxSize[0].inlineSize) === 200,
    );
    expect(leadingLayoutEvents).toBeGreaterThan(0);
    expect(rowsLayoutEvents).toBeGreaterThan(0);
    await nextFrames(1);
    expect(byId("item-0")).not.toBeNull();

    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    try {
      leadingLayoutEvents = 0;
      rowsLayoutEvents = 0;
      rafSpy.mockClear();

      for (const width of [240, 280, 320]) {
        const delivered = layoutDelivery(
          container,
          (entry) => Math.round(entry.borderBoxSize[0].inlineSize) === width,
        );
        container.style.width = `${width}px`;
        await delivered;
      }

      expect(leadingLayoutEvents).toBeGreaterThan(0);
      expect(rowsLayoutEvents).toBeGreaterThan(0);
      expect(rafSpy).not.toHaveBeenCalled();

      // Growing leading while shrinking the trailing spacer keeps parent commits and total content
      // height unchanged, so item-0 unmounts only when onContentLayout schedules a measurement pass.
      act(() => updateLeadingHeight?.(700));
      await expect.poll(() => byId("item-0")).toBeNull();
      expect(rafSpy).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
    }
  });
});
