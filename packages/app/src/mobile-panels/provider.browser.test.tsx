import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Dimensions, Platform, View } from "react-native";
import {
  GestureDetector,
  GestureHandlerRootView,
  PointerType,
  type GestureStateChangeEvent,
  type GestureTouchEvent,
  type GestureUpdateEvent,
  type PanGesture,
  type PanGestureHandlerEventPayload,
} from "react-native-gesture-handler";
import type { GestureStateManagerType } from "react-native-gesture-handler/lib/typescript/handlers/gestures/gestureStateManager";
import { expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
} from "@/hooks/pointer-capabilities";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent, ViewportSnapshot } from "@/shell-layout/types";
import { ViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { usePanelStore } from "@/stores/panel-store";
import { toTopPage } from "@/test/top-page";
import {
  useCloseAgentListGesture,
  useCloseFileExplorerGesture,
  useOpenAgentListGesture,
  useOpenFileExplorerGesture,
} from "./gestures";
import { MobilePanelOverlay } from "./presentation";
import {
  MobilePanelsProvider,
  useIsMobilePanelActive,
  useIsMobilePanelOpening,
  useMobilePanelsRuntime,
  useSettledMobilePanel,
} from "./provider";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;
const SIDEBAR_CONTENT_STYLE = { flex: 1, backgroundColor: "#222" } as const;
const COMPACT_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: false,
  leadingPreferredWidth: 320,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: true,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
  consumesWideTopInset: true,
};
const IOS_VIEWPORT: ViewportSnapshot = {
  width: 402,
  height: 874,
  safeArea: { top: 62, right: 0, bottom: 34, left: 0 },
  topBand: null,
  divisions: [],
  verticalBarEdge: "none",
  verticalBar: null,
  occlusions: [],
  fontScale: 1,
  windowLayout: null,
};

/** How much of a mounted drawer is on screen, as rendered. */
function visiblePanelWidth(host: HTMLElement, panel: "agent-list" | "file-explorer"): number {
  const rect = host.querySelector(`[data-testid="${panel}-panel"]`)!.getBoundingClientRect();
  return Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
}

async function swipeTouch(
  fromX: number,
  toX: number,
  y: number,
  options?: { beforeEnd?: () => void | Promise<void>; stepMs?: number },
) {
  const session = cdp();
  const baseTimeSec = Date.now() / 1000;
  let stepIndex = 0;
  const nextTimestamp = () =>
    options?.stepMs !== undefined ? baseTimeSec + (stepIndex++ * options.stepMs) / 1000 : undefined;
  const touch = (type: "touchStart" | "touchMove", x: number) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: [toTopPage(x, y)],
      ...(options?.stepMs !== undefined ? { timestamp: nextTimestamp() } : {}),
    });
  await touch("touchStart", fromX);
  const steps = 8;
  for (let i = 1; i <= steps; i += 1) {
    const x = fromX + ((toX - fromX) * i) / steps;
    await touch("touchMove", x);
  }
  await options?.beforeEnd?.();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
    ...(options?.stepMs !== undefined ? { timestamp: nextTimestamp() } : {}),
  });
}

async function mountTouchPanelHost(options: {
  width: number;
  height: number;
  surface: React.ReactNode;
}) {
  const initial = usePanelStore.getState();
  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.width = `${options.width}px`;
  host.style.height = `${options.height}px`;
  document.body.appendChild(host);
  const root = createRoot(host);
  const touchCapabilities = createNativePointerCapabilitiesSource();

  try {
    await page.viewport(options.width, options.height);
    await expect.poll(() => Dimensions.get("window").width).toBe(options.width);
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    usePanelStore.setState({ mobilePanel: { target: "agent", revision: 0 } });
    await act(async () => {
      root.render(
        <GestureHandlerRootView style={FILL}>
          <PointerCapabilitiesProvider value={touchCapabilities}>
            <ViewportProvider>
              <ShellLayoutProvider intent={COMPACT_INTENT} reconcileOverlayStore={false}>
                <MobilePanelsProvider>{options.surface}</MobilePanelsProvider>
              </ShellLayoutProvider>
            </ViewportProvider>
          </PointerCapabilitiesProvider>
        </GestureHandlerRootView>,
      );
    });
  } catch (error) {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await act(async () => root.unmount());
    host.remove();
    usePanelStore.setState(initial, true);
    throw error;
  }

  return {
    host,
    async unmount() {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await act(async () => root.unmount());
      host.remove();
      usePanelStore.setState(initial, true);
    },
  };
}

