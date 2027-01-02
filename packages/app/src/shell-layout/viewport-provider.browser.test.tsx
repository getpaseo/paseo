import React, { act, Profiler, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Dimensions, Text, View } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ScreenTitle } from "@/components/headers/screen-title";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import {
  HEADER_INNER_HEIGHT,
  HEADER_INNER_HEIGHT_MOBILE,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { AdaptiveWorkspaceChrome } from "@/screens/workspace/adaptive-workspace-chrome";
import {
  collectAllTabs,
  syncWorkspaceLayoutMode,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { WindowLayoutSurface } from "@/window-layout";
import { resolveWorkspaceLayoutMode } from "./layout-mode";
import { NativeViewportProviderView, type GeometryProbeProps } from "./native-viewport-provider";
import { ShellLayoutProvider, useShellLayout } from "./provider";
import { CenterSlot, RegionSlot, resolveCenterSlotPinnedWidth } from "./region-slot";
import type { NativeWindowGeometryEvent, ShellIntent } from "./types";
import { ViewportProvider } from "./viewport-provider";
import { useViewportSnapshot } from "./viewport-context";
import type { ViewportSnapshot } from "./types";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const NOOP = () => {};
const initialLayoutStoreState = useWorkspaceLayoutStore.getState();
let layoutModeProfilerCommits = 0;
function recordLayoutModeCommit() {
  layoutModeProfilerCommits += 1;
}

interface CommittedLayoutSnapshot {
  isCompact: boolean;
  layoutMode: string;
  sheetCount: number;
  hasPromotedTab: boolean;
}

function CommittedLayoutProbe({
  workspaceKey,
  sheetTabId,
  commits,
}: {
  workspaceKey: string;
  sheetTabId: string | null;
  commits: CommittedLayoutSnapshot[];
}) {
  const isCompact = useIsCompactFormFactor();
  const layoutMode = useWorkspaceLayoutStore((state) => state.layoutMode);
  const sheetCount = useWorkspaceLayoutStore(
    (state) => state.sheetsByWorkspace[workspaceKey]?.length ?? 0,
  );
  const layout = useWorkspaceLayoutStore((state) => state.layoutByWorkspace[workspaceKey]);
  const hasPromotedTab =
    sheetTabId !== null && layout
      ? collectAllTabs(layout.root).some((tab) => tab.tabId === sheetTabId)
      : false;
  useLayoutEffect(() => {
    commits.push({ isCompact, layoutMode, sheetCount, hasPromotedTab });
  });
  return <Text testID="layout-mode-probe">{layoutMode}</Text>;
}
const INITIAL_SAFE_AREA = { top: 20, right: 0, bottom: 10, left: 0 };
const INITIAL_SAFE_AREA_DUPLICATE = { top: 20, right: 0, bottom: 10, left: 0 };
const LANDSCAPE_HORIZONTAL_INSETS = { top: 20, right: 20, bottom: 10, left: 20 };

function isPairedCompactSnapshot(entry: ViewportSnapshot): boolean {
  return entry.width === 620 && entry.safeArea.left === 20 && entry.safeArea.right === 20;
}

function SyncedSafeAreaProvider({ children }: { children: ReactNode }) {
  const [insets, setInsets] = useState(INITIAL_SAFE_AREA);
  useLayoutEffect(() => {
    const subscription = Dimensions.addEventListener("change", ({ window }) => {
      setInsets(window.width === 620 ? LANDSCAPE_HORIZONTAL_INSETS : INITIAL_SAFE_AREA);
    });
    return () => subscription.remove();
  }, []);
  return <SafeAreaInsetsContext.Provider value={insets}>{children}</SafeAreaInsetsContext.Provider>;
}
const FALLBACK_SAFE_AREA = { top: 28, right: 0, bottom: 16, left: 0 };
const SURFACE_STYLE = { flex: 1 } as const;
const DUO_LANDSCAPE_ROOT_STYLE = { width: 678, height: 466, flexDirection: "row" } as const;
const DUO_INNER_STYLE = { flex: 1 } as const;
const CUTOUT_LANDSCAPE_ROOT_STYLE = { width: 867, height: 412, flexDirection: "row" } as const;
const CUTOUT_ROW_STYLE = { flex: 1, flexDirection: "row" } as const;
const CUTOUT_CENTER_HOST_STYLE = { flex: 1, minWidth: 0, flexDirection: "row" } as const;
const CUTOUT_DOCKED_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  leadingPreferredWidth: 260,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
  consumesWideTopInset: false,
};
const CUTOUT_UNDOCKED_INTENT: ShellIntent = {
  ...CUTOUT_DOCKED_INTENT,
  leadingWantedDocked: false,
};
const COMPACT_HEADER = <Text testID="vp-header-compact">compact</Text>;
const FULL_HEADER = <Text testID="vp-header-full">full</Text>;
const DIVISION_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  leadingPreferredWidth: 320,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
  consumesWideTopInset: false,
};

