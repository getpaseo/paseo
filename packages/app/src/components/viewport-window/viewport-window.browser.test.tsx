import React, { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, ScrollView, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useViewportWindowHold, ViewportWindow, ViewportWindowCell } from "./index";

const VIEWPORT = { width: 200, height: 200 };
const HIDDEN = { ...VIEWPORT, display: "none" as const };
const ITEM_HEIGHT = 40;
const ITEM_STYLE = { height: ITEM_HEIGHT };
const ITEM_IDS = Array.from({ length: 50 }, (_, index) => index);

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

function Item({ id, held = false }: { id: string; held?: boolean }) {
  useViewportWindowHold(held);
  return (
    <Pressable style={ITEM_STYLE} testID={id}>
      <Text>{id}</Text>
    </Pressable>
  );
}

function List({
  ids = ITEM_IDS,
  hidden = false,
  heldId = null,
  estimatedHeight = ITEM_HEIGHT,
}: {
  ids?: readonly number[];
  hidden?: boolean;
  heldId?: number | null;
  estimatedHeight?: number;
}) {
  const scrollRef = useRef<ScrollView>(null);
  return (
    <View style={hidden ? HIDDEN : VIEWPORT}>
      <ViewportWindow scrollRef={scrollRef}>
        <ScrollView ref={scrollRef} style={VIEWPORT} testID="scroll">
          {ids.map((id) => (
            <ViewportWindowCell key={id} estimatedHeight={estimatedHeight}>
              <Item id={`item-${id}`} held={heldId === id} />
            </ViewportWindowCell>
          ))}
        </ScrollView>
      </ViewportWindow>
    </View>
  );
}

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

describe("ViewportWindow", () => {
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

  it("keeps the focused item mounted until focus leaves it", async () => {
    render(<List />);
    act(() => byId("item-0")!.focus());

    scrollToEnd();
    await expect.poll(() => byId("item-1")).toBeNull();
    expect(byId("item-0")).toBe(document.activeElement);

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
          <ScrollView ref={scrollRef} style={VIEWPORT} testID="scroll">
            <ViewportWindowCell estimatedHeight={ITEM_IDS.length * ITEM_HEIGHT}>
              <Group name="a" heldId={held ? 0 : undefined} />
            </ViewportWindowCell>
            <ViewportWindowCell estimatedHeight={ITEM_IDS.length * ITEM_HEIGHT}>
              <Group name="b" />
            </ViewportWindowCell>
          </ScrollView>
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