function createAnimationFrameGate() {
  const realRequestAnimationFrame = window.requestAnimationFrame.bind(window);
  const realCancelAnimationFrame = window.cancelAnimationFrame.bind(window);
  let paused = false;
  let nextHandle = 1;
  const queued = new Map<number, FrameRequestCallback>();

  window.requestAnimationFrame = (callback) => {
    if (!paused) {
      return realRequestAnimationFrame(callback);
    }
    const handle = nextHandle++;
    queued.set(handle, callback);
    return handle;
  };
  window.cancelAnimationFrame = (handle) => {
    if (handle != null && queued.delete(handle)) return;
    realCancelAnimationFrame(handle);
  };

  return {
    pause() {
      paused = true;
    },
    resume() {
      if (!paused) return;
      paused = false;
      const pending = Array.from(queued.values());
      queued.clear();
      for (const callback of pending) {
        realRequestAnimationFrame(callback);
      }
    },
    restore() {
      this.resume();
      window.requestAnimationFrame = realRequestAnimationFrame;
      window.cancelAnimationFrame = realCancelAnimationFrame;
    },
  };
}

it("renders a panel subscriber only when that panel settles or stops being settled", async () => {
  const initial = usePanelStore.getState();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const explorerStates: boolean[] = [];

  function ExplorerSubscriber() {
    explorerStates.push(useIsMobilePanelActive("file-explorer"));
    return null;
  }

  function AgentSubscriber() {
    const active = useIsMobilePanelActive("agent");
    return <span>{active ? "Agent settled" : "Agent covered"}</span>;
  }

  async function showPanel(target: "agent" | "agent-list" | "file-explorer") {
    await act(async () => {
      usePanelStore.setState((state) => ({
        mobilePanel: { target, revision: state.mobilePanel.revision + 1 },
      }));
    });
  }

  try {
    await showPanel("agent-list");
    await act(async () => {
      root.render(
        <MobilePanelsProvider>
          <ExplorerSubscriber />
          <AgentSubscriber />
        </MobilePanelsProvider>,
      );
    });

    await showPanel("agent");
    expect(host.textContent).toBe("Agent covered");
    await expect.poll(() => host.textContent).toBe("Agent settled");
    expect(explorerStates).toEqual([false]);

    await showPanel("file-explorer");
    expect(explorerStates).toEqual([false]);
    await expect.poll(() => explorerStates).toEqual([false, true]);
    await showPanel("agent");
    await expect.poll(() => explorerStates).toEqual([false, true, false]);

    await act(async () => {
      usePanelStore.getState().snapMobileAgentList();
    });
    expect(host.textContent).toBe("Agent covered");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    usePanelStore.setState(initial, true);
  }
});

function waitForPanelTarget(target: "agent" | "agent-list" | "file-explorer"): Promise<void> {
  if (usePanelStore.getState().mobilePanel.target === target) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(
        new Error(
          `Timed out waiting for mobilePanel.target="${target}" (got "${usePanelStore.getState().mobilePanel.target}")`,
        ),
      );
    }, 2_000);
    const unsubscribe = usePanelStore.subscribe((state) => {
      if (state.mobilePanel.target === target) {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      }
    });
  });
}

