import React, { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, ScrollView, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import {
  useViewportWindowHold,
  useViewportWindowScrollProps,
  usesViewportWindow,
  ViewportWindow,
  ViewportWindowCell,
} from "./index.gpui";

const VIEWPORT = { width: 200, height: 200 };
const ITEM_HEIGHT = 40;
const ITEM_STYLE = { height: ITEM_HEIGHT };
const ITEM_IDS = Array.from({ length: 60 }, (_, index) => index);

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

function WindowedScroller({
  scrollRef,
  children,
}: {
  scrollRef: React.RefObject<ScrollView | null>;
  children: React.ReactNode;
}) {
  const scrollProps = useViewportWindowScrollProps({});
  return (
    <ScrollView
      ref={scrollRef}
      style={VIEWPORT}
      testID="gpui-scroll"
      scrollEventThrottle={16}
      {...scrollProps}
    >
      {children}
    </ScrollView>
  );
}

function List({
  ids = ITEM_IDS,
  active = true,
  heldId = null,
  estimatedHeight = ITEM_HEIGHT,
}: {
  ids?: readonly number[];
  active?: boolean;
  heldId?: number | null;
  estimatedHeight?: number;
}) {
  const scrollRef = useRef<ScrollView>(null);
  return (
    <RetainedPanelActivity active={active}>
      <View style={VIEWPORT}>
        <ViewportWindow scrollRef={scrollRef}>
          <WindowedScroller scrollRef={scrollRef}>
            {ids.map((id) => (
              <ViewportWindowCell key={id} estimatedHeight={estimatedHeight}>
                <Item id={`gpui-item-${id}`} held={heldId === id} />
              </ViewportWindowCell>
            ))}
          </WindowedScroller>
        </ViewportWindow>
      </View>
    </RetainedPanelActivity>
  );
}

function render(node: React.ReactElement): void {
  act(() => root.render(node));
}

function byId(testId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function mountedItems(): number {
  return container.querySelectorAll('[data-testid^="gpui-item-"]').length;
}

function scroller(): HTMLElement {
  return byId("gpui-scroll")!;
}

function scrollTo(offsetY: number): void {
  act(() => {
    const el = scroller();
    el.scrollTop = offsetY;
    el.dispatchEvent(new Event("scroll"));
  });
}

describe("ViewportWindow (gpui)", () => {
  it("reports usesViewportWindow=true and bounds mounted rows on initial commit", () => {
    expect(usesViewportWindow).toBe(true);
    render(<List />);

    expect(byId("gpui-item-0")).not.toBeNull();
    expect(byId("gpui-item-4")).not.toBeNull();
    expect(byId("gpui-item-40")).toBeNull();
    expect(mountedItems()).toBeLessThan(20);
    expect(scroller().scrollHeight).toBe(ITEM_IDS.length * ITEM_HEIGHT);
  });

  it("mounts incoming rows on scroll and unmounts distant rows", async () => {
    render(<List />);

    scrollTo(scroller().scrollHeight);

    await expect.poll(() => byId("gpui-item-59")).not.toBeNull();
    await expect.poll(() => byId("gpui-item-0")).toBeNull();
  });

  it("keeps held and focused items mounted when scrolled away", async () => {
    render(<List heldId={0} />);
    act(() => byId("gpui-item-1")!.focus());

    scrollTo(scroller().scrollHeight);

    await expect.poll(() => byId("gpui-item-59")).not.toBeNull();
    await expect.poll(() => byId("gpui-item-2")).toBeNull();
    expect(byId("gpui-item-0")).not.toBeNull();
    expect(byId("gpui-item-1")).not.toBeNull();

    render(<List heldId={null} />);
    act(() => byId("gpui-item-59")!.focus());
    await expect.poll(() => byId("gpui-item-0")).toBeNull();
    await expect.poll(() => byId("gpui-item-1")).toBeNull();
  });

  it("mounts an unmounted item that a reorder moves into view", async () => {
    render(<List />);
    expect(byId("gpui-item-59")).toBeNull();

    render(<List ids={[59, ...ITEM_IDS.slice(0, 59)]} />);

    await expect.poll(() => byId("gpui-item-59")).not.toBeNull();
  });

  it("unmounts all cells when the enclosing sidebar becomes inactive and restores on reopen", async () => {
    render(<List active />);
    expect(mountedItems()).toBeGreaterThan(0);

    render(<List active={false} />);
    expect(mountedItems()).toBe(0);

    render(<List active />);
    expect(byId("gpui-item-0")).not.toBeNull();
    expect(byId("gpui-item-40")).toBeNull();
  });

  it("windows nested cells and propagates nested holds to parent cells", async () => {
    function Group({ name, heldId }: { name: string; heldId?: number }) {
      return (
        <View testID={`gpui-group-${name}`}>
          {ITEM_IDS.map((id) => (
            <ViewportWindowCell key={id} estimatedHeight={ITEM_HEIGHT}>
              <Item id={`gpui-item-${name}-${id}`} held={id === heldId} />
            </ViewportWindowCell>
          ))}
        </View>
      );
    }

    function Nested({ held }: { held: boolean }) {
      const scrollRef = useRef<ScrollView>(null);
      return (
        <RetainedPanelActivity active>
          <View style={VIEWPORT}>
            <ViewportWindow scrollRef={scrollRef}>
              <WindowedScroller scrollRef={scrollRef}>
                <ViewportWindowCell estimatedHeight={ITEM_IDS.length * ITEM_HEIGHT}>
                  <Group name="a" heldId={held ? 0 : undefined} />
                </ViewportWindowCell>
                <ViewportWindowCell estimatedHeight={ITEM_IDS.length * ITEM_HEIGHT}>
                  <Group name="b" />
                </ViewportWindowCell>
              </WindowedScroller>
            </ViewportWindow>
          </View>
        </RetainedPanelActivity>
      );
    }

    render(<Nested held />);
    expect(byId("gpui-item-a-0")).not.toBeNull();
    expect(byId("gpui-item-a-50")).toBeNull();
    expect(byId("gpui-group-b")).toBeNull();

    scrollTo(scroller().scrollHeight);
    await expect.poll(() => byId("gpui-item-b-59")).not.toBeNull();
    await expect.poll(() => byId("gpui-item-a-1")).toBeNull();
    expect(byId("gpui-item-a-0")).not.toBeNull();

    render(<Nested held={false} />);
    await expect.poll(() => byId("gpui-group-a")).toBeNull();
  });
});
