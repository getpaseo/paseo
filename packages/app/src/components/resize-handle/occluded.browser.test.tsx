/**
 * A browser page renders in its own surface above the app root and takes the presses over it.
 * The divider hit areas must stay reachable under it: they live in the overlay plane.
 */
import React, { act, useCallback, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions, View } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  clearResidentBrowserWebviewsForTests,
  presentBrowserWebview,
} from "@/desktop/browser/resident-webviews";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ExplorerFrame } from "@/screens/workspace/explorer-sidebar/frame";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { mouse } from "@/test/resize";
import { SplitResizeHandle } from "./split-handle";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// The browser page and the app row holding the divider, placed as the app places them: the
// page's surface is a fixed layer over the divider, painted after the app root.
const PAGE_STYLE = "position:fixed;left:200px;top:0;width:500px;height:400px";
const ROW_STYLE = "position:fixed;left:300px;top:40px;width:800px;height:300px;display:flex";
const PANE_STYLE = { width: 300, flex: "none" } as const;
const FILL = { flex: 1 };
const WORKSPACE_STYLE = { flexDirection: "row", height: 200 } as const;
const readContainerSize = () => 800;

const EXPLORER_INTENT: ShellIntent = {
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
};

function createPage(style: string): HTMLDivElement {
  const element = document.createElement("div");
  element.style.cssText = style;
  return element;
}

function presentSurface(browserId: string, pageElement: HTMLDivElement): void {
  presentBrowserWebview(browserId, document.createElement("div"), pageElement, pageElement, {
    mode: "responsive",
  });
}

/** Whether the presented browser surface covers the point and takes presses there. */
function pageCovers(x: number, y: number): boolean {
  const surface = document.querySelector<HTMLElement>("[data-paseo-browser-surface]");
  if (!surface || surface.getAttribute("aria-hidden") === "true") return false;
  const rect = surface.getBoundingClientRect();
  const inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  return inside && getComputedStyle(surface).pointerEvents === "auto";
}

/** A real mouse drag: press, move in six steps, release. */
async function dragHandle(fromX: number, toX: number, y: number): Promise<void> {
  await mouse("mouseMoved", fromX, y, 0);
  await mouse("mousePressed", fromX, y, 1);
  const steps = 6;
  for (let step = 1; step <= steps; step++) {
    await mouse("mouseMoved", fromX + ((toX - fromX) * step) / steps, y, 1);
  }
  await mouse("mouseReleased", toX, y, 0);
}

beforeEach(() => {
  useWorkspaceLayoutStore.setState({ explorerSidebarWidthByWorkspace: {} });
});

afterEach(() => {
  clearResidentBrowserWebviewsForTests();
});

function SplitRow({
  onPreview,
  onResize,
}: {
  onPreview: (groupId: string, sizes: number[]) => void;
  onResize: (groupId: string, sizes: number[]) => void;
}) {
  // The split handle measures its container synchronously on web, so the harness hands it the
  // row's width and binds the callbacks to the group the old `groupId` prop used to carry.
  const containerSize = useSharedValue(0);
  const handlePreview = useCallback(
    (nextSizes: number[]) => {
      "worklet";
      onPreview("group-a", nextSizes);
    },
    [onPreview],
  );
  const handleResize = useCallback(
    (nextSizes: number[]) => {
      onResize("group-a", nextSizes);
    },
    [onResize],
  );
  return (
    <>
      <div data-testid="pane" style={PANE_STYLE} />
      <SplitResizeHandle
        axis="horizontal"
        index={0}
        sizes={[0.5, 0.5]}
        containerSize={containerSize}
        measureContainerSize={readContainerSize}
        onPreview={handlePreview}
        onResize={handleResize}
      />
      <div style={FILL} />
    </>
  );
}

