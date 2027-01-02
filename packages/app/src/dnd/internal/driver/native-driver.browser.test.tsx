import React, {
  act,
  createRef,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { Gesture, GestureHandlerRootView, type GestureType } from "react-native-gesture-handler";
import { useSharedValue } from "react-native-reanimated";
import {
  unstable_UserBlockingPriority as UserBlockingPriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import {
  BottomSheetScope,
  useAttachSheetContentDrag,
  type SheetContentDragGesture,
} from "@/components/ui/bottom-sheet-scope";
import { useContentDrag, withContentDrag } from "@/components/ui/content-drag";
import { nextFrames } from "@/test/resize";
import {
  expectPassiveEffectsAfterTaskEnd,
  flushScheduler,
  markCommitTaskEnd,
} from "@/test/scheduler-split";
import type { DragAxis, DragPayload } from "../../types";
import { createDragSession, type DragSession } from "../session";
import { NativeDragGroupContext, type NativeDragGroupController } from "./native-drag-group";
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
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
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
          overlayX={overlayX}
          overlayY={overlayY}
        >
          <View testID="list-root">
            <PointerDriverHost
              source={source1}
              isDragging={false}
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
              isDragging={false}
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

function WorkspaceGroupProbe({
  workspaceKey,
  session,
  events,
}: {
  workspaceKey: string;
  session: DragSession;
  events: string[];
}) {
  const overlayX = useSharedValue(0);
  const overlayY = useSharedValue(0);
  const source = useMemo(
    () => ({
      id: `${workspaceKey}:row-1`,
      payload: ITEM_1,
      disabled: false,
      handleOnly: false,
      axis: "horizontal" as const,
    }),
    [workspaceKey],
  );

  useLayoutEffect(() => {
    events.push(`layout:${workspaceKey}`);
    markCommitTaskEnd(events, `task-end:${workspaceKey}`);
  }, [events, workspaceKey]);

  useEffect(() => {
    events.push(`passive-mount:${workspaceKey}`);
    return () => {
      events.push(`passive-unmount:${workspaceKey}`);
    };
  }, [events, workspaceKey]);

  return (
    <PointerDragGroup axis="horizontal" overlayX={overlayX} overlayY={overlayY}>
      <View>
        <PointerDriverHost
          source={source}
          isDragging={false}
          session={session}
          overlayX={overlayX}
          overlayY={overlayY}
        >
          <View />
        </PointerDriverHost>
      </View>
    </PointerDragGroup>
  );
}

function SwitchGroupHarness({
  session,
  events,
  switchRef,
}: {
  session: DragSession;
  events: string[];
  switchRef: { current: ((nextKey: string) => void) | null };
}) {
  const [workspaceKey, setWorkspaceKey] = useState("ws-a");
  switchRef.current = (nextKey: string) => {
    scheduleTask(UserBlockingPriority, () => {
      setWorkspaceKey(nextKey);
    });
  };
  return (
    <WorkspaceGroupProbe
      key={workspaceKey}
      workspaceKey={workspaceKey}
      session={session}
      events={events}
    />
  );
}

const RetainedProbeRow = memo(function RetainedProbeRow({
  id,
  session,
  drawn,
}: {
  id: string;
  session: DragSession;
  drawn: string[];
}) {
  const overlayX = useSharedValue(0);
  const overlayY = useSharedValue(0);
  drawn.push(id);
  const source = useMemo(
    () => ({
      id,
      payload: ITEM_1,
      disabled: false,
      handleOnly: true,
      axis: "vertical" as const,
    }),
    [id],
  );
  return (
    <PointerDriverHost
      source={source}
      isDragging={false}
      session={session}
      overlayX={overlayX}
      overlayY={overlayY}
      testID={`retained-${id}`}
    >
      <PointerDragHandle variant="container" testID={`retained-handle-${id}`}>
        <View testID={`retained-inner-${id}`} />
      </PointerDragHandle>
    </PointerDriverHost>
  );
});

function RetainedListHarness({ session, drawn }: { session: DragSession; drawn: string[] }) {
  const overlayX = useSharedValue(0);
  const overlayY = useSharedValue(0);
  return (
    <PointerDragGroup axis="vertical" retainedGestureHost overlayX={overlayX} overlayY={overlayY}>
      <View>
        <RetainedProbeRow id="first" session={session} drawn={drawn} />
        <RetainedProbeRow id="second" session={session} drawn={drawn} />
      </View>
    </PointerDragGroup>
  );
}

const NestedContentDragList = memo(function NestedContentDragList({
  id,
  session,
  listRenders,
  lockScrollRef,
}: {
  id: string;
  session: DragSession;
  listRenders: string[];
  lockScrollRef?: { current: (() => () => void) | null };
}) {
  listRenders.push(id);
  const overlayX = useSharedValue(0);
  const overlayY = useSharedValue(0);
  const { lockScroll } = useContentDrag();
  if (lockScrollRef) lockScrollRef.current = lockScroll;
  const source = useMemo(
    () => ({
      id: `${id}:row`,
      payload: ITEM_1,
      disabled: false,
      handleOnly: true,
      axis: "vertical" as const,
    }),
    [id],
  );
  return (
    <PointerDragGroup axis="vertical" overlayX={overlayX} overlayY={overlayY}>
      <View>
        <PointerDriverHost
          source={source}
          isDragging={false}
          session={session}
          overlayX={overlayX}
          overlayY={overlayY}
        >
          <PointerDragHandle variant="container">
            <View />
          </PointerDragHandle>
        </PointerDriverHost>
      </View>
    </PointerDragGroup>
  );
});

const OuterContentDragScroll = withContentDrag(FakeSheetScroll);

function NativeGroupControllerProbe({
  controllerRef,
}: {
  controllerRef: { current: NativeDragGroupController | null };
}) {
  controllerRef.current = useContext(NativeDragGroupContext);
  return null;
}

function UnmountRowHarness({
  session,
  preserveActiveOnUnmount,
  mountRow,
  controllerRef,
}: {
  session: DragSession;
  preserveActiveOnUnmount: boolean;
  mountRow: boolean;
  controllerRef: { current: NativeDragGroupController | null };
}) {
  const overlayX = useSharedValue(0);
  const overlayY = useSharedValue(0);
  const source = useMemo(
    () => ({
      id: "unmount-row",
      payload: ITEM_1,
      disabled: false,
      handleOnly: true,
      axis: "vertical" as const,
    }),
    [],
  );
  return (
    <PointerDragGroup axis="vertical" overlayX={overlayX} overlayY={overlayY}>
      <View>
        <NativeGroupControllerProbe controllerRef={controllerRef} />
        {mountRow ? (
          <PointerDriverHost
            source={source}
            isDragging={false}
            preserveActiveOnUnmount={preserveActiveOnUnmount}
            session={session}
            overlayX={overlayX}
            overlayY={overlayY}
            testID="unmount-host"
          >
            <PointerDragHandle variant="container" testID="unmount-handle">
              <View />
            </PointerDragHandle>
          </PointerDriverHost>
        ) : null}
      </View>
    </PointerDragGroup>
  );
}

describe("PointerDragGroup native driver mount", () => {
  it("attaches one sheet pan gesture across multiple rows, avoids an extra layout box, and rebinds with live handlerTag on recreation", () => {
    expect(REQUIRES_TRANSFORM_HOST_EPOCH_RESET).toBe(true);
    const session = createDragSession();
    const attachLog: Array<{ action: "attach" | "detach"; ref: SheetContentDragGesture }> = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(<SheetGroupHarness session={session} attachLog={attachLog} />);
    });

    // Two descendant PointerDriverHost rows share ONE sheet attachment with zero layout-effect churn.
    const attachCount = attachLog.filter((e) => e.action === "attach").length;
    const detachCount = attachLog.filter((e) => e.action === "detach").length;
    expect(attachCount).toBe(1);
    expect(detachCount).toBe(0);
    const initialRef = lastAttachedRef(attachLog);
    expect(initialRef?.current).toBeDefined();
    expect(initialRef?.current?.handlerTag).toBeGreaterThan(0);

    // No extra React Native View box sits between sheet-scroll and single-element list-root.
    const scrollEl = document.querySelector('[data-testid="sheet-scroll"]');
    const listRoot = document.querySelector('[data-testid="list-root"]');
    expect(scrollEl?.getAttribute("data-scroll-enabled")).toBe("true");
    expect(listRoot).not.toBeNull();
    let cur = listRoot?.parentElement ?? null;
    while (cur && cur !== scrollEl) {
      expect(getComputedStyle(cur).display).toBe("contents");
      cur = cur.parentElement;
    }
    expect(cur).toBe(scrollEl);

    // Adding a simultaneousGestureRef recreates the pan gesture and re-attaches a fresh ref with a live handlerTag.
    act(() => {
      root?.render(<SheetGroupHarness session={session} withSimultaneous attachLog={attachLog} />);
    });
    const afterSimRef = lastAttachedRef(attachLog);
    expect(afterSimRef?.current).toBeDefined();
    expect(afterSimRef?.current?.handlerTag).toBeGreaterThan(0);
    expect(afterSimRef).not.toBe(initialRef);
    expect(attachLog.some((e) => e.action === "detach" && e.ref === initialRef)).toBe(true);

    // Disabling detaches the sheet gesture; re-enabling attaches a fresh ref with a live handlerTag.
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

  it("keeps passive effects out of a DefaultLane commit task when mounting PointerDragGroup with rows", async () => {
    const session = createDragSession();
    const events: string[] = [];
    const switchRef = createRef<(nextKey: string) => void>();

    const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
    try {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      flushSync(() => {
        root?.render(
          <SwitchGroupHarness session={session} events={events} switchRef={switchRef} />,
        );
      });
      await flushScheduler();
      events.length = 0;

      // Mirror a split workspace switch: DefaultLane update mounting a fresh PointerDragGroup.
      switchRef.current?.("ws-b");
      await flushScheduler();

      expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });

      flushSync(() => {
        root?.unmount();
      });
      root = null;
    } finally {
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  it("reattaches native handlers across retained host hide/show/hide without re-rendering rows (H6)", async () => {
    const session = createDragSession();
    const drawn: string[] = [];

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const list = (
      <GestureHandlerRootView>
        <RetainedListHarness session={session} drawn={drawn} />
      </GestureHandlerRootView>
    );
    const renderActive = async (active: boolean) => {
      await act(() =>
        root?.render(<RetainedPanelActivity active={active}>{list}</RetainedPanelActivity>),
      );
      await act(() => nextFrames());
    };

    await renderActive(true);
    expect(drawn).toEqual(["first", "second"]);
    // Container handle omits button semantics so nested buttons stay accessible.
    const handleEl = document.querySelector('[data-testid="retained-handle-first"]');
    expect(handleEl?.getAttribute("role")).toBeNull();
    expect(handleEl?.getAttribute("aria-label")).toBeNull();

    drawn.length = 0;
    const disabledGesture = vi.spyOn(Gesture, "Manual");
    const lastHandlerTag = () => disabledGesture.mock.results.at(-1)?.value.handlerTag;

    await renderActive(false);
    expect(disabledGesture).toHaveBeenCalledTimes(1);
    expect(lastHandlerTag()).toBeGreaterThan(0);

    await renderActive(true);
    expect(disabledGesture).toHaveBeenCalledTimes(1);

    await renderActive(false);
    expect(disabledGesture).toHaveBeenCalledTimes(2);
    expect(lastHandlerTag()).toBeGreaterThan(0);

    expect(drawn).toEqual([]);
  });

  it("pauses outer scroll via withContentDrag without re-rendering sibling nested lists (#629)", () => {
    const session = createDragSession();
    const listRenders: string[] = [];
    const lockScrollRef = createRef<(() => () => void) | null>();
    let releaseScroll: (() => void) | undefined;

    const children = (
      <View>
        <NestedContentDragList
          id="project-a"
          session={session}
          listRenders={listRenders}
          lockScrollRef={lockScrollRef}
        />
        <NestedContentDragList id="project-b" session={session} listRenders={listRenders} />
        <NestedContentDragList id="project-c" session={session} listRenders={listRenders} />
      </View>
    );

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <GestureHandlerRootView>
          <OuterContentDragScroll>{children}</OuterContentDragScroll>
        </GestureHandlerRootView>,
      );
    });

    const scrollEl = document.querySelector('[data-testid="sheet-scroll"]');
    expect(scrollEl?.getAttribute("data-scroll-enabled")).toBe("true");
    expect(listRenders).toEqual(["project-a", "project-b", "project-c"]);

    listRenders.length = 0;
    act(() => {
      releaseScroll = lockScrollRef.current?.();
    });
    expect(scrollEl?.getAttribute("data-scroll-enabled")).toBe("false");
    expect(listRenders).toEqual([]);

    act(() => {
      releaseScroll?.();
    });
    expect(scrollEl?.getAttribute("data-scroll-enabled")).toBe("true");
    expect(listRenders).toEqual([]);
  });

  it("wires preserveActiveOnUnmount through GroupedPointerDriverHost to preserve or cancel an active drag on row unmount", () => {
    vi.useFakeTimers();
    try {
      const drops: string[] = [];
      const session = createDragSession();
      session.registerTarget({
        id: "list-zone",
        disabled: false,
        priority: 0,
        depth: 0,
        scrollContainerIds: [],
        measure: (cb) => cb({ x: 0, y: 0, width: 300, height: 300 }),
        match: (p) => ({ onDrop: () => void drops.push(p.kind) }),
      });
      const controllerRef = createRef<NativeDragGroupController | null>();
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      const renderState = (preserveActiveOnUnmount: boolean, mountRow: boolean) => {
        act(() => {
          root?.render(
            <GestureHandlerRootView>
              <UnmountRowHarness
                session={session}
                preserveActiveOnUnmount={preserveActiveOnUnmount}
                mountRow={mountRow}
                controllerRef={controllerRef}
              />
            </GestureHandlerRootView>,
          );
        });
      };

      const armViaNativeHandle = (sid: number) => {
        const handleEl = document.querySelector('[data-testid="unmount-handle"]');
        if (!(handleEl instanceof HTMLElement)) throw new Error("Missing unmount-handle");
        const touch = new Touch({
          identifier: sid,
          target: handleEl,
          pageX: 20,
          pageY: 20,
          clientX: 20,
          clientY: 20,
        });
        act(() => {
          handleEl.dispatchEvent(
            new TouchEvent("touchstart", {
              bubbles: true,
              cancelable: true,
              touches: [touch],
              targetTouches: [touch],
              changedTouches: [touch],
            }),
          );
          controllerRef.current?.beginPanTouch(sid, 20, 20);
          vi.advanceTimersByTime(220);
        });
      };

      // With preserveActiveOnUnmount=true (virtualized list): unmounting the dragged row keeps drag active and drops cleanly.
      renderState(true, true);
      armViaNativeHandle(1);
      expect(session.getStatus()).toBe("active");
      renderState(true, false);
      expect(session.getStatus()).toBe("active");
      act(() => {
        controllerRef.current?.move(1, 20, 80);
        controllerRef.current?.end(1, true, 20, 80);
      });
      expect(session.getStatus()).toBe("idle");
      expect(drops).toEqual(["sortable-item"]);

      // With preserveActiveOnUnmount=false (default): unmounting the dragged row cancels the drag immediately.
      renderState(false, true);
      armViaNativeHandle(2);
      expect(session.getStatus()).toBe("active");
      renderState(false, false);
      expect(session.getStatus()).toBe("idle");
      expect(drops).toEqual(["sortable-item"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
