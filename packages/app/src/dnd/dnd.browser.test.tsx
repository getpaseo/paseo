import React, { act, memo, useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Pressable, ScrollView, StyleSheet as RNStyleSheet, Text, View } from "react-native";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cdp } from "vitest/browser";
import {
  Draggable,
  DragHandle,
  DragProvider,
  DropZone,
  useDragScrollContainer,
  type DragPayload,
} from "./index";
import { measureViewNode } from "./internal/components";
import { WEB_TOUCH_HOLD_MS } from "./internal/driver/controllers";
import {
  DRAG_ACTIVATION_STEP_PX,
  dragElementTo,
  elementCenter,
  firePointer,
  startPointerDrag,
} from "./testing";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const FILE: Extract<DragPayload, { kind: "workspace-file" }> = {
  kind: "workspace-file",
  serverId: "s1",
  workspaceId: "w1",
  path: "src/app.ts",
  selection: { kind: "whole_file" },
};
const TAB = { kind: "workspace-tab", paneId: "p1", tabId: "t1" } as const;
const ACCEPTS_FILE = ["workspace-file"] as const;
const ACCEPTS_TAB = ["workspace-tab"] as const;
const isTabPayload = (p: DragPayload): p is Extract<DragPayload, { kind: "workspace-tab" }> =>
  p.kind === "workspace-tab";
const events: string[] = [];
let previewRenders = 0;
let siblingRenders = 0;
let hoverMoveCount = 0;
let pressableRowPresses = 0;
let pressableRowDrops = 0;
const onPressableRowPress = () => void (pressableRowPresses += 1);
const onPressableRowDrop = () => void (pressableRowDrops += 1);

const Preview = ({ path }: { path: string }) => (
  (previewRenders += 1), (<Text testID="preview">{path}</Text>)
);
const Sibling = memo(() => ((siblingRenders += 1), (<View />)));
const renderPreview = (p: typeof FILE) => <Preview path={p.path} />;
const onFileDrop = (c: { payload: typeof FILE }) => void events.push(`file:${c.payload.path}`);
const [onOuter, onInner, onSplit, onOff] = ["outer", "inner", "split", "off"].map(
  (tag) => () => void events.push(tag),
);

const s = RNStyleSheet.create({
  stage: { position: "relative", width: 600, height: 400 },
  fill: { flex: 1 },
  src: { position: "absolute", left: 20, top: 20, width: 100, height: 40 },
  src2: { position: "absolute", left: 20, top: 80, width: 100, height: 40 },
  handle: { width: 32, height: 32 },
  target: { position: "absolute", left: 200, top: 20, width: 160, height: 120 },
  inner: { position: "absolute", left: 20, top: 20, width: 80, height: 60 },
  scroller: { position: "absolute", left: 200, top: 180, width: 160, height: 80 },
  spacer: { height: 140 },
  row: { width: 140, height: 40 },
  list: { width: 200, height: 200, flexGrow: 0 },
  listContent: { height: 800 },
});

function Scrolled() {
  const scrollRef = useRef<ScrollView>(null);
  const { scrollProps, ScrollScope } = useDragScrollContainer({ scrollRef, axis: "vertical" });
  return (
    <ScrollView ref={scrollRef} {...scrollProps} style={s.scroller}>
      <ScrollScope>
        <View style={s.spacer} />
        <DropZone id="off" accepts={ACCEPTS_TAB} onDrop={onOff} style={s.row} testID="off">
          <Text>Off</Text>
        </DropZone>
      </ScrollScope>
    </ScrollView>
  );
}

function StatefulTarget() {
  const [pt, setPt] = useState<{ x: number; y: number; n: number } | null>(null);
  const onMove = useCallback(
    (c: { localPoint: { x: number; y: number } }) => {
      hoverMoveCount += 1;
      setPt({ x: Math.round(c.localPoint.x), y: Math.round(c.localPoint.y), n: (pt?.n ?? 0) + 1 });
    },
    [pt],
  );
  return (
    <DropZone
      id="outer"
      accepts={ACCEPTS_FILE}
      onMove={onMove}
      onDrop={onFileDrop}
      style={s.target}
      testID="drop"
    >
      {({ isOver, canDrop }) => (
        <View>
          <Text testID="status">{`${canDrop}:${isOver}:${pt ? `${pt.x},${pt.y}` : "none"}`}</Text>
          <DropZone id="outer-tab" accepts={ACCEPTS_TAB} onDrop={onOuter} style={s.inner}>
            <DropZone
              id="inner-tab"
              accepts={isTabPayload}
              onDrop={onInner}
              style={s.inner}
              testID="inner"
            >
              <Text>In</Text>
            </DropZone>
          </DropZone>
        </View>
      )}
    </DropZone>
  );
}

