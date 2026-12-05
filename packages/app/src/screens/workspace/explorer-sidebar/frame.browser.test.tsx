import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { beforeEach, expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { ExplorerFrame } from "./frame";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE_STYLE = { flexDirection: "row", height: 200 } as const;
const FILL = { flex: 1 };

beforeEach(() => {
  useWorkspaceLayoutStore.setState({ explorerSidebarWidthByWorkspace: {} });
});

it("measures dock allocation independently of the workspace owner", async () => {
  const host = document.createElement("div");
  host.style.width = "900px";
  document.body.appendChild(host);
  const root = createRoot(host);
  let workspaceRenders = 0;

  function Workspace() {
    workspaceRenders++;
    return (
      <View style={WORKSPACE_STYLE}>
        <View role="main" style={FILL} />
        <ExplorerFrame presentation="dock" isWorkspaceActive isOpen persistenceKey="workspace">
          <View role="complementary" style={FILL} />
        </ExplorerFrame>
      </View>
    );
  }

  function dockWidth() {
    return host.querySelector('[role="complementary"]')?.getBoundingClientRect().width;
  }

  try {
    await act(async () => {
      root.render(
        <MobilePanelsProvider>
          <Workspace />
        </MobilePanelsProvider>,
      );
    });
    await expect.poll(dockWidth).toBe(320);
    const initialRenderCount = workspaceRenders;
    const dock = host.querySelector('[role="complementary"]');
    host.style.width = "620px";
    await expect.poll(dockWidth).toBe(260);
    expect(workspaceRenders).toBe(initialRenderCount);
    expect(host.querySelector('[role="complementary"]')).toBe(dock);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("applies minWidth non-destructively across tab switches and clamps live resize drags", async () => {
  await page.viewport(1400, 800);
  const host = document.createElement("div");
  host.style.width = "1200px";
  document.body.appendChild(host);
  const root = createRoot(host);

  function renderFrame(minWidth?: number) {
    return (
      <MobilePanelsProvider>
        <View style={WORKSPACE_STYLE}>
          <View role="main" style={FILL} />
          <ExplorerFrame
            presentation="dock"
            isWorkspaceActive
            isOpen
            persistenceKey="srv:ws"
            minWidth={minWidth}
          >
            <View role="complementary" style={FILL} />
          </ExplorerFrame>
        </View>
      </MobilePanelsProvider>
    );
  }

  function dockWidth() {
    return host.querySelector('[role="complementary"]')?.getBoundingClientRect().width;
  }

  const session = cdp();
  function toPage(x: number, y: number): { x: number; y: number } {
    const frame = window.frameElement?.getBoundingClientRect();
    const scale = frame ? frame.width / window.innerWidth : 1;
    return { x: (frame?.left ?? 0) + x * scale, y: (frame?.top ?? 0) + y * scale };
  }
  async function mouse(
    type: "mousePressed" | "mouseMoved" | "mouseReleased",
    x: number,
    y: number,
  ) {
    await session.send("Input.dispatchMouseEvent", {
      type,
      ...toPage(x, y),
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
    });
  }

  try {
    // 1. Default without minWidth is 320px
    await act(async () => {
      root.render(renderFrame(undefined));
    });
    await expect.poll(dockWidth).toBe(320);
    expect(
      useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"],
    ).toBeUndefined();

    // 2. Switching to a panel with minWidth: 480 widens Explorer without persisting 480
    await act(async () => {
      root.render(renderFrame(480));
    });
    await expect.poll(dockWidth).toBe(480);
    expect(
      useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"],
    ).toBeUndefined();

    // 3. Switching back to a panel without minWidth restores 320px
    await act(async () => {
      root.render(renderFrame(undefined));
    });
    await expect.poll(dockWidth).toBe(320);

    // 4. Switch back to minWidth: 480 and drag narrower -> clamps at 480, does not clobber stored width
    await act(async () => {
      root.render(renderFrame(480));
    });
    await expect.poll(dockWidth).toBe(480);

    const separator = host.querySelector(
      '[data-testid="workspace-explorer-sidebar-resize-handle"] [role="separator"]',
    );
    expect(separator).not.toBeNull();
    const firstRect = separator!.getBoundingClientRect();
    const startX = firstRect.left + firstRect.width / 2;
    const startY = firstRect.top + 20;

    await mouse("mousePressed", startX, startY);
    await mouse("mouseMoved", startX + 120, startY);
    await expect.poll(dockWidth).toBe(480);
    await mouse("mouseReleased", startX + 120, startY);
    expect(
      useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"],
    ).toBeUndefined();

    // 5. Drag wider (-80px) -> persists 560px and preserves across switching back to Files
    const secondRect = separator!.getBoundingClientRect();
    const secondX = secondRect.left + secondRect.width / 2;
    await mouse("mousePressed", secondX, startY);
    await mouse("mouseMoved", secondX - 80, startY);
    await expect.poll(dockWidth).toBe(560);
    await mouse("mouseReleased", secondX - 80, startY);
    await expect
      .poll(() => useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"])
      .toBe(560);

    await act(async () => {
      root.render(renderFrame(undefined));
    });
    await expect.poll(dockWidth).toBe(560);

    // 6. Switch back to minWidth: 480 from 560px and drag narrower past floor -> clamps and persists 480px
    await act(async () => {
      root.render(renderFrame(480));
    });
    await expect.poll(dockWidth).toBe(560);
    const thirdRect = separator!.getBoundingClientRect();
    const thirdX = thirdRect.left + thirdRect.width / 2;
    await mouse("mousePressed", thirdX, startY);
    await mouse("mouseMoved", thirdX + 150, startY);
    await expect.poll(dockWidth).toBe(480);
    await mouse("mouseReleased", thirdX + 150, startY);
    await expect
      .poll(() => useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"])
      .toBe(480);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