let activeGeometryEmitter: ((payload: NativeWindowGeometryEvent) => void) | null = null;
let headerCommits = 0;

function onHeaderRender() {
  headerCommits += 1;
}

function FakeGeometryProbe({ onGeometryChange }: GeometryProbeProps) {
  activeGeometryEmitter = (payload) =>
    onGeometryChange({
      nativeEvent: payload,
    } as Parameters<GeometryProbeProps["onGeometryChange"]>[0]);
  return null;
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

function screenTitleFontWeight(): string {
  const el = container.querySelector<HTMLElement>('[data-testid="screen-title-probe"]');
  if (!el) throw new Error("screen-title-probe is not mounted");
  return window.getComputedStyle(el).fontWeight;
}

function headerRowHeight(): number {
  const el = container.querySelector<HTMLElement>('[data-testid="header-row-box"]');
  if (!el) throw new Error("header-row-box is not mounted");
  return Math.round(el.getBoundingClientRect().height);
}

function surfacePadding(): { top: string; right: string } {
  const inner = container.querySelector<HTMLElement>('[data-testid="surface-inner"]');
  const surface = inner?.parentElement;
  if (!surface) throw new Error("WindowLayoutSurface is not mounted");
  const computed = window.getComputedStyle(surface);
  return { top: computed.paddingTop, right: computed.paddingRight };
}

function NativeGeometryHarness() {
  return (
    <SafeAreaInsetsContext.Provider value={INITIAL_SAFE_AREA}>
      <NativeViewportProviderView probeComponent={FakeGeometryProbe}>
        <WindowLayoutSurface compact={false} style={SURFACE_STYLE}>
          <View testID="surface-inner">
            <View testID="header-row-box">
              <SidebarHeaderRow icon={null} label="Workspaces" onPress={NOOP} variant="header" />
            </View>
            <ShellLayoutProvider intent={DIVISION_INTENT} reconcileOverlayStore={false}>
              <AdaptiveWorkspaceChrome compactHeader={COMPACT_HEADER}>
                {FULL_HEADER}
              </AdaptiveWorkspaceChrome>
            </ShellLayoutProvider>
          </View>
        </WindowLayoutSurface>
      </NativeViewportProviderView>
    </SafeAreaInsetsContext.Provider>
  );
}

afterEach(async () => {
  activeGeometryEmitter = null;
  headerCommits = 0;
  useWorkspaceLayoutStore.setState({
    layoutMode: initialLayoutStoreState.layoutMode,
    layoutByWorkspace: initialLayoutStoreState.layoutByWorkspace,
    sheetsByWorkspace: initialLayoutStoreState.sheetsByWorkspace,
  });
  await act(async () => root.render(null));
});

describe("ViewportProvider (web)", () => {
  it("switches ScreenTitle weight across the 600px compact boundary without rerendering on non-crossing resizes", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
    await act(async () => {
      root.render(
        <ViewportProvider>
          <View>
            <Profiler id="screen-title" onRender={onHeaderRender}>
              <ScreenTitle testID="screen-title-probe">Workspaces</ScreenTitle>
            </Profiler>
          </View>
        </ViewportProvider>,
      );
    });

    expect(screenTitleFontWeight()).toBe("300");
    const settledCommits = headerCommits;

    // Resizing width and height while staying on the wide side of 600px triggers zero rerenders.
    await page.viewport(900, 620);
    await expect.poll(() => Dimensions.get("window").width).toBe(900);
    expect(headerCommits).toBe(settledCommits);
    expect(screenTitleFontWeight()).toBe("300");

    // Crossing below 600px updates ScreenTitle weight to 400 in one commit.
    await page.viewport(480, 620);
    await expect.poll(() => screenTitleFontWeight()).toBe("400");
    expect(headerCommits).toBe(settledCommits + 1);

    // Crossing back to 600px returns to wide weight immediately.
    await page.viewport(600, 720);
    await expect.poll(() => screenTitleFontWeight()).toBe("300");
  });

  it("reacts to window resizes outside ViewportProvider (error-boundary fallback)", async () => {
    await page.viewport(900, 700);
    await expect.poll(() => Dimensions.get("window").width).toBe(900);
    await act(async () => {
      root.render(
        <View testID="header-row-box">
          <SidebarHeaderRow icon={null} label="Workspaces" onPress={NOOP} variant="header" />
        </View>,
      );
    });

    expect(headerRowHeight()).toBe(HEADER_INNER_HEIGHT);

    await page.viewport(420, 700);
    await expect.poll(() => headerRowHeight()).toBe(HEADER_INNER_HEIGHT_MOBILE);
  });
});

