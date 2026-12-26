import React, { act, useMemo, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import type { GestureType, PanGesture } from "react-native-gesture-handler";
import { useSharedValue } from "react-native-reanimated";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BottomSheetScope,
  useAttachSheetContentDrag,
  type SheetContentDragGesture,
} from "@/components/ui/bottom-sheet-scope";
import { withContentDrag } from "@/components/ui/content-drag";
import type { DragAxis, DragPayload } from "../../types";
import { createDragSession, type DragSession } from "../session";
import {
  PointerDragGroup,
  PointerDragHandle,
  PointerDriverHost,
  REQUIRES_TRANSFORM_HOST_EPOCH_RESET,
} from "./pointer-driver.native";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const ITEM_1: DragPayload = { kind: "sortable-item", groupId: "g", itemId: "r1", index: 0 };
const ITEM_2: DragPayload = { kind: "sortable-item", groupId: "g", itemId: "r2", index: 1 };

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function FakeSheetScroll({
  scrollEnabled,
  children,
}: {
  scrollEnabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <div data-testid="sheet-scroll" data-scroll-enabled={String(scrollEnabled)}>
      {children}
    </div>
  );
}

const SheetScroll = withContentDrag(FakeSheetScroll, useAttachSheetContentDrag);

interface HarnessProps {
  axis?: DragAxis;
  disabled?: boolean;
  withSimultaneous?: boolean;
  session: DragSession;
  attachLog: Array<{ action: "attach" | "detach"; ref: SheetContentDragGesture }>;
}

function SheetGroupHarness({
  axis = "vertical",
  disabled = false,
  withSimultaneous = false,
  session,
  attachLog,
}: HarnessProps) {
  const overlayX = useSharedValue(0);
  const overlayY = useSharedValue(0);
  const simultaneousRef = useRef<GestureType | undefined>(undefined);
  const attachContentDrag = React.useCallback(
    (ref: SheetContentDragGesture) => {
      attachLog.push({ action: "attach", ref });
      return () => {
        attachLog.push({ action: "detach", ref });
      };
    },
    [attachLog],
  );
  const source1 = useMemo(
    () => ({ id: "r1", payload: ITEM_1, disabled: false, handleOnly: false, axis }),
    [axis],
  );
  const source2 = useMemo(
    () => ({ id: "r2", payload: ITEM_2, disabled: false, handleOnly: true, axis }),
    [axis],
  );

  return (
    <BottomSheetScope attachContentDrag={attachContentDrag}>
      <SheetScroll>
        <PointerDragGroup
          axis={axis}
          disabled={disabled}
          simultaneousGestureRef={withSimultaneous ? simultaneousRef : undefined}
        >
          <View testID="list-root">
            <PointerDriverHost
              source={source1}
              session={session}
              overlayX={overlayX}
              overlayY={overlayY}
              testID="row-1"
            >
              <PointerDragHandle accessibilityLabel="Reorder row 1" testID="handle-1">
                <View />
              </PointerDragHandle>
            </PointerDriverHost>
            <PointerDriverHost
              source={source2}
              session={session}
              overlayX={overlayX}
              overlayY={overlayY}
              testID="row-2"
            >
              <PointerDragHandle accessibilityLabel="Reorder row 2" testID="handle-2">
                <View />
              </PointerDragHandle>
            </PointerDriverHost>
          </View>
        </PointerDragGroup>
      </SheetScroll>
    </BottomSheetScope>
  );
}

function lastAttachedRef(
  log: Array<{ action: "attach" | "detach"; ref: SheetContentDragGesture }>,
): SheetContentDragGesture | undefined {
  for (let i = log.length - 1; i >= 0; i -= 1) {
    if (log[i]?.action === "attach") return log[i]?.ref;
  }
  return undefined;
}

function dispatchTouch(
  target: Element,
  type: "touchstart" | "touchmove" | "touchend",
  identifier: number,
  pageX: number,
  pageY: number,
  activeCount: number,
) {
  const touch = new Touch({ identifier, target, clientX: pageX, clientY: pageY, pageX, pageY });
  const touches =
    type === "touchend"
      ? []
      : Array.from({ length: activeCount }, (_, idx) =>
          idx === 0
            ? touch
            : new Touch({
                identifier: identifier + idx,
                target,
                clientX: pageX + 50,
                clientY: pageY + 50,
                pageX: pageX + 50,
                pageY: pageY + 50,
              }),
        );
  const event = new TouchEvent(type, {
    bubbles: true,
    cancelable: true,
    touches,
    targetTouches: touches,
    changedTouches: [touch],
  });
  Object.defineProperties(event, {
    pageX: { value: pageX },
    pageY: { value: pageY },
    identifier: { value: String(identifier) },
  });
  target.dispatchEvent(event);
}

