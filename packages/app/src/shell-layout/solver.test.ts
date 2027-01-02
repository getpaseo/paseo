import { describe, expect, it } from "vitest";
import { resolveWideTopRowClearance } from "@/components/ui/toolbar-chrome-model";
import { compactHeaderInnerHeight } from "@/constants/layout";
import { solveShellLayout } from "./solver";
import type { ShellIntent, ViewportSnapshot } from "./types";
import { ZERO_SAFE_AREA_INSETS } from "./viewport-model";

function makeViewport(overrides: Partial<ViewportSnapshot> = {}): ViewportSnapshot {
  const safeArea = overrides.safeArea ?? ZERO_SAFE_AREA_INSETS;
  return {
    width: 1280,
    height: 800,
    safeArea,
    topBand: null,
    divisions: [],
    verticalBarEdge: "none",
    verticalBar: null,
    occlusions: [],
    fontScale: 1,
    ...overrides,
  };
}

function makeIntent(overrides: Partial<ShellIntent> = {}): ShellIntent {
  return {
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
    touchPrimaryPointer: false,
    consumesWideTopInset: false,
    ...overrides,
  };
}

describe("solveShellLayout", () => {
  it("solves consistent non-negative geometry across 320..2560pt viewports", () => {
    const widths = [320, 375, 480, 540, 599, 600, 640, 744, 800, 920, 951, 1024, 1280, 1440, 2560];
    for (const width of widths) {
      const layout = solveShellLayout(
        makeViewport({ width, height: 900 }),
        makeIntent({ trailingWantedOpen: true }),
      );
      expect(layout.canDockSidebars).toBe(width >= 600);
      expect(layout.leading.width).toBeGreaterThanOrEqual(0);
      expect(layout.center.width).toBeGreaterThanOrEqual(0);
      expect(layout.trailing.width).toBeGreaterThanOrEqual(0);

      if (layout.canDockSidebars) {
        const dockedLeading = layout.leading.placement === "dock" ? layout.leading.width : 0;
        const dockedTrailing = layout.trailing.placement === "dock" ? layout.trailing.width : 0;
        expect(dockedLeading + layout.center.width + dockedTrailing).toBe(width);
        expect(layout.trailing.containerWidth).toBe(width - dockedLeading);
      } else {
        expect(layout.leading.placement).toBe("overlay");
        expect(layout.trailing.placement).toBe("overlay");
        expect(layout.center.width).toBe(width);
        expect(layout.center.chrome.headerVariant).toBe("compact");
        expect(layout.center.chrome.showsTabRail).toBe(false);
      }
    }
  });

  it("handles tablet landscape <-> portrait rotation (1280x800 <-> 800x1280) in one pass", () => {
    const intent = makeIntent({
      leadingWantedDocked: true,
      trailingWantedOpen: true,
      touchPrimaryPointer: true,
    });

    const landscape = solveShellLayout(makeViewport({ width: 1280, height: 800 }), intent);
    expect(landscape.canDockSidebars).toBe(true);
    expect(landscape.leading.placement).toBe("dock");
    expect(landscape.leading.width).toBe(320);
    expect(landscape.trailing.placement).toBe("dock");
    expect(landscape.trailing.width).toBe(320);
    expect(landscape.center.width).toBe(640);
    expect(landscape.center.chrome.headerVariant).toBe("full");
    expect(landscape.center.chrome.showsTabRail).toBe(true);
    expect(landscape.center.chrome.tabRailWidth).toBe(640);
    expect(landscape.leading.footerRowWidth).toBe(319);
    expect(landscape.leading.footerSizing).toBe("touch");

    const portrait = solveShellLayout(makeViewport({ width: 800, height: 1280 }), intent);
    expect(portrait.canDockSidebars).toBe(true);
    expect(portrait.leading.placement).toBe("overlay");
    expect(portrait.leading.width).toBe(320);
    expect(portrait.trailing.placement).toBe("dock");
    expect(portrait.trailing.width).toBe(320);
    expect(portrait.trailing.containerWidth).toBe(800);
    expect(portrait.center.width).toBe(480);
    expect(portrait.center.chrome.headerVariant).toBe("compact");
    expect(portrait.center.chrome.showsTabRail).toBe(false);

    const backToLandscape = solveShellLayout(makeViewport({ width: 1280, height: 800 }), intent);
    expect(backToLandscape.leading.placement).toBe("dock");
    expect(backToLandscape.center.width).toBe(640);
    expect(backToLandscape.center.chrome.headerVariant).toBe("full");
    expect(backToLandscape.center.chrome.tabRailWidth).toBe(640);
  });

  it("handles phone rotation crossing 600pt (540x1200 <-> 1200x540) without crushed panes", () => {
    const intent = makeIntent({
      leadingWantedDocked: true,
      trailingWantedOpen: true,
      floatingHeaderEligible: true,
      touchPrimaryPointer: true,
    });

    const portrait = solveShellLayout(
      makeViewport({
        width: 540,
        height: 1200,
        safeArea: { top: 44, right: 0, bottom: 34, left: 0 },
      }),
      intent,
    );
    expect(portrait.canDockSidebars).toBe(false);
    expect(portrait.leading.placement).toBe("overlay");
    expect(portrait.leading.width).toBe(540);
    expect(portrait.trailing.placement).toBe("overlay");
    expect(portrait.trailing.width).toBe(540);
    expect(portrait.center.width).toBe(540);
    expect(portrait.center.chrome.headerVariant).toBe("compact");
    expect(portrait.center.chrome.floatingHeader).toBe(true);
    expect(portrait.center.chrome.headerHeight).toBe(44 + 8 + 56);

    const landscape = solveShellLayout(
      makeViewport({
        width: 1200,
        height: 540,
        safeArea: { top: 0, right: 24, bottom: 20, left: 24 },
      }),
      intent,
    );
    expect(landscape.canDockSidebars).toBe(true);
    expect(landscape.leading.placement).toBe("dock");
    expect(landscape.leading.width).toBe(320);
    expect(landscape.trailing.placement).toBe("dock");
    expect(landscape.trailing.width).toBe(320);
    // Usable width is 1200 - 24 - 24 = 1152; 1152 - 320 - 320 = 512 >= 500
    expect(landscape.center.width).toBe(512);
    expect(landscape.center.chrome.headerVariant).toBe("full");
    expect(landscape.center.chrome.floatingHeader).toBe(false);
    expect(landscape.center.chrome.showsTabRail).toBe(true);
  });

  it("handles fold/unfold (480 <-> 1280) with partitioned insets", () => {
    const intent = makeIntent({
      leadingWantedDocked: true,
      trailingWantedOpen: true,
      consumesWideTopInset: true,
    });

    const folded = solveShellLayout(
      makeViewport({
        width: 480,
        height: 800,
        safeArea: { top: 32, right: 12, bottom: 20, left: 12 },
      }),
      intent,
    );
    expect(folded.canDockSidebars).toBe(false);
    expect(folded.contentArea).toEqual({ x: 12, width: 456 });
    expect(folded.leading.width).toBe(456);
    expect(folded.trailing.width).toBe(456);
    expect(folded.center.width).toBe(456);
    // WindowLayoutSurface and overlay RegionSlot consume horizontal insets once at the shell root.
    expect(folded.leading.insets).toEqual({
      top: 32,
      right: 0,
      bottom: 20,
      left: 0,
    });
    expect(folded.center.insets).toEqual({
      top: 32,
      right: 0,
      bottom: 20,
      left: 0,
    });

    const unfolded = solveShellLayout(
      makeViewport({
        width: 1280,
        height: 800,
        safeArea: { top: 32, right: 12, bottom: 20, left: 12 },
      }),
      intent,
    );
    expect(unfolded.canDockSidebars).toBe(true);
    // Wide web surface consumes top, left, and right; docked regions do not double-count them.
    expect(unfolded.leading.insets).toEqual({
      top: 0,
      right: 0,
      bottom: 20,
      left: 0,
    });
    expect(unfolded.center.insets).toEqual({
      top: 0,
      right: 0,
      bottom: 20,
      left: 0,
    });
    expect(unfolded.trailing.insets).toEqual({
      top: 0,
      right: 0,
      bottom: 20,
      left: 0,
    });
    expect(unfolded.leading.width + unfolded.center.width + unfolded.trailing.width).toBe(
      1280 - 12 - 12,
    );
  });

  it("eliminates #9465 and Capture C ping-pong on 800pt portrait Open Explorer", () => {
    const viewport = makeViewport({ width: 800, height: 1280 });
    const before = solveShellLayout(
      viewport,
      makeIntent({ leadingWantedDocked: true, trailingWantedOpen: false }),
    );
    expect(before.leading.placement).toBe("dock");
    expect(before.leading.width).toBe(320);
    expect(before.trailing.placement).toBe("hidden");
    expect(before.center.width).toBe(480);
    expect(before.center.chrome.headerVariant).toBe("compact");

    // Single toggle: leading yields to overlay, trailing immediately receives 320pt (never 240pt),
    // and center stays 480pt compact (never overshoots 560pt to flip full/tab-rail).
    const after = solveShellLayout(
      viewport,
      makeIntent({ leadingWantedDocked: true, trailingWantedOpen: true }),
    );
    expect(after.leading.placement).toBe("overlay");
    expect(after.leading.width).toBe(320);
    expect(after.trailing.placement).toBe("dock");
    expect(after.trailing.containerWidth).toBe(800);
    expect(after.trailing.width).toBe(320);
    expect(after.center.width).toBe(480);
    expect(after.center.chrome.headerVariant).toBe("compact");
    expect(after.center.chrome.showsTabRail).toBe(false);
  });

  it("solves hardware book-fold divisions, vertical bar, and topBand atomically (#8886)", () => {
    const viewport = makeViewport({
      width: 951,
      height: 669,
      safeArea: { top: 18, right: 84, bottom: 20, left: 0 },
      topBand: { top: 18, trailingObstruction: { width: 120, height: 44 } },
      verticalBarEdge: "trailing",
      verticalBar: { x: 875, y: 160, width: 44, height: 450 },
      divisions: [{ x: 465, y: 0, width: 21, height: 669 }],
    });

    // Even when leadingWantedDocked is false, a live book-fold division docks leading to division.sidebarWidth.
    const layout = solveShellLayout(
      viewport,
      makeIntent({
        leadingWantedDocked: false,
        trailingWantedOpen: false,
        touchPrimaryPointer: true,
      }),
    );
    expect(layout.division).toEqual({
      sidebarWidth: 465,
      gap: 21,
      contentWidth: 381,
    });
    expect(layout.leading.placement).toBe("dock");
    expect(layout.leading.width).toBe(465);
    expect(layout.leading.resizable).toBe(false);
    expect(layout.center.width).toBe(381);
    expect(layout.center.chrome.headerVariant).toBe("compact");
    // Wide touch top-band headers reserve 12pt clearance below 48pt pills (topInset + 58).
    expect(layout.center.chrome.headerHeight).toBe(18 + 58);

    // Entering focus mode hides the sidebar, but WindowLayoutDivisionGap still reserves
    // sidebarWidth + gap on a divided window, so center stays 381pt compact.
    const focusedOnDivision = solveShellLayout(
      viewport,
      makeIntent({
        focusMode: true,
        leadingWantedDocked: true,
        trailingWantedOpen: false,
        touchPrimaryPointer: true,
      }),
    );
    expect(focusedOnDivision.leading.placement).toBe("hidden");
    expect(focusedOnDivision.center.width).toBe(381);
    expect(focusedOnDivision.center.chrome.headerVariant).toBe("compact");
    expect(focusedOnDivision.center.chrome.showsTabRail).toBe(false);
  });

  it("keeps split-screen tab and overlay state consistent around the 600pt boundary (#11542)", () => {
    const narrowSplit = solveShellLayout(
      makeViewport({ width: 599, height: 900 }),
      makeIntent({ activeOverlay: "trailing", trailingWantedOpen: true }),
    );
    expect(narrowSplit.canDockSidebars).toBe(false);
    expect(narrowSplit.trailing.placement).toBe("overlay");
    expect(narrowSplit.effectiveOverlay).toBe("trailing");
    expect(narrowSplit.center.chrome.headerVariant).toBe("compact");

    const wideSplit = solveShellLayout(
      makeViewport({ width: 600, height: 900 }),
      makeIntent({ activeOverlay: "trailing", trailingWantedOpen: true }),
    );
    expect(wideSplit.canDockSidebars).toBe(true);
    expect(wideSplit.trailing.placement).toBe("dock");
    // Stale compact trailing overlay target is reconciled away synchronously on wide layouts.
    expect(wideSplit.effectiveOverlay).toBe("none");
    expect(wideSplit.leading.placement).toBe("overlay");
    expect(wideSplit.trailing.width).toBe(240);
    expect(wideSplit.center.width).toBe(360);
    expect(wideSplit.center.chrome.headerVariant).toBe("compact");
  });

  it("yields leading sidebar when Settings split requires centerMinWidth = 720", () => {
    const intent = makeIntent({
      leadingWantedDocked: true,
      leadingPreferredWidth: 320,
      centerMinWidth: 720,
    });

    const tight = solveShellLayout(makeViewport({ width: 751, height: 900 }), intent);
    expect(tight.leading.placement).toBe("overlay");
    expect(tight.center.width).toBe(751);

    const exact = solveShellLayout(makeViewport({ width: 1040, height: 900 }), intent);
    expect(exact.leading.placement).toBe("dock");
    expect(exact.leading.width).toBe(320);
    expect(exact.center.width).toBe(720);
  });

  it("hides docked sidebars in focus mode on wide viewports while keeping compact overlay available", () => {
    const wideFocused = solveShellLayout(
      makeViewport({
        width: 1280,
        height: 800,
        occlusions: [{ x: 0, y: 0, width: 78, height: 45 }],
      }),
      makeIntent({
        focusMode: true,
        leadingWantedDocked: true,
        trailingWantedOpen: true,
        activeOverlay: "leading",
        hasTopLeftWindowControls: true,
      }),
    );
    expect(wideFocused.leading.placement).toBe("hidden");
    expect(wideFocused.trailing.placement).toBe("hidden");
    expect(wideFocused.effectiveOverlay).toBe("none");
    expect(wideFocused.center.width).toBe(1280);
    expect(wideFocused.chromeCorners.sidebarToggleOwner).toBe("none");
    // In focus mode, the tab rail sits inside WindowChromeSafeArea(corners="both") and reserves top-left traffic lights.
    expect(wideFocused.center.chrome.tabRailWidth).toBe(1280 - 78);

    const compactFocused = solveShellLayout(
      makeViewport({ width: 420, height: 800 }),
      makeIntent({
        focusMode: true,
        activeOverlay: "leading",
      }),
    );
    expect(compactFocused.leading.placement).toBe("overlay");
    expect(compactFocused.effectiveOverlay).toBe("leading");
  });

  it("solves footer row width and sizing synchronously from leading width and pointer mode", () => {
    // 200pt leading sidebar on touch (1px right border -> 199pt)
    const narrowTouch = solveShellLayout(
      makeViewport({ width: 600, height: 800 }),
      makeIntent({
        leadingPreferredWidth: 200,
        touchPrimaryPointer: true,
      }),
    );
    expect(narrowTouch.leading.width).toBe(200);
    expect(narrowTouch.leading.footerRowWidth).toBe(199);
    expect(narrowTouch.leading.footerSizing).toBe("touch");

    const pointer = solveShellLayout(
      makeViewport({ width: 600, height: 800 }),
      makeIntent({
        leadingPreferredWidth: 200,
        touchPrimaryPointer: false,
      }),
    );
    expect(pointer.leading.footerRowWidth).toBe(199);
    expect(pointer.leading.footerSizing).toBe("pointer");
  });

  it("solves chromeCorners, sidebarToggleOwner, and trailing tabRailWidth with window controls", () => {
    const macDocked = solveShellLayout(
      makeViewport({
        width: 1280,
        height: 800,
        occlusions: [{ x: 0, y: 0, width: 78, height: 45 }],
      }),
      makeIntent({
        leadingWantedDocked: true,
        trailingWantedOpen: true,
        hasTopLeftWindowControls: true,
      }),
    );
    expect(macDocked.chromeCorners).toEqual({
      leading: "top-left",
      center: "none",
      trailing: "top-right",
      sidebarToggleOwner: "window",
    });

    const windowsDocked = solveShellLayout(
      makeViewport({
        width: 1280,
        height: 800,
        occlusions: [{ x: 1142, y: 0, width: 138, height: 36 }],
      }),
      makeIntent({
        leadingWantedDocked: true,
        trailingWantedOpen: true,
        hasTopLeftWindowControls: false,
      }),
    );
    expect(windowsDocked.chromeCorners).toEqual({
      leading: "none",
      center: "top-left",
      trailing: "top-right",
      sidebarToggleOwner: "content",
    });
    expect(windowsDocked.trailing.width).toBe(320);
    expect(windowsDocked.trailing.tabRailWidth).toBe(320 - 138);
  });

  it("keeps unsuspended compact overlay host visible when activeOverlay is none so opening swipes stay visible", () => {
    const idleCompact = solveShellLayout(
      makeViewport({ width: 420, height: 800 }),
      makeIntent({ activeOverlay: "none", chromeEnabled: true }),
    );
    expect(idleCompact.leading.placement).toBe("overlay");
    expect(idleCompact.leading.visible).toBe(true);
    expect(idleCompact.leading.interactive).toBe(true);

    const noChromeCompact = solveShellLayout(
      makeViewport({ width: 420, height: 800 }),
      makeIntent({ activeOverlay: "none", chromeEnabled: false }),
    );
    expect(noChromeCompact.leading.placement).toBe("hidden");
    expect(noChromeCompact.leading.visible).toBe(false);
    expect(noChromeCompact.leading.interactive).toBe(false);
  });

  it("respects custom trailingMinWidth for plugin panels and reflects reduced center width", () => {
    const layout = solveShellLayout(
      makeViewport({ width: 1200, height: 800 }),
      makeIntent({
        leadingWantedDocked: true,
        trailingWantedOpen: true,
        trailingPreferredWidth: 320,
        trailingMinWidth: 480,
      }),
    );
    // Usable 1200, leading 320 -> remaining 880 >= 400 + 480 (880) -> leading docks!
    expect(layout.leading.placement).toBe("dock");
    expect(layout.trailing.placement).toBe("dock");
    expect(layout.trailing.width).toBe(480);
    expect(layout.trailing.minWidth).toBe(480);
    // Center is 880 - 480 = 400 < 500 -> compact header immediately on Frame 1!
    expect(layout.center.width).toBe(400);
    expect(layout.center.chrome.headerVariant).toBe("compact");
  });

  it("sizes the compact header from the font scale for every reader of its height", () => {
    const solve = (fontScale: number) =>
      solveShellLayout(
        makeViewport({
          width: 400,
          height: 800,
          fontScale,
          safeArea: { ...ZERO_SAFE_AREA_INSETS, top: 24 },
        }),
        makeIntent({ leadingWantedDocked: false }),
      ).center.chrome.headerHeight;

    // top inset 24 + top padding 8 + row
    expect(solve(1)).toBe(24 + 8 + 56);
    expect(solve(2)).toBe(24 + 8 + 84);
    expect(solve(0.85)).toBe(solve(1));
    expect(solve(2)).toBe(24 + 8 + compactHeaderInnerHeight(2));
  });

  it("solves all four measured iPhone Duo poses with authoritative contentArea and phone shell in folded landscape", () => {
    const intent = makeIntent({
      leadingWantedDocked: true,
      trailingWantedOpen: false,
      floatingHeaderEligible: true,
      touchPrimaryPointer: true,
    });

    // 1. Folded portrait (466×678, trailing system column x: 382..466)
    const foldedPortrait = solveShellLayout(
      makeViewport({
        width: 466,
        height: 678,
        safeArea: { top: 26, right: 84, bottom: 26, left: 0 },
        verticalBarEdge: "trailing",
        verticalBar: { x: 396, y: 174, width: 44, height: 470 },
      }),
      intent,
    );
    expect(foldedPortrait.contentArea).toEqual({ x: 0, width: 382 });
    expect(foldedPortrait.canDockSidebars).toBe(false);
    expect(foldedPortrait.leading.placement).toBe("overlay");
    expect(foldedPortrait.leading.width).toBe(382);
    expect(foldedPortrait.leading.insets).toEqual({ top: 26, right: 0, bottom: 26, left: 0 });
    expect(foldedPortrait.trailing.placement).toBe("overlay");
    expect(foldedPortrait.trailing.width).toBe(382);
    expect(foldedPortrait.trailing.touchesVerticalBar).toBe(true);
    expect(foldedPortrait.trailing.insets).toEqual({ top: 26, right: 0, bottom: 26, left: 0 });
    expect(foldedPortrait.center.width).toBe(382);
    expect(foldedPortrait.center.insets).toEqual({ top: 26, right: 0, bottom: 26, left: 0 });
    expect(foldedPortrait.center.chrome.headerHeight).toBe(26 + 44);

    // 2. Folded landscape (678×466, leading system column x: 0..84 -> contentArea.width 594 < 600 -> phone shell)
    const foldedLandscape = solveShellLayout(
      makeViewport({
        width: 678,
        height: 466,
        safeArea: { top: 26, right: 0, bottom: 26, left: 84 },
        verticalBarEdge: "leading",
        verticalBar: { x: 26, y: 82, width: 44, height: 350 },
      }),
      intent,
    );
    expect(foldedLandscape.contentArea).toEqual({ x: 84, width: 594 });
    expect(foldedLandscape.canDockSidebars).toBe(false);
    expect(foldedLandscape.leading.placement).toBe("overlay");
    expect(foldedLandscape.leading.width).toBe(594);
    expect(foldedLandscape.leading.insets).toEqual({ top: 26, right: 0, bottom: 26, left: 0 });
    expect(foldedLandscape.trailing.placement).toBe("overlay");
    expect(foldedLandscape.trailing.width).toBe(594);
    expect(foldedLandscape.trailing.touchesVerticalBar).toBe(false);
    expect(foldedLandscape.trailing.insets).toEqual({ top: 26, right: 0, bottom: 26, left: 0 });
    expect(foldedLandscape.center.width).toBe(594);
    expect(foldedLandscape.center.insets).toEqual({ top: 26, right: 0, bottom: 26, left: 0 });
    expect(foldedLandscape.center.chrome.headerHeight).toBe(26 + 44);

    // 3. Unfolded landscape (951×669, trailing system column x: 867..951 -> contentArea.width 867 >= 600 -> wide shell)
    const unfoldedLandscape = solveShellLayout(
      makeViewport({
        width: 951,
        height: 669,
        safeArea: { top: 26, right: 84, bottom: 26, left: 0 },
        verticalBarEdge: "trailing",
        verticalBar: { x: 881, y: 124, width: 44, height: 511 },
      }),
      intent,
    );
    expect(unfoldedLandscape.contentArea).toEqual({ x: 0, width: 867 });
    expect(unfoldedLandscape.canDockSidebars).toBe(true);
    expect(unfoldedLandscape.leading.placement).toBe("dock");
    expect(unfoldedLandscape.leading.width).toBe(320);
    expect(unfoldedLandscape.trailing.placement).toBe("hidden");
    expect(unfoldedLandscape.trailing.touchesVerticalBar).toBe(false);
    expect(unfoldedLandscape.center.width).toBe(547);
    expect(unfoldedLandscape.center.chrome.headerHeight).toBe(26 + 58);

    // 3a. Unfolded landscape with docked Explorer: trailing dock touches the trailing vertical bar.
    const unfoldedLandscapeWithExplorer = solveShellLayout(
      makeViewport({
        width: 951,
        height: 669,
        safeArea: { top: 26, right: 84, bottom: 26, left: 0 },
        verticalBarEdge: "trailing",
        verticalBar: { x: 881, y: 124, width: 44, height: 511 },
      }),
      makeIntent({
        leadingWantedDocked: true,
        trailingWantedOpen: true,
      }),
    );
    expect(unfoldedLandscapeWithExplorer.trailing.placement).toBe("dock");
    expect(unfoldedLandscapeWithExplorer.trailing.touchesVerticalBar).toBe(true);

    // 3b. A dockable shell whose center narrows below 500pt (headerVariant: "compact",
    // barUse: "actions") reserves wide touch pill clearance (26 + 58) to match wide CompactHeader.
    const dockableNarrowCenter = solveShellLayout(
      makeViewport({
        width: 780,
        height: 669,
        safeArea: { top: 26, right: 84, bottom: 26, left: 0 },
        verticalBarEdge: "trailing",
        verticalBar: { x: 710, y: 124, width: 44, height: 511 },
      }),
      makeIntent({
        leadingWantedDocked: true,
        touchPrimaryPointer: true,
      }),
    );
    expect(dockableNarrowCenter.canDockSidebars).toBe(true);
    expect(dockableNarrowCenter.center.chrome.headerVariant).toBe("compact");
    expect(dockableNarrowCenter.center.chrome.headerHeight).toBe(26 + 58);

    // 4. Unfolded portrait (669×951, no vertical bar -> contentArea.width 669 >= 600 -> wide shell)
    const unfoldedPortrait = solveShellLayout(
      makeViewport({
        width: 669,
        height: 951,
        safeArea: { top: 26, right: 0, bottom: 26, left: 0 },
        topBand: { top: 26, trailingObstruction: { width: 144, height: 56 } },
        verticalBarEdge: "none",
        verticalBar: null,
        occlusions: [{ x: 525, y: 0, width: 144, height: 82 }],
      }),
      intent,
    );
    expect(unfoldedPortrait.center.chrome.headerHeight).toBe(84);

    // 5. iPad Pro 11" landscape (touchPrimaryPointer: true) reserves 12pt below 48pt pills,
    // while pointer desktop stays at 36pt.
    const ipadLandscape = solveShellLayout(
      makeViewport({
        width: 1210,
        height: 834,
        safeArea: { top: 24, right: 0, bottom: 20, left: 0 },
      }),
      makeIntent({ leadingWantedDocked: true, touchPrimaryPointer: true }),
    );
    expect(ipadLandscape.center.chrome.headerHeight).toBe(24 + 58);

    const desktopPointer = solveShellLayout(
      makeViewport({
        width: 1280,
        height: 800,
        safeArea: ZERO_SAFE_AREA_INSETS,
      }),
      makeIntent({ leadingWantedDocked: true, touchPrimaryPointer: false }),
    );
    expect(desktopPointer.center.chrome.headerHeight).toBe(36);
    expect(unfoldedPortrait.contentArea).toEqual({ x: 0, width: 669 });
    expect(unfoldedPortrait.canDockSidebars).toBe(true);
    expect(unfoldedPortrait.leading.placement).toBe("dock");
    expect(unfoldedPortrait.leading.width).toBe(269);
    expect(unfoldedPortrait.trailing.touchesVerticalBar).toBe(false);
    expect(unfoldedPortrait.center.width).toBe(400);
  });

  it("reserves wide touch top-row height for narrow dockable chat columns without Duo bars or top band", () => {
    for (const topInset of [0, 24, 32, 62]) {
      const layout = solveShellLayout(
        makeViewport({
          width: 669,
          height: 564,
          safeArea: { top: topInset, right: 0, bottom: 0, left: 0 },
        }),
        makeIntent({
          leadingWantedDocked: true,
          leadingPreferredWidth: 269,
          touchPrimaryPointer: true,
        }),
      );
      expect(layout.canDockSidebars).toBe(true);
      expect(layout.leading.placement).toBe("dock");
      expect(layout.center.width).toBe(400);
      expect(layout.center.chrome.headerVariant).toBe("compact");
      expect(layout.center.chrome.headerHeight).toBe(resolveWideTopRowClearance(topInset, "pill"));
    }
  });

  it("preserves wide-row alignment across chat width 499/500pt and window width 599/600pt boundaries", () => {
    const safeArea = { top: 32, right: 0, bottom: 0, left: 0 };
    const touchDocked = makeIntent({
      leadingWantedDocked: true,
      leadingPreferredWidth: 320,
      touchPrimaryPointer: true,
    });

    const chat499 = solveShellLayout(
      makeViewport({ width: 819, height: 1133, safeArea }),
      touchDocked,
    );
    expect(chat499.center.width).toBe(499);
    expect(chat499.center.chrome.headerVariant).toBe("compact");
    expect(chat499.center.chrome.headerHeight).toBe(resolveWideTopRowClearance(32, "pill"));

    const chat500 = solveShellLayout(
      makeViewport({ width: 820, height: 1133, safeArea }),
      touchDocked,
    );
    expect(chat500.center.width).toBe(500);
    expect(chat500.center.chrome.headerVariant).toBe("full");
    expect(chat500.center.chrome.headerHeight).toBe(resolveWideTopRowClearance(32, "pill"));

    const window599 = solveShellLayout(
      makeViewport({ width: 599, height: 900, safeArea }),
      makeIntent({
        leadingWantedDocked: true,
        leadingPreferredWidth: 200,
        touchPrimaryPointer: true,
      }),
    );
    expect(window599.canDockSidebars).toBe(false);
    expect(window599.center.chrome.headerVariant).toBe("compact");
    expect(window599.center.chrome.headerHeight).toBe(32 + 8 + 56);

    const window600 = solveShellLayout(
      makeViewport({ width: 600, height: 900, safeArea }),
      makeIntent({
        leadingWantedDocked: true,
        leadingPreferredWidth: 200,
        touchPrimaryPointer: true,
      }),
    );
    expect(window600.canDockSidebars).toBe(true);
    expect(window600.leading.placement).toBe("dock");
    expect(window600.center.width).toBe(400);
    expect(window600.center.chrome.headerVariant).toBe("compact");
    expect(window600.center.chrome.headerHeight).toBe(resolveWideTopRowClearance(32, "pill"));
  });

  it("leaves phone portrait, mouse-driven narrow dockable windows, and full-width headers unchanged", () => {
    const safeArea = { top: 32, right: 0, bottom: 0, left: 0 };

    const phone = solveShellLayout(
      makeViewport({
        width: 390,
        height: 844,
        safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
      }),
      makeIntent({ leadingWantedDocked: true, touchPrimaryPointer: true }),
    );
    expect(phone.canDockSidebars).toBe(false);
    expect(phone.center.chrome.headerVariant).toBe("compact");
    expect(phone.center.chrome.headerHeight).toBe(59 + 8 + 56);

    const pointerNarrow = solveShellLayout(
      makeViewport({ width: 669, height: 564, safeArea }),
      makeIntent({
        leadingWantedDocked: true,
        leadingPreferredWidth: 269,
        touchPrimaryPointer: false,
      }),
    );
    expect(pointerNarrow.canDockSidebars).toBe(true);
    expect(pointerNarrow.center.width).toBe(400);
    expect(pointerNarrow.center.chrome.headerVariant).toBe("compact");
    expect(pointerNarrow.center.chrome.headerHeight).toBe(32 + 8 + 56);

    const pointerWide = solveShellLayout(
      makeViewport({ width: 1280, height: 800, safeArea }),
      makeIntent({
        leadingWantedDocked: true,
        leadingPreferredWidth: 320,
        touchPrimaryPointer: false,
      }),
    );
    expect(pointerWide.center.chrome.headerVariant).toBe("full");
    expect(pointerWide.center.chrome.headerHeight).toBe(32 + 36);
  });
});

it("keeps the requested Explorer width when unfolding leaves no room for navigation", () => {
  const intent = makeIntent({
    leadingWantedDocked: true,
    leadingPreferredWidth: 320,
    trailingWantedOpen: true,
    trailingPreferredWidth: 320,
  });
  const narrow = solveShellLayout(makeViewport({ width: 1000, height: 800 }), intent);
  expect(narrow.leading.placement).toBe("overlay");
  expect(narrow.trailing.width).toBe(320);
  expect(narrow.center.width).toBe(680);
  const wide = solveShellLayout(makeViewport({ width: 1040, height: 800 }), intent);
  expect(wide.leading.placement).toBe("dock");
  expect(wide.trailing.width).toBe(320);
  expect(wide.center.width).toBe(400);
});