describe("NativeViewportProviderView", () => {
  it("publishes bounds, safe area, topBand, and divisions atomically to WindowLayoutSurface and AdaptiveWorkspaceChrome without mismatch-null", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
    await act(async () => {
      root.render(<NativeGeometryHarness />);
    });

    const foldEvent: NativeWindowGeometryEvent = {
      bounds: { x: 0, y: 0, width: 480, height: 800 },
      safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 },
      verticalBarEdge: "none",
      verticalBar: null,
      bottomClearance: 24,
      topBar: { x: 16, y: 18, width: 320, height: 44 },
      occlusions: [{ x: 336, y: 0, width: 144, height: 44 }],
      divisions: [],
      fontScale: 1.2,
    };

    await act(async () => {
      activeGeometryEmitter!(foldEvent);
    });

    // Single atomic commit: compact header height, topBand top inset (18px), and compact chrome
    // even while window.innerWidth is still 1280.
    expect(headerRowHeight()).toBe(HEADER_INNER_HEIGHT_MOBILE);
    expect(surfacePadding()).toEqual({ top: "18px", right: "0px" });
    expect(container.querySelector('[data-testid="vp-header-compact"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vp-header-full"]')).toBeNull();

    // Unfold to book-fold wide geometry (951x669 with vertical hinge at x=465, right inset=84):
    // division.contentWidth is 381 < 500 -> AdaptiveWorkspaceChrome stays compact (proving
    // zero #8886 mismatch-null window, which would have widened center to 547px and flipped full).
    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 951, height: 669 },
        safeAreaInsets: { top: 32, right: 84, bottom: 20, left: 0 },
        verticalBarEdge: "trailing",
        verticalBar: { x: 875, y: 160, width: 44, height: 450 },
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [{ x: 465, y: 0, width: 21, height: 669 }],
        fontScale: 1.2,
      });
    });

    expect(headerRowHeight()).toBe(HEADER_INNER_HEIGHT);
    expect(surfacePadding()).toEqual({ top: "32px", right: "84px" });
    expect(container.querySelector('[data-testid="vp-header-compact"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vp-header-full"]')).toBeNull();

    // Removing the division on the same 951x669 bounds widens center to 547px -> full header.
    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 951, height: 669 },
        safeAreaInsets: { top: 32, right: 84, bottom: 20, left: 0 },
        verticalBarEdge: "trailing",
        verticalBar: { x: 875, y: 160, width: 44, height: 450 },
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [],
        fontScale: 1.2,
      });
    });
    expect(container.querySelector('[data-testid="vp-header-full"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vp-header-compact"]')).toBeNull();
  });

  it("falls back cleanly to window dimensions and safe area when native module is unlinked", async () => {
    await page.viewport(500, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(500);
    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={FALLBACK_SAFE_AREA}>
          <NativeViewportProviderView probeComponent={null}>
            <WindowLayoutSurface compact={false} style={SURFACE_STYLE}>
              <View testID="surface-inner">
                <View testID="header-row-box">
                  <SidebarHeaderRow
                    icon={null}
                    label="Workspaces"
                    onPress={NOOP}
                    variant="header"
                  />
                </View>
              </View>
            </WindowLayoutSurface>
          </NativeViewportProviderView>
        </SafeAreaInsetsContext.Provider>,
      );
    });

    expect(headerRowHeight()).toBe(HEADER_INNER_HEIGHT_MOBILE);
    expect(surfacePadding()).toEqual({ top: "28px", right: "0px" });
  });

  it("aligns CompactViewportContext with ShellLayout.canDockSidebars and frames overlay RegionSlot inside contentArea on folded landscape Duo", async () => {
    await page.viewport(678, 466);
    await expect.poll(() => Dimensions.get("window").width).toBe(678);

    function DuoLandscapeProbe() {
      const isCompact = useIsCompactFormFactor();
      const layout = useShellLayout();
      return (
        <View testID="duo-window-root" style={DUO_LANDSCAPE_ROOT_STYLE}>
          <WindowLayoutSurface compact={isCompact} style={DUO_INNER_STYLE}>
            <RegionSlot geometry={layout.leading} testID="duo-leading-slot">
              <View testID="duo-leading-child" style={DUO_INNER_STYLE} />
            </RegionSlot>
            <View testID="duo-surface-inner" style={DUO_INNER_STYLE}>
              <Text testID="duo-compact-flag">{String(isCompact)}</Text>
              <Text testID="duo-can-dock">{String(layout.canDockSidebars)}</Text>
              <Text testID="duo-content-area">{JSON.stringify(layout.contentArea)}</Text>
              <Text testID="duo-safe-top">{String(layout.viewport.safeArea.top)}</Text>
            </View>
          </WindowLayoutSurface>
        </View>
      );
    }

    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={INITIAL_SAFE_AREA}>
          <NativeViewportProviderView probeComponent={FakeGeometryProbe}>
            <ShellLayoutProvider intent={DIVISION_INTENT} reconcileOverlayStore={false}>
              <DuoLandscapeProbe />
            </ShellLayoutProvider>
          </NativeViewportProviderView>
        </SafeAreaInsetsContext.Provider>,
      );
    });

    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 678, height: 466 },
        safeAreaInsets: { top: 0, right: 0, bottom: 34, left: 84 },
        verticalBarEdge: "leading",
        verticalBar: { x: 26, y: 82, width: 44, height: 350 },
        bottomClearance: 26,
        topBar: { x: 84, y: 26, width: 576.67, height: 44 },
        occlusions: [{ x: 0, y: 0, width: 84, height: 82 }],
        divisions: [],
        fontScale: 1,
      });
    });

    expect(container.querySelector('[data-testid="duo-compact-flag"]')?.textContent).toBe("true");
    expect(container.querySelector('[data-testid="duo-can-dock"]')?.textContent).toBe("false");
    expect(container.querySelector('[data-testid="duo-content-area"]')?.textContent).toBe(
      JSON.stringify({ x: 84, width: 594 }),
    );
    expect(container.querySelector('[data-testid="duo-safe-top"]')?.textContent).toBe("26");

    const windowRect = container
      .querySelector<HTMLElement>('[data-testid="duo-window-root"]')!
      .getBoundingClientRect();
    const leadingSlot = container.querySelector<HTMLElement>('[data-testid="duo-leading-slot"]')!;
    const leadingSlotRect = leadingSlot.getBoundingClientRect();
    const surfaceInnerRect = container
      .querySelector<HTMLElement>('[data-testid="duo-surface-inner"]')!
      .getBoundingClientRect();

    // Verify rendered screen coordinates (relative to the 678pt window root) so any double-inset
    // from an ancestor fails immediately.
    expect(Math.round(leadingSlotRect.left - windowRect.left)).toBe(84);
    expect(Math.round(leadingSlotRect.right - windowRect.left)).toBe(678);
    expect(window.getComputedStyle(leadingSlot).overflow).toBe("hidden");
    expect(Math.round(surfaceInnerRect.left - windowRect.left)).toBe(84);
    expect(Math.round(surfaceInnerRect.right - windowRect.left)).toBe(678);
  });

  it("syncs layoutMode and promotes compact sheets in a single commit on native geometry crossing", async () => {
    ensurePanelsRegistered();
    const workspaceKey = "srv:ws-sheet-promote";
    useWorkspaceLayoutStore.setState({
      layoutMode: "compact",
      layoutByWorkspace: {},
      sheetsByWorkspace: {},
    });
    const sheetTabId = useWorkspaceLayoutStore.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "notes.md" },
      intent: "reveal",
    });
    expect(sheetTabId).not.toBeNull();
    expect(useWorkspaceLayoutStore.getState().sheetsByWorkspace[workspaceKey]).toHaveLength(1);

    const commits: CommittedLayoutSnapshot[] = [];

    await page.viewport(466, 678);
    await expect.poll(() => Dimensions.get("window").width).toBe(466);

    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={INITIAL_SAFE_AREA}>
          <NativeViewportProviderView
            probeComponent={FakeGeometryProbe}
            onCanDockSidebarsChange={syncWorkspaceLayoutMode}
          >
            <Profiler id="layout-mode-sync" onRender={recordLayoutModeCommit}>
              <CommittedLayoutProbe
                workspaceKey={workspaceKey}
                sheetTabId={sheetTabId}
                commits={commits}
              />
            </Profiler>
          </NativeViewportProviderView>
        </SafeAreaInsetsContext.Provider>,
      );
    });

    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 466, height: 678 },
        safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 },
        verticalBarEdge: "none",
        verticalBar: null,
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [],
        fontScale: 1,
      });
    });

    commits.length = 0;
    layoutModeProfilerCommits = 0;

    // Widen across 600pt: layoutMode updates and the compact sheet promotes to a tab in ONE commit.
    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 951, height: 669 },
        safeAreaInsets: { top: 32, right: 0, bottom: 20, left: 0 },
        verticalBarEdge: "none",
        verticalBar: null,
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [],
        fontScale: 1,
      });
    });

    const expectedWideMode = resolveWorkspaceLayoutMode({ canDockSidebars: true });
    expect(layoutModeProfilerCommits).toBe(1);
    expect(commits).toEqual([
      { isCompact: false, layoutMode: expectedWideMode, sheetCount: 0, hasPromotedTab: true },
    ]);

    commits.length = 0;
    layoutModeProfilerCommits = 0;

    // Narrow back below 600pt: layoutMode returns to compact in ONE commit.
    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 466, height: 678 },
        safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 },
        verticalBarEdge: "none",
        verticalBar: null,
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [],
        fontScale: 1,
      });
    });

    expect(layoutModeProfilerCommits).toBe(1);
    expect(commits).toEqual([
      { isCompact: true, layoutMode: "compact", sheetCount: 0, hasPromotedTab: true },
    ]);
  });

  it("keeps compact mode and sheets intact when width and horizontal insets change together to stay compact", async () => {
    ensurePanelsRegistered();
    const workspaceKey = "srv:ws-web-stale-insets";
    useWorkspaceLayoutStore.setState({
      layoutMode: "compact",
      layoutByWorkspace: {},
      sheetsByWorkspace: {},
    });
    const sheetTabId = useWorkspaceLayoutStore.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "notes.md" },
      intent: "reveal",
    });
    expect(sheetTabId).not.toBeNull();

    const commits: CommittedLayoutSnapshot[] = [];

    const committedSnapshots: ViewportSnapshot[] = [];
    function SnapshotRecorder() {
      const snapshot = useViewportSnapshot();
      useLayoutEffect(() => {
        committedSnapshots.push(snapshot);
      }, [snapshot]);
      return null;
    }

    // Pair width 620pt with 40pt horizontal insets (= 580pt usable, < 600pt) in the same
    // Dimensions change batch so both updates commit together with no stale-inset promotion.
    await page.viewport(466, 678);
    await expect.poll(() => Dimensions.get("window").width).toBe(466);

    await act(async () => {
      root.render(
        <SyncedSafeAreaProvider>
          <ViewportProvider onCanDockSidebarsChange={syncWorkspaceLayoutMode}>
            <SnapshotRecorder />
            <CommittedLayoutProbe
              workspaceKey={workspaceKey}
              sheetTabId={sheetTabId}
              commits={commits}
            />
          </ViewportProvider>
        </SyncedSafeAreaProvider>,
      );
    });

    commits.length = 0;
    committedSnapshots.length = 0;

    await page.viewport(620, 678);
    await expect.poll(() => committedSnapshots.some(isPairedCompactSnapshot)).toBe(true);

    expect(useWorkspaceLayoutStore.getState().layoutMode).toBe("compact");
    expect(useWorkspaceLayoutStore.getState().sheetsByWorkspace[workspaceKey]).toHaveLength(1);
    expect(commits.every((entry) => entry.isCompact && entry.layoutMode === "compact")).toBe(true);
  });

  it("preserves ViewportSnapshot identity across unrelated parent rerenders with unchanged insets", async () => {
    const snapshots: ViewportSnapshot[] = [];
    function SnapshotProbe() {
      const snapshot = useViewportSnapshot();
      snapshots.push(snapshot);
      return <Text testID="snapshot-width">{String(snapshot.width)}</Text>;
    }

    await page.viewport(900, 700);
    await expect.poll(() => Dimensions.get("window").width).toBe(900);

    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={INITIAL_SAFE_AREA}>
          <ViewportProvider>
            <SnapshotProbe />
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>,
      );
    });

    const first = snapshots.at(-1);
    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={INITIAL_SAFE_AREA_DUPLICATE}>
          <ViewportProvider>
            <SnapshotProbe />
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>,
      );
    });

    expect(snapshots.at(-1)).toBe(first);
  });

  it("aligns WindowLayoutSurface and CenterSlot pinned width across landscape cutout orientations and docked states without double-padding", async () => {
    await page.viewport(915, 412);
    await expect.poll(() => Dimensions.get("window").width).toBe(915);

    function CutoutLandscapeProbe({ intent }: { intent: ShellIntent }) {
      return (
        <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
          <CutoutLandscapeInner />
        </ShellLayoutProvider>
      );
    }

    function CutoutLandscapeInner() {
      const isCompact = useIsCompactFormFactor();
      const layout = useShellLayout();
      const leadingStyle = useMemo(
        () =>
          layout.leading.placement === "dock" ? { width: layout.leading.width } : DUO_INNER_STYLE,
        [layout.leading.placement, layout.leading.width],
      );
      const nativePinnedWidth = resolveCenterSlotPinnedWidth({
        alreadyPinned: false,
        nativePlatform: true,
        isLeadingResizing: false,
        containerWidth: layout.trailing.containerWidth,
      });
      return (
        <View testID="cutout-window-root" style={CUTOUT_LANDSCAPE_ROOT_STYLE}>
          <WindowLayoutSurface compact={isCompact} style={CUTOUT_ROW_STYLE}>
            <RegionSlot geometry={layout.leading} testID="cutout-leading-slot">
              <View style={leadingStyle} />
            </RegionSlot>
            <View testID="cutout-center-host" style={CUTOUT_CENTER_HOST_STYLE}>
              <CenterSlot testID="cutout-center-slot">
                <Text testID="cutout-pinned-width">{String(nativePinnedWidth)}</Text>
              </CenterSlot>
            </View>
          </WindowLayoutSurface>
        </View>
      );
    }

    const measure = () => {
      const rootRect = container
        .querySelector<HTMLElement>('[data-testid="cutout-window-root"]')!
        .getBoundingClientRect();
      const centerRect = container
        .querySelector<HTMLElement>('[data-testid="cutout-center-slot"]')!
        .getBoundingClientRect();
      const pinnedWidth = Number(
        container.querySelector('[data-testid="cutout-pinned-width"]')?.textContent,
      );
      return {
        leftOffset: Math.round(centerRect.left - rootRect.left),
        rightEdge: Math.round(centerRect.right - rootRect.left),
        centerWidth: Math.round(centerRect.width),
        pinnedWidth,
      };
    };

    const renderHarness = async (intent: ShellIntent) => {
      await act(async () => {
        root.render(
          <SafeAreaInsetsContext.Provider value={INITIAL_SAFE_AREA}>
            <NativeViewportProviderView probeComponent={FakeGeometryProbe}>
              <CutoutLandscapeProbe intent={intent} />
            </NativeViewportProviderView>
          </SafeAreaInsetsContext.Provider>,
        );
      });
    };

    // 1. Landscape with left camera cutout (48pt) + right nav bar already consumed by content
    // margin (view width = 867pt, remaining safeArea = { left: 48, right: 0 }), sidebar undocked.
    await renderHarness(CUTOUT_UNDOCKED_INTENT);
    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 867, height: 412 },
        safeAreaInsets: { top: 24, right: 0, bottom: 0, left: 48 },
        verticalBarEdge: "none",
        verticalBar: null,
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [],
        fontScale: 1,
      });
    });
    expect(measure()).toEqual({
      leftOffset: 48,
      rightEdge: 867,
      centerWidth: 819,
      pinnedWidth: 819,
    });

    // 2. Same left-cutout landscape with docked leading sidebar (260pt).
    await renderHarness(CUTOUT_DOCKED_INTENT);
    expect(measure()).toEqual({
      leftOffset: 308,
      rightEdge: 867,
      centerWidth: 559,
      pinnedWidth: 559,
    });

    // 3. Reverse landscape: left nav bar consumed by content margin, right camera cutout (48pt).
    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 867, height: 412 },
        safeAreaInsets: { top: 24, right: 48, bottom: 0, left: 0 },
        verticalBarEdge: "none",
        verticalBar: null,
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [],
        fontScale: 1,
      });
    });
    expect(measure()).toEqual({
      leftOffset: 260,
      rightEdge: 819,
      centerWidth: 559,
      pinnedWidth: 559,
    });

    // 4. Non-cutout docked landscape (left: 0, right: 0).
    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 867, height: 412 },
        safeAreaInsets: { top: 24, right: 0, bottom: 20, left: 0 },
        verticalBarEdge: "none",
        verticalBar: null,
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [],
        fontScale: 1,
      });
    });
    expect(measure()).toEqual({
      leftOffset: 260,
      rightEdge: 867,
      centerWidth: 607,
      pinnedWidth: 607,
    });
  });
});