it("accepts an immediate second swipe in both directions before the first swipe settles", async () => {
  let latestSettled = usePanelStore.getState().mobilePanel;

  function SidebarSurface() {
    const openGesture = useOpenAgentListGesture(true);
    const { gesture: closeGesture } = useCloseAgentListGesture(true);
    latestSettled = useSettledMobilePanel();
    return (
      <GestureDetector gesture={openGesture} touchAction="pan-y">
        <View collapsable={false} style={FILL} testID="swipe-shell">
          <View style={FILL} testID="workspace-pane" />
          <MobilePanelOverlay panel="agent-list" presentation="overlay" closeGesture={closeGesture}>
            <View style={SIDEBAR_CONTENT_STYLE} testID="sidebar-pane" />
          </MobilePanelOverlay>
        </View>
      </GestureDetector>
    );
  }

  const mounted = await mountTouchPanelHost({
    width: 390,
    height: 800,
    surface: <SidebarSurface />,
  });
  const { host } = mounted;
  const rafGate = createAnimationFrameGate();

  try {
    const sidebar = host.querySelector('[data-testid="sidebar-pane"]');
    expect(sidebar).not.toBeNull();

    // 1. Swipe sidebar in and hold the slide animation mid-flight so the panel cannot settle.
    const opened = waitForPanelTarget("agent-list");
    await swipeTouch(10, 220, 300, { beforeEnd: () => rafGate.pause() });
    await opened;
    expect(latestSettled.target).toBe("agent");

    // Verify the overlay host is already pointer-interactive while still unsettled so closeGesture gets the touch.
    const hitDuringOpen = document.elementFromPoint(100, 300);
    expect(sidebar!.contains(hitDuringOpen) || hitDuringOpen === sidebar).toBe(true);

    const closed = waitForPanelTarget("agent");
    await swipeTouch(220, 20, 300);
    await closed;
    expect(latestSettled.target).toBe("agent");
    rafGate.resume();
    await expect.poll(() => latestSettled.target).toBe("agent");

    // 2. Open sidebar and settle, then swipe out and hold the close animation mid-flight before reversing.
    await act(async () => {
      usePanelStore.getState().snapMobileAgentList();
    });
    await expect.poll(() => latestSettled.target).toBe("agent-list");

    const closing = waitForPanelTarget("agent");
    await swipeTouch(220, 20, 300, { beforeEnd: () => rafGate.pause() });
    await closing;
    expect(latestSettled.target).toBe("agent-list");

    const reopened = waitForPanelTarget("agent-list");
    await swipeTouch(10, 220, 300);
    await reopened;
    expect(latestSettled.target).toBe("agent-list");
    rafGate.resume();
    await expect.poll(() => latestSettled.target).toBe("agent-list");

    // 3. Adding a second finger mid-drag must not lock out subsequent swipes.
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
    const session = cdp();
    const p1Start = toTopPage(220, 300);
    const p1Mid = toTopPage(170, 300);
    const p2Down = toTopPage(260, 420);
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ ...p1Start, id: 1 }],
    });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ ...p1Mid, id: 1 }],
    });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { ...p1Mid, id: 1 },
        { ...p2Down, id: 2 },
      ],
    });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

    const closedAfterTwoFinger = waitForPanelTarget("agent");
    await swipeTouch(220, 20, 300);
    await closedAfterTwoFinger;
    await expect.poll(() => latestSettled.target).toBe("agent");
  } finally {
    rafGate.restore();
    await mounted.unmount();
  }
});

