import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Dimensions, View } from "react-native";
import { beforeEach, expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { ExplorerContent, ExplorerFrame } from "./frame";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE_STYLE = { flexDirection: "row", height: 200 } as const;
const FILL = { flex: 1 };

function makeIntent(overrides: Partial<ShellIntent> = {}): ShellIntent {
  return {
    chromeEnabled: true,
    focusMode: false,
    leadingWantedDocked: false,
    leadingPreferredWidth: 320,
    trailingWantedOpen: true,
    trailingPreferredWidth: 320,
    trailingMinWidth: 240,
    centerMinWidth: 0,
    activeOverlay: "none",
    floatingHeaderEligible: false,
    hasTopLeftWindowControls: false,
    leadingUsageItemShown: false,
    consumesWideTopInset: true,
    ...overrides,
  };
}

beforeEach(() => {
  useWorkspaceLayoutStore.setState({ explorerSidebarWidthByWorkspace: {} });
});

it("sizes dock allocation synchronously on Frame 1 from ShellLayout without onLayout rerenders", async () => {
  await page.viewport(900, 600);
  await expect.poll(() => Dimensions.get("window").width).toBe(900);
  const host = document.createElement("div");
  host.style.width = "100%";
  document.body.appendChild(host);
  const root = createRoot(host);
  let workspaceRenders = 0;

  function Workspace() {
    workspaceRenders++;
    return (
      <View style={WORKSPACE_STYLE}>
        <View role="main" style={FILL} />
        <ExplorerFrame isWorkspaceActive persistenceKey="workspace">
          <View role="complementary" style={FILL} />
        </ExplorerFrame>
      </View>
    );
  }

  function dockWidth() {
    return host.querySelector('[role="complementary"]')?.getBoundingClientRect().width;
  }

  const intent = makeIntent();

  try {
    await act(async () => {
      root.render(
        <ViewportProvider>
          <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
            <MobilePanelsProvider>
              <Workspace />
            </MobilePanelsProvider>
          </ShellLayoutProvider>
        </ViewportProvider>,
      );
    });
    // Settled immediately on Frame 1 without waiting for an onLayout pass
    expect(dockWidth()).toBe(320);
    const initialRenderCount = workspaceRenders;
    const dock = host.querySelector('[role="complementary"]');

    await page.viewport(620, 600);
    await expect.poll(dockWidth).toBe(260);
    // Workspace itself did not subscribe to trailing layout; ExplorerFrame updated in place
    expect(workspaceRenders).toBe(initialRenderCount);
    expect(host.querySelector('[role="complementary"]')).toBe(dock);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("eliminates #9465 narrow-then-wide jump when opening Explorer on an 800px portrait viewport", async () => {
  await page.viewport(800, 1280);
  await expect.poll(() => Dimensions.get("window").width).toBe(800);
  const host = document.createElement("div");
  host.style.width = "100%";
  document.body.appendChild(host);
  const root = createRoot(host);

  function renderWithOpen(open: boolean) {
    return (
      <ViewportProvider>
        <ShellLayoutProvider
          intent={makeIntent({
            leadingWantedDocked: true,
            trailingWantedOpen: open,
          })}
          reconcileOverlayStore={false}
        >
          <MobilePanelsProvider>
            <View style={WORKSPACE_STYLE}>
              <View role="main" style={FILL} />
              <ExplorerFrame isWorkspaceActive persistenceKey="portrait-ws">
                <View role="complementary" style={FILL} />
              </ExplorerFrame>
            </View>
          </MobilePanelsProvider>
        </ShellLayoutProvider>
      </ViewportProvider>
    );
  }

  function dockWidth() {
    return host.querySelector('[role="complementary"]')?.getBoundingClientRect().width;
  }

  try {
    await act(async () => {
      root.render(renderWithOpen(false));
    });
    // Open Explorer in one commit: leading yields, Explorer lands directly at 320px (never 240px)
    await act(async () => {
      root.render(renderWithOpen(true));
    });
    expect(dockWidth()).toBe(320);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("applies minWidth non-destructively across tab switches and clamps live resize drags", async () => {
  await page.viewport(1200, 800);
  await expect.poll(() => Dimensions.get("window").width).toBe(1200);
  const host = document.createElement("div");
  host.style.cssText = "position: fixed; top: 0; left: 0; width: 1200px; height: 200px;";
  document.body.appendChild(host);
  const root = createRoot(host);

  function ExplorerWithStoreIntent({ minWidth }: { minWidth?: number }) {
    const storedWidth = useWorkspaceLayoutStore(
      (state) => state.explorerSidebarWidthByWorkspace["srv:ws"],
    );
    return (
      <ShellLayoutProvider
        intent={makeIntent({
          trailingPreferredWidth: storedWidth ?? 320,
          trailingMinWidth: minWidth ?? 240,
        })}
        reconcileOverlayStore={false}
      >
        <MobilePanelsProvider>
          <View style={WORKSPACE_STYLE}>
            <View role="main" style={FILL} />
            <ExplorerFrame isWorkspaceActive persistenceKey="srv:ws">
              <View role="complementary" style={FILL} />
            </ExplorerFrame>
          </View>
        </MobilePanelsProvider>
      </ShellLayoutProvider>
    );
  }

  function renderFrame(minWidth?: number) {
    return (
      <ViewportProvider>
        <ExplorerWithStoreIntent minWidth={minWidth} />
      </ViewportProvider>
    );
  }

  function dockWidth() {
    return host.querySelector('[role="complementary"]')?.getBoundingClientRect().width;
  }

  const session = cdp();
  function toPage(x: number, y: number): { x: number; y: number } {
    const frame = window.frameElement?.getBoundingClientRect();
    const scaleX = frame ? frame.width / window.innerWidth : 1;
    const scaleY = frame ? frame.height / window.innerHeight : 1;
    return {
      x: Math.round((frame?.left ?? 0) + x * scaleX),
      y: Math.round((frame?.top ?? 0) + y * scaleY),
    };
  }
  async function mouse(
    type: "mousePressed" | "mouseMoved" | "mouseReleased",
    x: number,
    y: number,
    buttons = type === "mouseReleased" ? 0 : 1,
  ) {
    await session.send("Input.dispatchMouseEvent", {
      type,
      ...toPage(x, y),
      button: "left",
      buttons,
      clickCount: 1,
    });
  }
  async function dragHandle(fromX: number, toX: number, y: number) {
    await mouse("mouseMoved", fromX, y, 0);
    await mouse("mousePressed", fromX, y, 1);
    const steps = 6;
    for (let step = 1; step <= steps; step++) {
      await mouse("mouseMoved", fromX + ((toX - fromX) * step) / steps, y, 1);
    }
    await mouse("mouseReleased", toX, y, 0);
  }

  try {
    // 1. Default without minWidth is 320px immediately on Frame 1
    await act(async () => {
      root.render(renderFrame(undefined));
    });
    expect(dockWidth()).toBe(320);
    expect(
      useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"],
    ).toBeUndefined();

    // 2. Large minWidth caps at containerWidth - 360 (1200 - 360 = 840) synchronously
    await act(async () => {
      root.render(renderFrame(1000));
    });
    expect(dockWidth()).toBe(840);
    expect(
      useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"],
    ).toBeUndefined();

    // 3. Switching to a panel with minWidth: 480 widens Explorer without persisting 480
    await act(async () => {
      root.render(renderFrame(480));
    });
    expect(dockWidth()).toBe(480);
    expect(
      useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"],
    ).toBeUndefined();

    // 4. Switching back to a panel without minWidth restores 320px
    await act(async () => {
      root.render(renderFrame(undefined));
    });
    expect(dockWidth()).toBe(320);

    // 5. Switch back to minWidth: 480 and drag narrower -> clamps at 480, does not clobber stored width
    await act(async () => {
      root.render(renderFrame(480));
    });
    expect(dockWidth()).toBe(480);

    const separator = host.querySelector(
      '[data-testid="workspace-explorer-sidebar-resize-handle"] [role="separator"]',
    );
    expect(separator).not.toBeNull();
    const firstRect = separator!.getBoundingClientRect();
    const startX = firstRect.left + firstRect.width / 2;
    const startY = firstRect.top + 20;

    await dragHandle(startX, startX + 120, startY);
    await expect.poll(dockWidth).toBe(480);
    expect(
      useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"],
    ).toBeUndefined();

    // 6. Drag wider (-80px) -> persists 560px and preserves across switching back to Files
    const secondRect = separator!.getBoundingClientRect();
    const secondX = secondRect.left + secondRect.width / 2;
    await dragHandle(secondX, secondX - 80, startY);
    await expect.poll(dockWidth).toBe(560);
    await expect
      .poll(() => useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"])
      .toBe(560);

    await act(async () => {
      root.render(renderFrame(undefined));
    });
    expect(dockWidth()).toBe(560);

    // 7. Switch back to minWidth: 480 from 560px and drag narrower past floor -> clamps and persists 480px
    await act(async () => {
      root.render(renderFrame(480));
    });
    expect(dockWidth()).toBe(560);
    const thirdRect = separator!.getBoundingClientRect();
    const thirdX = thirdRect.left + thirdRect.width / 2;
    await dragHandle(thirdX, thirdX + 150, startY);
    await expect.poll(dockWidth).toBe(480);
    await expect
      .poll(() => useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"])
      .toBe(480);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("waits for a fresh idle period before mounting each hidden native explorer", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const mounts: string[] = [];
  function Tree({ name }: { name: string }) {
    React.useLayoutEffect(() => {
      mounts.push(name);
    }, [name]);
    return <span>{name}</span>;
  }
  function show(name: string, requested = false) {
    act(() =>
      root.render(
        <ExplorerContent persistenceKey={name} defer requested={requested}>
          <Tree name={name} />
        </ExplorerContent>,
      ),
    );
  }
  async function waitForIdle() {
    await new Promise<void>((resolve) => requestIdleCallback(() => resolve()));
  }
  try {
    show("A");
    expect(mounts).toEqual([]);
    await expect
      .poll(async () => {
        await act(waitForIdle);
        return mounts;
      })
      .toEqual(["A"]);
    show("B");
    expect(host.textContent).toBe("");
    expect(mounts).toEqual(["A"]);
    show("C", true);
    expect(mounts).toEqual(["A", "C"]);
  } finally {
    act(() => root.unmount());
  }
});
