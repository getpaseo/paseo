import React, { act, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ScrollView as ReactNativeScrollView,
  View,
  type FlatList as ReactNativeFlatList,
} from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { afterEach, describe, expect, it } from "vitest";
import { cdp } from "vitest/browser";
import {
  FileExplorerCloseGestureContext,
  useCloseFileExplorerGesture,
  useOpenFileExplorerGesture,
} from "@/mobile-panels/gestures";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { usePanelStore } from "@/stores/panel-store";
import { FlatList, ScrollView } from "./scroll-view.native";
import { ScrollView as WebScrollView } from "./scroll-view.web";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const initialPanelState = usePanelStore.getState();
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let explorerOpens = 0;

function recordExplorerOpen(): void {
  explorerOpens += 1;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  usePanelStore.setState(initialPanelState, true);
  explorerOpens = 0;
});

const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;
const ROW = { height: 120 } as const;
const WIDE_CONTENT = { width: 2000, height: 120 } as const;
const ITEMS = ["one", "two", "three"];
const WIDE_ITEM = { width: 800, height: 120 } as const;

async function mount(node: ReactNode): Promise<void> {
  host = document.createElement("div");
  host.style.cssText = "position: fixed; inset: 0;";
  document.body.appendChild(host);
  const created = createRoot(host);
  root = created;
  await act(async () => created.render(<MobilePanelsProvider>{node}</MobilePanelsProvider>));
}