it("puts the dimmed backdrop under a touch beside the wide drawer", async () => {
  let latestSettled = usePanelStore.getState().mobilePanel;

  function SidebarSurface() {
    const { gesture: closeGesture } = useCloseAgentListGesture(true);
    latestSettled = useSettledMobilePanel();
    return (
      <View style={FILL}>
        <View style={FILL} testID="workspace-pane" />
        <MobilePanelOverlay panel="agent-list" presentation="overlay" closeGesture={closeGesture}>
          <View style={SIDEBAR_CONTENT_STYLE} testID="sidebar-pane" />
        </MobilePanelOverlay>
      </View>
    );
  }

  const mounted = await mountTouchPanelHost({
    width: 800,
    height: 1100,
    surface: <SidebarSurface />,
  });
  const { host } = mounted;

  try {
    await act(async () => {
      usePanelStore.getState().snapMobileAgentList();
    });
    await expect.poll(() => latestSettled.target).toBe("agent-list");
    await expect.poll(() => visiblePanelWidth(host, "agent-list")).toBeGreaterThan(0);
    const openWidth = visiblePanelWidth(host, "agent-list");
    expect(openWidth).toBeLessThan(700);

    // Android's Gesture Handler only counts a container as touched when it has a background, which
    // the browser does not require. A transparent target here is a dead zone for the close pan.
    const touched = document.elementFromPoint(750, 600) as HTMLElement;
    const backdrop = host.querySelector('[data-testid="agent-list-backdrop"]');
    expect(backdrop!.contains(touched)).toBe(true);
    expect(getComputedStyle(touched).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");

    // A slow short drag on the dimmed backdrop moves the drawer inward, then springs back open
    // instead of closing as a tap.
    let midDragWidth = openWidth;
    await swipeTouch(750, 690, 600, {
      stepMs: 60,
      beforeEnd: async () => {
        await expect.poll(() => visiblePanelWidth(host, "agent-list")).toBeLessThan(openWidth - 10);
        midDragWidth = visiblePanelWidth(host, "agent-list");
      },
    });
    expect(midDragWidth).toBeLessThan(openWidth - 10);
    await expect.poll(() => visiblePanelWidth(host, "agent-list")).toBe(openWidth);
    expect(latestSettled.target).toBe("agent-list");

    // A full close drag starting on the dimmed backdrop closes the drawer.
    const closedByDrag = waitForPanelTarget("agent");
    await swipeTouch(750, 500, 600);
    await closedByDrag;
    await expect.poll(() => latestSettled.target).toBe("agent");
    await expect.poll(() => visiblePanelWidth(host, "agent-list")).toBe(0);
    expect(host.querySelector('[data-testid="agent-list-backdrop"]')).toBeNull();
    expect(document.elementFromPoint(750, 600)).toBe(
      host.querySelector('[data-testid="workspace-pane"]'),
    );

    // Reopen and verify the press still bubbles to the Pressable around the dimmed backdrop.
    await act(async () => {
      usePanelStore.getState().snapMobileAgentList();
    });
    await expect.poll(() => latestSettled.target).toBe("agent-list");
    await expect.poll(() => visiblePanelWidth(host, "agent-list")).toBe(openWidth);
    const touchedAfterReopen = document.elementFromPoint(750, 600) as HTMLElement;
    const closedByTap = waitForPanelTarget("agent");
    await act(async () => touchedAfterReopen.click());
    await closedByTap;
    await expect.poll(() => latestSettled.target).toBe("agent");
  } finally {
    await mounted.unmount();
  }
});

it("recovers when an active gesture finalizes without onEnd so subsequent swipes still work", async () => {
  const initial = usePanelStore.getState();
  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.width = "390px";
  host.style.height = "800px";
  document.body.appendChild(host);
  const root = createRoot(host);
  const touchCapabilities = createNativePointerCapabilitiesSource();
  let runtime: ReturnType<typeof useMobilePanelsRuntime> | null = null;
  let openLeft: ReturnType<typeof useOpenAgentListGesture> | null = null;
  let closeLeft: ReturnType<typeof useCloseAgentListGesture>["gesture"] | null = null;
  let openRight: ReturnType<typeof useOpenFileExplorerGesture> | null = null;
  let closeRight: ReturnType<typeof useCloseFileExplorerGesture>["gesture"] | null = null;
  let latestSettled = usePanelStore.getState().mobilePanel;

  function SidebarSurface() {
    runtime = useMobilePanelsRuntime();
    openLeft = useOpenAgentListGesture(true);
    closeLeft = useCloseAgentListGesture(true).gesture;
    openRight = useOpenFileExplorerGesture({
      enabled: true,
      onOpen: () => usePanelStore.getState().showMobileFileExplorer(),
    });
    closeRight = useCloseFileExplorerGesture(true).gesture;
    latestSettled = useSettledMobilePanel();
    return (
      <GestureDetector gesture={openLeft} touchAction="pan-y">
        <View collapsable={false} style={FILL} testID="swipe-shell">
          <View style={FILL} testID="workspace-pane" />
          <MobilePanelOverlay panel="agent-list" presentation="overlay" closeGesture={closeLeft}>
            <View style={SIDEBAR_CONTENT_STYLE} testID="sidebar-pane" />
          </MobilePanelOverlay>
          <MobilePanelOverlay
            panel="file-explorer"
            presentation="overlay"
            closeGesture={closeRight}
          >
            <View style={SIDEBAR_CONTENT_STYLE} testID="explorer-pane" />
          </MobilePanelOverlay>
        </View>
      </GestureDetector>
    );
  }

  async function dragThenFinalizeWithoutEnd(
    gesture: PanGesture,
    translationX: number,
    drawer: { panel: "agent-list" | "file-explorer"; dragged: number; rest: number },
  ) {
    const startEvent = {} as GestureStateChangeEvent<PanGestureHandlerEventPayload>;
    const updateEvent = { translationX } as GestureUpdateEvent<PanGestureHandlerEventPayload>;
    gesture.handlers.onStart?.(startEvent);
    gesture.handlers.onUpdate?.(updateEvent);
    const visible = () => visiblePanelWidth(host, drawer.panel);
    await expect.poll(visible).toBeCloseTo(drawer.dragged, 0);
    // Intentionally skip onEnd to reproduce RNGH iOS touchesCancelled emitting oldState: UNDETERMINED.
    gesture.handlers.onFinalize?.(startEvent, false);
    expect(runtime!.motionState.value.gesture).toBeNull();
    await expect.poll(visible).toBe(drawer.rest);
  }

  try {
    await page.viewport(390, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    usePanelStore.setState({ mobilePanel: { target: "agent", revision: 0 } });
    await act(async () => {
      root.render(
        <GestureHandlerRootView style={FILL}>
          <PointerCapabilitiesProvider value={touchCapabilities}>
            <ViewportProvider>
              <ShellLayoutProvider intent={COMPACT_INTENT} reconcileOverlayStore={false}>
                <MobilePanelsProvider>
                  <SidebarSurface />
                </MobilePanelsProvider>
              </ShellLayoutProvider>
            </ViewportProvider>
          </PointerCapabilitiesProvider>
        </GestureHandlerRootView>,
      );
    });

    // 1. Open-left pan cancelled without onEnd returns cleanly to 0 and unlocks future swipes.
    await dragThenFinalizeWithoutEnd(openLeft!, 60, { panel: "agent-list", dragged: 60, rest: 0 });

    const opened = waitForPanelTarget("agent-list");
    await swipeTouch(10, 220, 300);
    await opened;
    await expect.poll(() => latestSettled.target).toBe("agent-list");

    // 2. Close-left pan cancelled without onEnd returns cleanly to -1 and unlocks future swipes.
    await dragThenFinalizeWithoutEnd(closeLeft!, -60, {
      panel: "agent-list",
      dragged: 330,
      rest: 390,
    });

    const closed = waitForPanelTarget("agent");
    await swipeTouch(220, 20, 300);
    await closed;
    await expect.poll(() => latestSettled.target).toBe("agent");

    // 3. Open-right pan cancelled without onEnd returns cleanly to 0.
    await dragThenFinalizeWithoutEnd(openRight!, -60, {
      panel: "file-explorer",
      dragged: 60,
      rest: 0,
    });

    // 4. Close-right pan cancelled without onEnd returns cleanly to 1.
    await act(async () => {
      usePanelStore.setState((state) => ({
        mobilePanel: {
          target: "file-explorer",
          revision: state.mobilePanel.revision + 1,
          immediate: true,
        },
      }));
    });
    await expect.poll(() => latestSettled.target).toBe("file-explorer");
    await dragThenFinalizeWithoutEnd(closeRight!, 60, {
      panel: "file-explorer",
      dragged: 330,
      rest: 390,
    });
  } finally {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await act(async () => root.unmount());
    host.remove();
    usePanelStore.setState(initial, true);
  }
});

it("snaps an active mid-drag gesture back to its canonical anchor when AppState leaves active", async () => {
  const initial = usePanelStore.getState();
  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.width = "390px";
  host.style.height = "800px";
  document.body.appendChild(host);
  const root = createRoot(host);
  const touchCapabilities = createNativePointerCapabilitiesSource();
  let runtime: ReturnType<typeof useMobilePanelsRuntime> | null = null;
  let latestSettled = usePanelStore.getState().mobilePanel;
  const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(
    Document.prototype,
    "visibilityState",
  );

  function setDocumentVisibility(next: DocumentVisibilityState) {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => next,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  function SidebarSurface() {
    runtime = useMobilePanelsRuntime();
    const openGesture = useOpenAgentListGesture(true);
    const { gesture: closeGesture } = useCloseAgentListGesture(true);
    latestSettled = useSettledMobilePanel();
    return (
      <GestureDetector gesture={openGesture} touchAction="pan-y">
        <View collapsable={false} style={FILL} testID="swipe-shell">
          <View style={FILL} testID="workspace-pane" />
          <MobilePanelOverlay panel="agent-list" presentation="overlay" closeGesture={closeGesture}>
            <View style={SIDEBAR_CONTENT_STYLE} testID="sidebar-pane" />
          </MobilePanelOverlay>
        </View>
      </GestureDetector>
    );
  }

  try {
    await page.viewport(390, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    usePanelStore.setState({ mobilePanel: { target: "agent", revision: 0 } });
    await act(async () => {
      root.render(
        <GestureHandlerRootView style={FILL}>
          <PointerCapabilitiesProvider value={touchCapabilities}>
            <ViewportProvider>
              <ShellLayoutProvider intent={COMPACT_INTENT} reconcileOverlayStore={false}>
                <MobilePanelsProvider>
                  <SidebarSurface />
                </MobilePanelsProvider>
              </ShellLayoutProvider>
            </ViewportProvider>
          </PointerCapabilitiesProvider>
        </GestureHandlerRootView>,
      );
    });

    // Start a real touch drag and hold it mid-screen without releasing.
    const session = cdp();
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [toTopPage(10, 300)],
    });
    const moveFinger = (x: number) =>
      session.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [toTopPage(x, 300)],
      });
    // This move hands the touch to the pan, which counts the drag from here.
    await moveFinger(40);
    for (let x = 50; x <= 100; x += 10) {
      await moveFinger(x);
    }
    await expect.poll(() => runtime!.motionState.value.gesture).not.toBeNull();
    // 60px of drag puts 60px of the drawer on screen.
    const panelRect = () =>
      host.querySelector('[data-testid="agent-list-panel"]')!.getBoundingClientRect();
    await expect.poll(() => panelRect().right).toBeCloseTo(60, 0);

    // Leave the app mid-drag without delivering touchEnd/onEnd/onFinalize.
    setDocumentVisibility("hidden");
    await expect.poll(() => runtime!.motionState.value.gesture).toBeNull();
    await expect.poll(() => panelRect().right).toBe(0);

    // Release the orphaned touch and return to the app; subsequent swipes must still work.
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    setDocumentVisibility("visible");

    const opened = waitForPanelTarget("agent-list");
    await swipeTouch(10, 220, 300);
    await opened;
    await expect.poll(() => latestSettled.target).toBe("agent-list");
    expect(panelRect().right).toBe(390);
  } finally {
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
    } else {
      Reflect.deleteProperty(document, "visibilityState");
    }
    document.dispatchEvent(new Event("visibilitychange"));
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await act(async () => root.unmount());
    host.remove();
    usePanelStore.setState(initial, true);
  }
});