interface PanHandlers {
  onTouchesDown?: (e: unknown, sm: unknown) => void;
  onTouchesMove?: (e: unknown, sm: unknown) => void;
  onTouchesUp?: (e: unknown, sm: unknown) => void;
  onUpdate?: (e: unknown) => void;
  onEnd?: (e: unknown, success: boolean) => void;
  onFinalize?: (e: unknown, success: boolean) => void;
}

describe("PointerDragGroup native driver mount", () => {
  it("attaches one sheet pan gesture across multiple rows, avoids an extra wrapper view, and rebinds on gesture recreation", () => {
    expect(REQUIRES_TRANSFORM_HOST_EPOCH_RESET).toBe(true);
    const session = createDragSession();
    const attachLog: Array<{ action: "attach" | "detach"; ref: SheetContentDragGesture }> = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(<SheetGroupHarness session={session} attachLog={attachLog} />);
    });

    const attachCount = attachLog.filter((e) => e.action === "attach").length;
    const detachCount = attachLog.filter((e) => e.action === "detach").length;
    expect(attachCount - detachCount).toBe(1);
    const initialRef = lastAttachedRef(attachLog);
    expect(initialRef?.current).toBeDefined();
    expect(initialRef?.current?.handlerTag).toBeGreaterThan(0);

    // Single-element child (<View testID="list-root">) sits directly inside GestureDetector with no extra layout View.
    const scrollEl = document.querySelector('[data-testid="sheet-scroll"]');
    const listRoot = document.querySelector('[data-testid="list-root"]');
    expect(scrollEl?.getAttribute("data-scroll-enabled")).toBe("true");
    expect(listRoot?.parentElement?.getAttribute("style")).toContain("display: contents");
    expect(listRoot?.parentElement?.parentElement).toBe(scrollEl);

    // Adding a simultaneousGestureRef recreates the pan gesture and re-attaches a fresh panRef identity.
    act(() => {
      root?.render(<SheetGroupHarness session={session} withSimultaneous attachLog={attachLog} />);
    });
    const afterSimRef = lastAttachedRef(attachLog);
    expect(afterSimRef?.current).toBeDefined();
    expect(afterSimRef?.current?.handlerTag).toBeGreaterThan(0);
    expect(afterSimRef).not.toBe(initialRef);
    expect(attachLog.some((e) => e.action === "detach" && e.ref === initialRef)).toBe(true);

    // Disabling detaches the sheet gesture; re-enabling attaches a fresh ref.
    act(() => {
      root?.render(
        <SheetGroupHarness session={session} disabled withSimultaneous attachLog={attachLog} />,
      );
    });
    expect(attachLog.some((e) => e.action === "detach" && e.ref === afterSimRef)).toBe(true);
    const netWhileDisabled =
      attachLog.filter((e) => e.action === "attach").length -
      attachLog.filter((e) => e.action === "detach").length;
    expect(netWhileDisabled).toBe(0);

    act(() => {
      root?.render(<SheetGroupHarness session={session} withSimultaneous attachLog={attachLog} />);
    });
    const reenabledRef = lastAttachedRef(attachLog);
    expect(reenabledRef?.current).toBeDefined();
    expect(reenabledRef?.current?.handlerTag).toBeGreaterThan(0);
    expect(reenabledRef).not.toBe(afterSimRef);
  });

  it("yields to a horizontal swipe, keeps the primary finger in control through release, and restores sheet scrolling", async () => {
    vi.useFakeTimers();
    const drops: Array<{ id: string; x: number; y: number }> = [];
    const session = createDragSession();
    session.registerTarget({
      id: "sheet-list",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 0, y: 0, width: 400, height: 600 }),
      match: (p) =>
        p.kind === "sortable-item"
          ? {
              onDrop: ({ pointer }) =>
                void drops.push({ id: p.itemId, x: pointer.x, y: pointer.y }),
            }
          : null,
    });
    const attachLog: Array<{ action: "attach" | "detach"; ref: SheetContentDragGesture }> = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<SheetGroupHarness session={session} withSimultaneous attachLog={attachLog} />);
      await Promise.resolve();
    });

    const scrollEl = document.querySelector('[data-testid="sheet-scroll"]')!;
    const row1 = document.querySelector('[data-testid="row-1"]')!;
    const handle2 = document.querySelector('[data-testid="handle-2"]')!;
    const pan = lastAttachedRef(attachLog)?.current as PanGesture | undefined;
    expect(pan).toBeDefined();
    const handlers = (pan as unknown as { handlers: PanHandlers }).handlers;
    const smCalls: string[] = [];
    const sm = {
      activate: () => void smCalls.push("activate"),
      fail: () => void smCalls.push("fail"),
      end: () => void smCalls.push("end"),
    };

    // 1. Arm Row 1 in a sheet with simultaneous gesture, then swipe horizontally -> yields & restores scroll.
    await act(async () => {
      dispatchTouch(row1, "touchstart", 1, 40, 100, 1);
      handlers.onTouchesDown?.(
        { changedTouches: [{ id: 1, absoluteX: 40, absoluteY: 100 }], numberOfTouches: 1 },
        sm,
      );
      await Promise.resolve();
      vi.advanceTimersByTime(180);
    });
    expect(session.isDraggingSource("r1")).toBe(true);
    expect(scrollEl.getAttribute("data-scroll-enabled")).toBe("false");

    await act(async () => {
      handlers.onTouchesMove?.(
        { changedTouches: [{ id: 1, absoluteX: 55, absoluteY: 102 }], numberOfTouches: 1 },
        sm,
      );
      handlers.onFinalize?.({}, false);
      await Promise.resolve();
    });
    expect(smCalls).toEqual(["fail"]);
    expect(session.getStatus()).toBe("idle");
    expect(scrollEl.getAttribute("data-scroll-enabled")).toBe("true");

    // 2. Arm Row 2 via its handle, drag vertically while Finger 2 touches Row 1 and moves elsewhere,
    //    then lift Finger 1 while Finger 2 stays down -> drops at Finger 1's coordinates & restores scroll.
    smCalls.length = 0;
    await act(async () => {
      dispatchTouch(handle2, "touchstart", 10, 30, 150, 1);
      handlers.onTouchesDown?.(
        { changedTouches: [{ id: 10, absoluteX: 30, absoluteY: 150 }], numberOfTouches: 1 },
        sm,
      );
      await Promise.resolve();
      vi.advanceTimersByTime(180);
    });
    expect(session.isDraggingSource("r2")).toBe(true);
    expect(scrollEl.getAttribute("data-scroll-enabled")).toBe("false");

    await act(async () => {
      handlers.onTouchesMove?.(
        { changedTouches: [{ id: 10, absoluteX: 30, absoluteY: 162 }], numberOfTouches: 1 },
        sm,
      );
      handlers.onUpdate?.({ absoluteX: 30, absoluteY: 162 });
      // Second finger lands on Row 1 and moves far away; averaged pan coords must be ignored.
      dispatchTouch(row1, "touchstart", 11, 250, 480, 2);
      handlers.onTouchesDown?.(
        { changedTouches: [{ id: 11, absoluteX: 250, absoluteY: 480 }], numberOfTouches: 2 },
        sm,
      );
      handlers.onTouchesMove?.(
        { changedTouches: [{ id: 11, absoluteX: 250, absoluteY: 520 }], numberOfTouches: 2 },
        sm,
      );
      handlers.onUpdate?.({ absoluteX: 140, absoluteY: 341 });
      // Primary finger moves to (30, 220) and lifts while Finger 2 remains down.
      handlers.onTouchesMove?.(
        { changedTouches: [{ id: 10, absoluteX: 30, absoluteY: 220 }], numberOfTouches: 2 },
        sm,
      );
      handlers.onUpdate?.({ absoluteX: 140, absoluteY: 370 });
      handlers.onTouchesUp?.(
        { changedTouches: [{ id: 10, absoluteX: 30, absoluteY: 220 }], numberOfTouches: 1 },
        sm,
      );
      handlers.onEnd?.({ absoluteX: 250, absoluteY: 520 }, true);
      handlers.onFinalize?.({}, true);
      await Promise.resolve();
    });

    expect(smCalls).toEqual(["activate", "end"]);
    expect(drops).toEqual([{ id: "r2", x: 30, y: 220 }]);
    expect(session.getStatus()).toBe("idle");
    expect(scrollEl.getAttribute("data-scroll-enabled")).toBe("true");
  });
});