function byTestID(testID: string): HTMLElement {
  const element = document.querySelector(`[data-testid="${testID}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`${testID} did not render`);
  return element;
}

/** Converts a point in the test frame to the top page, which draws the frame scaled to fit. */
function toPage(x: number, y: number): { x: number; y: number } {
  const frame = window.frameElement?.getBoundingClientRect();
  const scale = frame ? frame.width / window.innerWidth : 1;
  return { x: x * scale, y: y * scale };
}

function horizontalPath(direction: "left" | "right"): [number, number] {
  const width = window.innerWidth;
  return direction === "left" ? [width - 8, 20] : [20, width - 8];
}

/**
 * A drag across the row with real pointer input. A browser does not scroll an overflow container
 * for a mouse drag, so the row reports only what the gesture handlers decide between themselves:
 * the arbitration iOS and Android run for a touch.
 */
async function dragAcross(row: HTMLElement, direction: "left" | "right"): Promise<void> {
  const session = cdp();
  const y = row.getBoundingClientRect().top + 60;
  const [fromX, toX] = horizontalPath(direction);
  const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number) =>
    session.send("Input.dispatchMouseEvent", {
      type,
      ...toPage(x, y),
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
    });
  await mouse("mousePressed", fromX);
  const steps = 12;
  for (let step = 1; step <= steps; step += 1) {
    await mouse("mouseMoved", fromX + ((toX - fromX) * step) / steps);
  }
  await mouse("mouseReleased", toX);
  await new Promise((resolve) => setTimeout(resolve, 100));
}

function ExplorerOpenSurface({ children }: { children: ReactNode }) {
  const gesture = useOpenFileExplorerGesture({ enabled: true, onOpen: recordExplorerOpen });
  return (
    <GestureDetector gesture={gesture} touchAction="pan-y">
      <View style={FILL}>{children}</View>
    </GestureDetector>
  );
}

function ExplorerCloseSurface({ children }: { children: ReactNode }) {
  const { gesture, gestureRef } = useCloseFileExplorerGesture(true);
  return (
    <FileExplorerCloseGestureContext value={gestureRef}>
      <GestureDetector gesture={gesture} touchAction="pan-y">
        <View style={FILL}>{children}</View>
      </GestureDetector>
    </FileExplorerCloseGestureContext>
  );
}

function wideItem() {
  return <View style={WIDE_ITEM} />;
}

const rows = {
  plain: () => <View testID="row" style={ROW} />,
  verticalScrollView: () => (
    <ScrollView testID="row" style={ROW}>
      <View style={WIDE_CONTENT} />
    </ScrollView>
  ),
  horizontalScrollView: () => (
    <ScrollView testID="row" style={ROW} horizontal>
      <View style={WIDE_CONTENT} />
    </ScrollView>
  ),
  horizontalFlatList: () => (
    <FlatList testID="row" style={ROW} horizontal data={ITEMS} renderItem={wideItem} />
  ),
};

describe("native ScrollView and FlatList beside the mobile panels", () => {
  async function swipeToOpenExplorer(row: () => ReactNode): Promise<number> {
    await mount(<ExplorerOpenSurface>{row()}</ExplorerOpenSurface>);
    await dragAcross(byTestID("row"), "left");
    return explorerOpens;
  }

  it("opens a panel from a swipe on content that does not scroll sideways", async () => {
    expect(await swipeToOpenExplorer(rows.plain)).toBe(1);
  });

  it("leaves a sideways swipe on a vertical ScrollView to the panel", async () => {
    expect(await swipeToOpenExplorer(rows.verticalScrollView)).toBe(1);
  });

  it("keeps a sideways swipe on a horizontal ScrollView from opening a panel", async () => {
    expect(await swipeToOpenExplorer(rows.horizontalScrollView)).toBe(0);
  });

  it("keeps a sideways swipe on a horizontal FlatList from opening a panel", async () => {
    expect(await swipeToOpenExplorer(rows.horizontalFlatList)).toBe(0);
  });

  async function swipeToCloseExplorer(row: () => ReactNode): Promise<string> {
    usePanelStore.setState({ mobilePanel: { target: "file-explorer", revision: 1 } });
    await mount(<ExplorerCloseSurface>{row()}</ExplorerCloseSurface>);
    await dragAcross(byTestID("row"), "right");
    return usePanelStore.getState().mobilePanel.target;
  }

  it("closes an open panel from a swipe on content that does not scroll sideways", async () => {
    expect(await swipeToCloseExplorer(rows.plain)).toBe("agent");
  });

  it("keeps a sideways swipe on a horizontal ScrollView from closing the panel it is in", async () => {
    expect(await swipeToCloseExplorer(rows.horizontalScrollView)).toBe("file-explorer");
  });

  it("forwards refs to the React Native scroll view and list", async () => {
    const scrollRef = createRef<ReactNativeScrollView>();
    const listRef = createRef<ReactNativeFlatList<string>>();
    await mount(
      <>
        <ScrollView ref={scrollRef} horizontal>
          <View style={WIDE_CONTENT} />
        </ScrollView>
        <FlatList ref={listRef} horizontal data={ITEMS} renderItem={wideItem} />
      </>,
    );
    expect(typeof scrollRef.current?.scrollTo).toBe("function");
    expect(typeof listRef.current?.scrollToOffset).toBe("function");
  });
});

/** A one-finger swipe with real touch input; the browser scrolls overflow containers for it. */
async function touchSwipeAcross(row: HTMLElement, direction: "left" | "right"): Promise<void> {
  const session = cdp();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const y = row.getBoundingClientRect().top + 60;
  const [fromX, toX] = horizontalPath(direction);
  const touch = (type: "touchStart" | "touchMove", x: number) =>
    session.send("Input.dispatchTouchEvent", { type, touchPoints: [toPage(x, y)] });
  await touch("touchStart", fromX);
  const steps = 12;
  for (let step = 1; step <= steps; step += 1) {
    await touch("touchMove", fromX + ((toX - fromX) * step) / steps);
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await new Promise((resolve) => setTimeout(resolve, 200));
}

describe("web ScrollView beside the mobile panels", () => {
  // The browser scrolls a horizontal overflow container itself and cancels the page's pointer
  // stream, so the plain React Native ScrollView already keeps the swipe on web.
  it("scrolls a horizontal ScrollView under a real touch swipe instead of opening a panel", async () => {
    await mount(
      <ExplorerOpenSurface>
        <WebScrollView testID="row" style={ROW} horizontal>
          <View style={WIDE_CONTENT} />
        </WebScrollView>
      </ExplorerOpenSurface>,
    );
    await touchSwipeAcross(byTestID("row"), "left");

    expect(byTestID("row").scrollLeft).toBeGreaterThan(0);
    expect(explorerOpens).toBe(0);
  });
});