function panEvent(translationX: number, velocityX = 0) {
  return {
    translationX,
    velocityX,
  } as unknown as GestureUpdateEvent<PanGestureHandlerEventPayload> &
    GestureStateChangeEvent<PanGestureHandlerEventPayload>;
}

/** Mounts the panel gestures without views, so a test can call their handlers directly. */
function mountGestureProbe(extra?: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const touchCapabilities = createNativePointerCapabilitiesSource();
  const handles = {} as {
    openLeft: PanGesture;
    openRight: PanGesture;
    closeRight: PanGesture;
    readPosition: () => number;
    settled: ReturnType<typeof useSettledMobilePanel>;
  };

  function GestureProbe() {
    handles.readPosition = useMobilePanelsRuntime().readPosition;
    handles.openLeft = useOpenAgentListGesture(true);
    handles.openRight = useOpenFileExplorerGesture({
      enabled: true,
      onOpen: () => usePanelStore.getState().showMobileFileExplorer(),
    });
    handles.closeRight = useCloseFileExplorerGesture(true).gesture;
    handles.settled = useSettledMobilePanel();
    return null;
  }

  return {
    handles,
    render(viewport: ViewportSnapshot, intent: ShellIntent) {
      return act(async () => {
        root.render(
          <PointerCapabilitiesProvider value={touchCapabilities}>
            <ViewportContext.Provider value={viewport}>
              <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
                <MobilePanelsProvider>
                  <GestureProbe />
                  {extra}
                </MobilePanelsProvider>
              </ShellLayoutProvider>
            </ViewportContext.Provider>
          </PointerCapabilitiesProvider>,
        );
      });
    },
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it("fails open-gesture touch-downs inside the iOS bottom home-indicator safe area", async () => {
  const initial = usePanelStore.getState();
  const originalOS = Platform.OS;
  const probe = mountGestureProbe();

  function dispatchTouchDown(gesture: PanGesture, absoluteY: number): boolean {
    let failed = false;
    const stateManager = {
      begin: () => {},
      activate: () => {},
      end: () => {},
      fail: () => {
        failed = true;
      },
    } as GestureStateManagerType;
    const touchEvent = {
      pointerType: PointerType.TOUCH,
      numberOfTouches: 1,
      changedTouches: [{ id: 1, x: 40, y: absoluteY, absoluteX: 40, absoluteY }],
      allTouches: [{ id: 1, x: 40, y: absoluteY, absoluteX: 40, absoluteY }],
    } as unknown as GestureTouchEvent;
    gesture.handlers.onTouchesDown?.(touchEvent, stateManager);
    return failed;
  }

  try {
    usePanelStore.setState({ mobilePanel: { target: "agent", revision: 0 } });
    (Platform as { OS: string }).OS = "ios";
    await probe.render(IOS_VIEWPORT, COMPACT_INTENT);

    // Inside bottom 34pt home indicator (874 - 34 = 840) -> both open gestures fail immediately.
    expect(dispatchTouchDown(probe.handles.openLeft, 858)).toBe(true);
    expect(dispatchTouchDown(probe.handles.openRight, 858)).toBe(true);
    // Above bottom home indicator -> both open gestures accept the touch.
    expect(dispatchTouchDown(probe.handles.openLeft, 400)).toBe(false);
    expect(dispatchTouchDown(probe.handles.openRight, 400)).toBe(false);

    // Non-iOS platforms do not exclude the bottom safe-area strip.
    (Platform as { OS: string }).OS = "android";
    await probe.render(IOS_VIEWPORT, COMPACT_INTENT);
    expect(dispatchTouchDown(probe.handles.openLeft, 858)).toBe(false);
    expect(dispatchTouchDown(probe.handles.openRight, 858)).toBe(false);
  } finally {
    (Platform as { OS: string }).OS = originalOS;
    await probe.unmount();
    usePanelStore.setState(initial, true);
  }
});

const COMPACT_TRAILING_INTENT: ShellIntent = {
  ...COMPACT_INTENT,
  activeOverlay: "trailing",
};

const FOLDED_DUO_VIEWPORT: ViewportSnapshot = {
  width: 466,
  height: 678,
  safeArea: { top: 26, right: 84, bottom: 26, left: 0 },
  topBand: null,
  divisions: [],
  verticalBarEdge: "trailing",
  verticalBar: { x: 396, y: 174, width: 44, height: 470 },
  occlusions: [],
  fontScale: 1,
  windowLayout: null,
};

it("scales Explorer open and close swipe travel and release threshold by trailing panel width on folded Duo", async () => {
  const initial = usePanelStore.getState();
  const probe = mountGestureProbe();
  const { handles } = probe;

  try {
    // 1. Folded portrait: windowWidth is 466pt, trailing panel width is 382pt.
    // A slow 140pt swipe crosses 1/3 of 382pt (127.3pt) even though 140 < 466/3 (155.3pt).
    usePanelStore.setState({ mobilePanel: { target: "agent", revision: 0 } });
    await probe.render(FOLDED_DUO_VIEWPORT, COMPACT_INTENT);

    await act(async () => {
      handles.openRight.handlers.onStart?.(panEvent(0));
      handles.openRight.handlers.onUpdate?.(panEvent(-140));
    });
    expect(handles.readPosition()).toBeCloseTo(140 / 382, 5);

    await act(async () => {
      handles.openRight.handlers.onEnd?.(panEvent(-140, 0), true);
    });
    await expect.poll(() => usePanelStore.getState().mobilePanel.target).toBe("file-explorer");

    // 2. Closing from the state the open left behind: a slow +140pt drag crosses 1/3 of 382pt and
    // commits back to agent.
    await probe.render(FOLDED_DUO_VIEWPORT, COMPACT_TRAILING_INTENT);
    await expect.poll(() => handles.readPosition()).toBe(1);

    await act(async () => {
      handles.closeRight.handlers.onStart?.(panEvent(0));
      handles.closeRight.handlers.onUpdate?.(panEvent(140));
    });
    expect(handles.readPosition()).toBeCloseTo(1 - 140 / 382, 5);

    await act(async () => {
      handles.closeRight.handlers.onEnd?.(panEvent(140, 0), true);
    });
    await expect.poll(() => usePanelStore.getState().mobilePanel.target).toBe("agent");
  } finally {
    await probe.unmount();
    usePanelStore.setState(initial, true);
  }
});

it("signals opening on file-explorer swipe start and clears on cancel without rerendering on sidebar motion", async () => {
  const initial = usePanelStore.getState();
  const explorerOpeningStates: boolean[] = [];

  function ExplorerOpeningSubscriber() {
    explorerOpeningStates.push(useIsMobilePanelOpening("file-explorer"));
    return null;
  }

  const probe = mountGestureProbe(<ExplorerOpeningSubscriber />);
  const { handles } = probe;

  try {
    usePanelStore.setState({ mobilePanel: { target: "agent", revision: 0 } });
    await probe.render(IOS_VIEWPORT, COMPACT_INTENT);
    expect(explorerOpeningStates).toEqual([false]);

    // Left sidebar open/close (both swipe and command) never flips or re-renders Explorer opening.
    await act(async () => {
      handles.openLeft.handlers.onStart?.(panEvent(0));
      handles.openLeft.handlers.onUpdate?.(panEvent(60));
      handles.openLeft.handlers.onFinalize?.(panEvent(60), false);
    });
    await act(async () => {
      usePanelStore.getState().showMobileAgentList();
    });
    await act(async () => {
      usePanelStore.getState().showMobileAgent();
    });
    await expect.poll(() => handles.settled.target).toBe("agent");
    // Wait until the left-sidebar close slide reaches center (position 0) before opening right.
    await expect.poll(() => handles.readPosition()).toBe(0);
    expect(explorerOpeningStates).toEqual([false]);

    // Right-edge swipe start immediately signals file-explorer opening before onEnd / store commit.
    await act(async () => {
      handles.openRight.handlers.onStart?.(panEvent(0));
    });
    await expect.poll(() => explorerOpeningStates).toEqual([false, true]);
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");

    // Drag updates do not trigger additional re-renders.
    await act(async () => {
      handles.openRight.handlers.onUpdate?.(panEvent(-40));
      handles.openRight.handlers.onUpdate?.(panEvent(-80));
    });
    expect(explorerOpeningStates).toEqual([false, true]);

    // Cancelled swipe clears opening back to false.
    await act(async () => {
      handles.openRight.handlers.onFinalize?.(panEvent(-80), false);
    });
    await expect.poll(() => explorerOpeningStates).toEqual([false, true, false]);

    // Completed swipe stays opening through commit until closed.
    await act(async () => {
      handles.openRight.handlers.onStart?.(panEvent(0));
      handles.openRight.handlers.onUpdate?.(panEvent(-220));
      handles.openRight.handlers.onEnd?.(panEvent(-220, -600), true);
    });
    await expect.poll(() => usePanelStore.getState().mobilePanel.target).toBe("file-explorer");
    await expect.poll(() => explorerOpeningStates).toEqual([false, true, false, true]);

    // Programmatic close clears opening back to false.
    await act(async () => {
      usePanelStore.getState().showMobileAgent();
    });
    await expect.poll(() => explorerOpeningStates).toEqual([false, true, false, true, false]);
  } finally {
    await probe.unmount();
    usePanelStore.setState(initial, true);
  }
});