function Scene() {
  const [draggingTab, setDraggingTab] = useState(false);
  const onTabStart = useCallback(() => setDraggingTab(true), []);
  const onTabEnd = useCallback(() => setDraggingTab(false), []);
  return (
    <PortalProvider shouldAddRootHost={false}>
      <DragProvider>
        <Sibling />
        <View style={s.stage}>
          <Draggable id="f" payload={FILE} handleOnly renderPreview={renderPreview} style={s.src}>
            {({ isDragging }) => (
              <View testID="body">
                <DragHandle accessibilityLabel="Drag file" style={s.handle} testID="grip">
                  <Text>{isDragging ? "dragging" : "idle"}</Text>
                </DragHandle>
              </View>
            )}
          </Draggable>
          <Draggable
            id="t"
            payload={TAB}
            onDragStart={onTabStart}
            onDragEnd={onTabEnd}
            style={s.src2}
            testID="tab"
          >
            <Text>Tab</Text>
          </Draggable>
          <StatefulTarget />
          {draggingTab && (
            <DropZone
              id="split"
              accepts={ACCEPTS_TAB}
              priority={5}
              onDrop={onSplit}
              style={s.inner}
              testID="split"
            >
              <Text>Split</Text>
            </DropZone>
          )}
          <Scrolled />
        </View>
        <PortalHost name="root" />
      </DragProvider>
    </PortalProvider>
  );
}

const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
afterEach(() => {
  act(() => root.render(null));
  events.length =
    previewRenders =
    siblingRenders =
    hoverMoveCount =
    pressableRowPresses =
    pressableRowDrops =
      0;
});

const byId = (id: string) => {
  const el = document.querySelector(`[data-testid="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing data-testid="${id}"`);
  return el;
};

function ScrollingListScene() {
  return (
    <PortalProvider shouldAddRootHost={false}>
      <DragProvider>
        <ScrollView style={s.list} contentContainerStyle={s.listContent} testID="list">
          <View style={s.spacer} />
          <Draggable
            id="f"
            payload={FILE}
            renderPreview={renderPreview}
            style={s.row}
            testID="list-row"
          >
            <Text>Row</Text>
          </Draggable>
        </ScrollView>
        <PortalHost name="root" />
      </DragProvider>
    </PortalProvider>
  );
}

/** CDP reports points in the top page; the test runs in a scaled frame inside it. */
function toTopPage(x: number, y: number): { x: number; y: number } {
  const frame = window.frameElement?.getBoundingClientRect();
  if (!frame) return { x, y };
  const scale = frame.width / window.innerWidth;
  return { x: frame.left + x * scale, y: frame.top + y * scale };
}

/** Real touch input, so the browser decides for itself whether the finger scrolls the list. */
async function slideUpFrom(row: HTMLElement, holdMs: number): Promise<void> {
  const session = cdp();
  const from = elementCenter(row);
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const touch = (type: "touchStart" | "touchMove", dy: number) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: [toTopPage(from.x, from.y + dy)],
    });
  await touch("touchStart", 0);
  await wait(holdMs);
  for (let step = 1; step <= 6; step += 1) {
    await touch("touchMove", step * -20);
    await wait(16);
  }
}

async function liftFinger(): Promise<void> {
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
}