describe("split divider under a browser page", () => {
  let row: HTMLDivElement | undefined;
  let pageElement: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    row?.remove();
    row = undefined;
    pageElement?.remove();
    pageElement = undefined;
  });

  async function mountSplit(withPage: boolean) {
    const onPreview = vi.fn<(groupId: string, sizes: number[]) => void>();
    const onResize = vi.fn<(groupId: string, sizes: number[]) => void>();
    if (withPage) pageElement = createPage(PAGE_STYLE);
    row = document.createElement("div");
    row.style.cssText = ROW_STYLE;
    if (pageElement) document.body.append(pageElement, row);
    else document.body.append(row);
    if (pageElement) presentSurface("b1", pageElement);
    root = createRoot(row);
    await act(async () => root!.render(<SplitRow onPreview={onPreview} onResize={onResize} />));
    const hit = document.querySelector<HTMLElement>('[role="separator"]');
    expect(hit, "split divider hit area must exist").toBeTruthy();
    return { onPreview, onResize, hit: hit! };
  }

  it("[occluded] hit area sits over the browser page and follows the divider", async () => {
    const { hit } = await mountSplit(true);
    expect(pageCovers(598, 200), "precondition: the browser page covers the press point").toBe(
      true,
    );

    expect(document.elementFromPoint(598, 200), "hit area must sit over the page").toBe(hit);

    // The hit area follows the divider when the pane changes size without a React render.
    const pane = row!.querySelector('[data-testid="pane"]') as HTMLElement;
    await act(async () => {
      pane.style.width = "200px";
    });
    await expect.poll(() => document.elementFromPoint(498, 200), { timeout: 1_000 }).toBe(hit);
  });

  it("[occluded] a press on the divider under the page starts a drag and the drag takes effect", async () => {
    const { onPreview, onResize, hit } = await mountSplit(true);
    expect(pageCovers(598, 200), "precondition: the browser page covers the press point").toBe(
      true,
    );
    expect(document.elementFromPoint(598, 200), "hit area must sit over the page").toBe(hit);

    // A press at the divider under the page, dragged 80px right (0.1 of the 800px container).
    await mouse("mouseMoved", 598, 200, 0);
    await mouse("mousePressed", 598, 200, 1);
    await mouse("mouseMoved", 618, 200, 1);
    await mouse("mouseMoved", 638, 200, 1);
    await mouse("mouseMoved", 658, 200, 1);
    await mouse("mouseMoved", 678, 200, 1);
    await mouse("mouseReleased", 678, 200, 0);

    await expect.poll(() => onPreview.mock.calls.length, { timeout: 1_000 }).toBeGreaterThan(0);
    expect(onPreview.mock.calls.at(-1)?.[0]).toBe("group-a");
    expect(onPreview.mock.calls.at(-1)?.[1][0]).toBeCloseTo(0.6, 5);
    await expect.poll(() => onResize.mock.calls.length, { timeout: 1_000 }).toBeGreaterThan(0);
    expect(onResize.mock.calls.at(-1)?.[1][0]).toBeCloseTo(0.6, 5);
  });

  it("[control: no browser page] split divider drags at the same hit point", async () => {
    const { onPreview, onResize, hit } = await mountSplit(false);

    expect(document.elementFromPoint(598, 200), "hit area must sit at the divider").toBe(hit);

    const pane = row!.querySelector('[data-testid="pane"]') as HTMLElement;
    await act(async () => {
      pane.style.width = "200px";
    });
    await expect.poll(() => document.elementFromPoint(498, 200), { timeout: 1_000 }).toBe(hit);

    await mouse("mouseMoved", 498, 200, 0);
    await mouse("mousePressed", 498, 200, 1);
    await mouse("mouseMoved", 518, 200, 1);
    await mouse("mouseMoved", 538, 200, 1);
    await mouse("mouseMoved", 558, 200, 1);
    await mouse("mouseMoved", 578, 200, 1);
    await mouse("mouseReleased", 578, 200, 0);

    await expect.poll(() => onPreview.mock.calls.length, { timeout: 1_000 }).toBeGreaterThan(0);
    expect(onPreview.mock.calls.at(-1)?.[1][0]).toBeCloseTo(0.6, 5);
    await expect.poll(() => onResize.mock.calls.length, { timeout: 1_000 }).toBeGreaterThan(0);
    expect(onResize.mock.calls.at(-1)?.[1][0]).toBeCloseTo(0.6, 5);
  });
});

