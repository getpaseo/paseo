import { describe, expect, it } from "vitest";
import { solveShellLayout } from "./solver";
import type { ShellIntent, ViewportSnapshot } from "./types";
import { ZERO_SAFE_AREA_INSETS } from "./viewport-model";

function makeViewport(overrides: Partial<ViewportSnapshot> = {}): ViewportSnapshot {
  const safeArea = overrides.safeArea ?? ZERO_SAFE_AREA_INSETS;
  return {
    width: 1280,
    height: 800,
    safeArea,
    windowSafeArea: overrides.windowSafeArea ?? safeArea,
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
    leadingSuspended: false,
    leadingSuspendedVisible: false,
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
    expect(landscape.leading.footerInlineActions).toEqual([
      "add-project",
      "usage",
      "hosts",
      "help",
      "settings",
    ]);
    expect(landscape.leading.footerOverflowActions).toEqual([]);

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
    expect(folded.leading.insets).toEqual({ top: 32, right: 12, bottom: 20, left: 12 });
    expect(folded.center.insets).toEqual({ top: 32, right: 12, bottom: 20, left: 12 });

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
    expect(unfolded.leading.insets).toEqual({ top: 0, right: 0, bottom: 20, left: 0 });
    expect(unfolded.center.insets).toEqual({ top: 0, right: 0, bottom: 20, left: 0 });
    expect(unfolded.trailing.insets).toEqual({ top: 0, right: 0, bottom: 20, left: 0 });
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
    expect(layout.division).toEqual({ sidebarWidth: 465, gap: 21, contentWidth: 381 });
    expect(layout.leading.placement).toBe("dock");
    expect(layout.leading.width).toBe(465);
    expect(layout.leading.resizable).toBe(false);
    expect(layout.center.width).toBe(381);
    expect(layout.center.chrome.actionsPlacement).toBe("vertical-bar");
    expect(layout.center.chrome.headerVariant).toBe("compact");
    // In a topBand, CompactHeader uses the titlebar height (44 on touch) instead of 8 + 56.
    expect(layout.center.chrome.headerHeight).toBe(18 + 44);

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

  it("solves footer inline and overflow actions synchronously from leading width and usage flag", () => {
    // 200pt leading sidebar on touch (44pt controls, 8pt padding each side, 1px right border -> 199pt)
    const narrowTouch = solveShellLayout(
      makeViewport({ width: 600, height: 800 }),
      makeIntent({
        leadingPreferredWidth: 200,
        touchPrimaryPointer: true,
        leadingUsageItemShown: false,
      }),
    );
    expect(narrowTouch.leading.width).toBe(200);
    expect(narrowTouch.leading.footerRowWidth).toBe(199);
    expect(narrowTouch.leading.footerInlineActions).toEqual(["add-project", "hosts", "settings"]);
    expect(narrowTouch.leading.footerOverflowActions).toEqual(["usage", "help"]);

    const withoutUsage = solveShellLayout(
      makeViewport({ width: 600, height: 800 }),
      makeIntent({
        leadingPreferredWidth: 200,
        touchPrimaryPointer: true,
        leadingUsageItemShown: true,
      }),
    );
    expect(withoutUsage.leading.footerInlineActions).toEqual([
      "add-project",
      "hosts",
      "help",
      "settings",
    ]);
    expect(withoutUsage.leading.footerOverflowActions).toEqual([]);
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

  it("preserves suspended compact leading overlay behind pushed Settings screen", () => {
    const opening = solveShellLayout(
      makeViewport({ width: 420, height: 800 }),
      makeIntent({
        activeOverlay: "leading",
        leadingSuspended: true,
        leadingSuspendedVisible: true,
      }),
    );
    expect(opening.leading.placement).toBe("overlay");
    expect(opening.leading.suspended).toBe(true);
    expect(opening.leading.visible).toBe(true);
    expect(opening.effectiveOverlay).toBe("leading");

    const covered = solveShellLayout(
      makeViewport({
        width: 420,
        height: 800,
        safeArea: { top: 44, right: 12, bottom: 34, left: 12 },
        windowSafeArea: { top: 44, right: 12, bottom: 34, left: 12 },
      }),
      makeIntent({
        chromeEnabled: false,
        activeOverlay: "leading",
        leadingSuspended: true,
        leadingSuspendedVisible: false,
      }),
    );
    expect(covered.leading.suspended).toBe(true);
    expect(covered.leading.visible).toBe(false);
    expect(covered.leading.insets).toEqual({ top: 44, right: 12, bottom: 34, left: 12 });
    expect(covered.effectiveOverlay).toBe("leading");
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
    // Usable 1200, leading 320 -> remaining 880 >= 360 + 480 (840) -> leading docks!
    expect(layout.leading.placement).toBe("dock");
    expect(layout.trailing.placement).toBe("dock");
    expect(layout.trailing.width).toBe(480);
    // Center is 880 - 480 = 400 < 500 -> compact header immediately on Frame 1!
    expect(layout.center.width).toBe(400);
    expect(layout.center.chrome.headerVariant).toBe("compact");
  });
});