function wait(ms: number): Promise<void> {
  return act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

describe("a draggable row in a scrolling list, under a real finger", () => {
  afterEach(liftFinger);

  it("drags the held row in the direction the list scrolls, and the list stays put", async () => {
    act(() => root.render(<ScrollingListScene />));
    await slideUpFrom(byId("list-row"), WEB_TOUCH_HOLD_MS + 70);
    expect(byId("preview").textContent).toBe(FILE.path);
    expect(byId("list").scrollTop).toBe(0);
  });

  it("can still take the finger from the browser after the hold", async () => {
    act(() => root.render(<ScrollingListScene />));
    // Chrome on Android decides when the finger lands whether the page may stop it from scrolling,
    // and says so here. Listeners added later in the hold are too late.
    let pageMayTakeTouch: boolean | null = null;
    const onTouchStart = (event: Event) => void (pageMayTakeTouch = event.cancelable);
    window.addEventListener("touchstart", onTouchStart, { once: true, passive: true });
    await slideUpFrom(byId("list-row"), 0);
    expect(pageMayTakeTouch).toBe(true);
  });

  it("scrolls the list when the finger swipes without holding", async () => {
    act(() => root.render(<ScrollingListScene />));
    await slideUpFrom(byId("list-row"), 0);
    await expect.poll(() => byId("list").scrollTop).toBeGreaterThan(50);
    expect(document.querySelector('[data-testid="preview"]')).toBeNull();
  });
});

describe("@/dnd browser components", () => {
  it("supports DragHandle, 0 preview/provider re-renders across 25 moves, stateful onMove without looping, Context depth, mid-drag mount, ScrollScope clip, and Escape", async () => {
    act(() => root.render(<Scene />));
    dragElementTo(byId("body"), { x: 100, y: 40 }, 1);
    expect(previewRenders).toBe(0);
    const grip = byId("grip");
    expect([grip.getAttribute("role"), grip.getAttribute("aria-label")]).toEqual([
      "button",
      "Drag file",
    ]);
    const gPt = startPointerDrag(grip, 2);
    const tPt = elementCenter(byId("drop"));
    expect(document.querySelector('#overlay-root [data-testid="preview"]')).not.toBeNull();
    act(() => {
      for (let i = 1; i <= 25; i += 1) {
        const k = i / 25;
        firePointer(
          window,
          "pointermove",
          gPt.x + DRAG_ACTIVATION_STEP_PX + (tPt.x - gPt.x - DRAG_ACTIVATION_STEP_PX) * k,
          gPt.y + (tPt.y - gPt.y) * k,
          2,
        );
      }
    });
    expect(byId("status").textContent).toBe("true:true:80,60");
    expect(hoverMoveCount).toBeLessThanOrEqual(25);
    const previewRect = () => byId("dnd-overlay-preview").getBoundingClientRect();
    await expect.poll(() => Math.round(previewRect().left)).toBe(Math.round(tPt.x));
    expect([Math.round(previewRect().top), previewRenders, siblingRenders]).toEqual([
      Math.round(tPt.y),
      1,
      1,
    ]);
    act(() => firePointer(window, "pointerup", tPt.x, tPt.y, 2));

    const tab = byId("tab");
    dragElementTo(tab, elementCenter(byId("inner")), 3);
    startPointerDrag(tab, 4);
    const splitPt = elementCenter(byId("split"));
    act(() => {
      firePointer(window, "pointermove", splitPt.x, splitPt.y, 4);
      firePointer(window, "pointerup", splitPt.x, splitPt.y, 4);
    });
    dragElementTo(tab, elementCenter(byId("off")), 5);
    expect(events).toEqual([`file:${FILE.path}`, "inner", "split"]);

    startPointerDrag(tab, 6);
    expect(document.querySelector('[data-testid="split"]')).not.toBeNull();
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[data-testid="split"]')).toBeNull();
  });

  it("suppresses the trailing synthetic click after drop or Escape cancel without blocking normal or keyboard clicks", () => {
    function PressableRowScene() {
      return (
        <PortalProvider shouldAddRootHost={false}>
          <DragProvider>
            <View style={s.stage}>
              <Pressable onPress={onPressableRowPress} style={s.src} testID="row-press">
                <Draggable id="row-drag" payload={FILE} style={s.fill} testID="row-drag">
                  <Text>Row</Text>
                </Draggable>
              </Pressable>
              <DropZone
                id="row-drop"
                accepts={ACCEPTS_FILE}
                onDrop={onPressableRowDrop}
                style={s.target}
                testID="row-drop"
              >
                <Text>Drop</Text>
              </DropZone>
            </View>
            <PortalHost name="root" />
          </DragProvider>
        </PortalProvider>
      );
    }

    act(() => root.render(<PressableRowScene />));
    const dragEl = byId("row-drag");
    const dropPt = elementCenter(byId("row-drop"));

    // Normal click (<6px move) fires onPress.
    const startPt = elementCenter(dragEl);
    act(() => {
      firePointer(dragEl, "pointerdown", startPt.x, startPt.y, 10);
      firePointer(window, "pointerup", startPt.x + 2, startPt.y, 10);
      dragEl.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    expect(pressableRowPresses).toBe(1);

    // Active drag suppresses the trailing browser click synthesized after pointerup.
    dragElementTo(dragEl, dropPt, 11);
    act(() => {
      dragEl.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    expect(pressableRowDrops).toBe(1);
    expect(pressableRowPresses).toBe(1);

    // Escape mid-drag keeps click suppression armed across drained timers until pointerup.
    vi.useFakeTimers();
    try {
      startPointerDrag(dragEl, 12);
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      vi.advanceTimersByTime(60_000);
      act(() => {
        firePointer(window, "pointerup", startPt.x + 12, startPt.y, 12);
        dragEl.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
        );
      });
      expect(pressableRowPresses).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    // pointercancel never swallows a subsequent keyboard click (detail === 0).
    startPointerDrag(dragEl, 13);
    act(() => {
      firePointer(window, "pointercancel", startPt.x + 12, startPt.y, 13);
      dragEl.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }));
    });
    expect(pressableRowPresses).toBe(2);

    // Next real pointer click still fires onPress.
    act(() => {
      firePointer(dragEl, "pointerdown", startPt.x, startPt.y, 14);
      firePointer(window, "pointerup", startPt.x, startPt.y, 14);
      dragEl.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    expect(pressableRowPresses).toBe(3);

    // Bubbling lostpointercapture from a child (e.g. an ancestor RNGH GestureDetector capturing
    // event.target on pointerdown before Draggable takes capture) must not cancel the drag,
    // while lostpointercapture on Draggable itself still cancels.
    const childEl = dragEl.firstElementChild;
    if (!(childEl instanceof HTMLElement)) throw new Error("Missing child element inside dragEl");
    startPointerDrag(dragEl, 15);
    act(() => {
      childEl.dispatchEvent(
        new PointerEvent("lostpointercapture", {
          bubbles: true,
          pointerId: 15,
          pointerType: "mouse",
        }),
      );
      firePointer(window, "pointermove", dropPt.x, dropPt.y, 15);
      firePointer(window, "pointerup", dropPt.x, dropPt.y, 15);
    });
    expect(pressableRowDrops).toBe(2);

    startPointerDrag(dragEl, 16);
    act(() => {
      dragEl.dispatchEvent(
        new PointerEvent("lostpointercapture", {
          bubbles: true,
          pointerId: 16,
          pointerType: "mouse",
        }),
      );
      firePointer(window, "pointermove", dropPt.x, dropPt.y, 16);
      firePointer(window, "pointerup", dropPt.x, dropPt.y, 16);
    });
    expect(pressableRowDrops).toBe(2);
  });

  it("measureViewNode prefers measureInWindow on native Fabric hosts and getBoundingClientRect on web", () => {
    const dualNode = {
      getBoundingClientRect: () => ({ left: 16, top: 99, width: 280, height: 2520 }),
      measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) =>
        cb(16, -463, 280, 2520),
    };

    let nativeRect = null;
    measureViewNode(
      dualNode,
      (r) => {
        nativeRect = r;
      },
      { preferDomRect: false },
    );
    expect(nativeRect).toEqual({ x: 16, y: -463, width: 280, height: 2520 });

    let webRect = null;
    measureViewNode(
      dualNode,
      (r) => {
        webRect = r;
      },
      { preferDomRect: true },
    );
    expect(webRect).toEqual({ x: 16, y: 99, width: 280, height: 2520 });

    let fallbackRect = null;
    measureViewNode(
      { getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 40 }) },
      (r) => {
        fallbackRect = r;
      },
      { preferDomRect: false },
    );
    expect(fallbackRect).toEqual({ x: 10, y: 20, width: 100, height: 40 });
  });
});