function ExplorerHarness() {
  const storedWidth = useWorkspaceLayoutStore(
    (state) => state.explorerSidebarWidthByWorkspace["srv:ws"],
  );
  const intent = useMemo<ShellIntent>(
    () => ({ ...EXPLORER_INTENT, trailingPreferredWidth: storedWidth ?? 320 }),
    [storedWidth],
  );
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
        <MobilePanelsProvider>
          <View style={WORKSPACE_STYLE}>
            <View role="main" style={FILL} />
            <ExplorerFrame isWorkspaceActive persistenceKey="srv:ws">
              <View role="complementary" style={FILL} />
            </ExplorerFrame>
          </View>
        </MobilePanelsProvider>
      </ShellLayoutProvider>
    </ViewportProvider>
  );
}

describe("Explorer sidebar divider under a browser page", () => {
  let host: HTMLDivElement | undefined;
  let pageElement: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    host?.remove();
    host = undefined;
    pageElement?.remove();
    pageElement = undefined;
  });

  async function mountExplorer(withPage: boolean) {
    await page.viewport(1200, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1200);
    useWorkspaceLayoutStore.setState({ explorerSidebarWidthByWorkspace: {} });
    if (withPage) {
      // The same browser surface: a fixed page covers the divider's press point (885, 20).
      pageElement = createPage("position:fixed;left:500px;top:0;width:700px;height:400px");
    }
    host = document.createElement("div");
    host.style.cssText = "position:fixed;left:0;top:0;width:1200px;height:200px";
    if (pageElement) document.body.append(pageElement, host);
    else document.body.append(host);
    if (pageElement) presentSurface("b2", pageElement);
    root = createRoot(host);
    await act(async () => root!.render(<ExplorerHarness />));
    const separator = document.querySelector<HTMLElement>(
      '[role="separator"][data-testid="workspace-explorer-sidebar-resize-handle"]',
    );
    expect(separator, "Explorer divider hit area must exist").not.toBeNull();
    const rect = separator!.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + 20;
    const dockWidth = () =>
      host!.querySelector('[role="complementary"]')?.getBoundingClientRect().width;
    return { separator: separator!, x, y, rect, dockWidth };
  }

  it("[occluded] hit area sits over the browser page", async () => {
    const { separator, x, y, rect } = await mountExplorer(true);

    expect(rect.width).toBe(10);
    expect(x).toBe(885);
    expect(pageCovers(x, y), "precondition: the browser page covers the press point").toBe(true);
    expect(document.elementFromPoint(x, y), "hit area must sit over the page").toBe(separator);
  });

  it("[occluded] a press on the Explorer divider under the page starts a drag and the drag takes effect", async () => {
    const { x, y, dockWidth, separator } = await mountExplorer(true);
    expect(pageCovers(x, y), "precondition: the browser page covers the press point").toBe(true);
    expect(document.elementFromPoint(x, y), "hit area must sit over the page").toBe(separator);
    expect(dockWidth()).toBe(320);

    // A press on the divider under the page, dragged 80px left (Explorer is on the right).
    await dragHandle(x, x - 80, y);
    await expect.poll(dockWidth, { timeout: 1_000 }).toBe(400);
    expect(useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"]).toBe(400);
  });

  it("[control: no browser page] Explorer sidebar divider drags at the same hit point", async () => {
    const { separator, x, y, dockWidth } = await mountExplorer(false);

    expect(document.elementFromPoint(x, y), "hit area must sit at the divider").toBe(separator);
    expect(dockWidth()).toBe(320);

    await dragHandle(x, x - 80, y);
    await expect.poll(dockWidth, { timeout: 1_000 }).toBe(400);
    expect(useWorkspaceLayoutStore.getState().explorerSidebarWidthByWorkspace["srv:ws"]).toBe(400);
  });
});
