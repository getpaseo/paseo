import type { EdgeInsets } from "react-native-safe-area-context";
import {
  MIN_EXPLORER_SIDEBAR_WIDTH,
  MIN_WORKSPACE_BODY_WIDTH,
  resolveExplorerSidebarWidth,
} from "@/components/explorer-sidebar-layout";
import { controlSizingForLayout, resolveControlSizing } from "@/components/ui/control-geometry";
import {
  resolveToolbarStyle,
  resolveWideTopRowClearance,
} from "@/components/ui/toolbar-chrome-model";
import {
  BAR_HEIGHT,
  COMPACT_CONTENT_WIDTH,
  compactHeaderInnerHeight,
  HEADER_TOP_PADDING_MOBILE,
} from "@/constants/layout";
import {
  MAX_TABLET_COLUMN_WIDTH,
  MIN_TABLET_COLUMN_WIDTH,
  TABLET_CONTENT_WIDTH,
} from "./tablet-columns";
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store/state";
import {
  resolveDesktopDivisionLayout,
  type DesktopDivisionLayout,
  type WindowLayout,
} from "@/window-layout/model";
import { resolveBarUse, type VerticalBarUse } from "@/window-layout/vertical-bar-model";
import type {
  ActiveShellOverlay,
  CenterChromeGeometry,
  RegionPlacement,
  ShellChromeCorners,
  ShellChromeCornersLayout,
  ShellIntent,
  ShellLayout,
  ShellSidebarToggleOwner,
  ViewportSnapshot,
} from "./types";
import {
  isPhoneShell,
  MIN_DESKTOP_CENTER_WIDTH,
  resolveContentArea,
  ZERO_SAFE_AREA_INSETS,
} from "./viewport-model";

function toWindowLayout(viewport: ViewportSnapshot): WindowLayout | null {
  if (
    viewport.divisions.length === 0 &&
    viewport.verticalBarEdge === "none" &&
    viewport.verticalBar === null &&
    viewport.topBand === null &&
    viewport.occlusions.length === 0
  ) {
    return null;
  }
  return {
    bounds: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    verticalBarEdge: viewport.verticalBarEdge,
    verticalBar: viewport.verticalBar,
    occlusions: [...viewport.occlusions],
    divisions: [...viewport.divisions],
  };
}

function clampLeadingWidth(requestedWidth: number, usableWidth: number): number {
  const maximumVisibleWidth = Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, usableWidth - MIN_DESKTOP_CENTER_WIDTH),
  );
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(maximumVisibleWidth, requestedWidth));
}

function removeTopRightCorner(corners: ShellChromeCorners): ShellChromeCorners {
  if (corners === "both") return "top-left";
  if (corners === "top-right") return "none";
  return corners;
}

function includesCorner(corners: ShellChromeCorners, corner: "top-left" | "top-right"): boolean {
  return corners === "both" || corners === corner;
}

function resolveTopObstructionWidths(viewport: ViewportSnapshot): {
  topLeft: number;
  topRight: number;
} {
  let topLeft = 0;
  let topRight = viewport.topBand?.trailingObstruction?.width ?? 0;

  for (const rect of viewport.occlusions) {
    if (rect.y > 1 || rect.width <= 0 || rect.height <= 0) continue;
    if (rect.x <= 1) {
      topLeft = Math.max(topLeft, rect.width);
    } else if (rect.x + rect.width >= viewport.width - 1) {
      topRight = Math.max(topRight, rect.width);
    }
  }

  return { topLeft, topRight };
}

function resolveSizing({
  compact,
  touchPrimaryPointer,
}: {
  compact: boolean;
  touchPrimaryPointer: boolean | undefined;
}) {
  if (touchPrimaryPointer === undefined) {
    return controlSizingForLayout(compact);
  }
  return resolveControlSizing({ compactLayout: compact, touchPrimaryPointer });
}

function resolveEffectiveTrailingMinWidth(minWidth: number): number {
  if (Number.isFinite(minWidth) && minWidth > 0) {
    return Math.max(MIN_EXPLORER_SIDEBAR_WIDTH, minWidth);
  }
  return MIN_EXPLORER_SIDEBAR_WIDTH;
}

function resolveLeadingPlacement(input: {
  chromeEnabled: boolean;
  canDockSidebars: boolean;
  focusMode: boolean;
  leadingDocked: boolean;
}): RegionPlacement {
  if (!input.chromeEnabled) return "hidden";
  if (!input.canDockSidebars) return "overlay";
  if (input.focusMode) return "hidden";
  return input.leadingDocked ? "dock" : "overlay";
}

function resolveTrailingPlacement(input: {
  chromeEnabled: boolean;
  canDockSidebars: boolean;
  trailingDocked: boolean;
}): RegionPlacement {
  if (!input.chromeEnabled) return "hidden";
  if (input.trailingDocked) return "dock";
  return input.canDockSidebars ? "hidden" : "overlay";
}

function resolveTrailingWidth(input: {
  placement: RegionPlacement;
  tabletColumns?: boolean;
  canDockSidebars: boolean;
  contentAreaWidth: number;
  workspaceRowWidth: number;
  requestedWidth: number;
  minWidth: number;
}): number {
  if (input.placement === "dock") {
    return resolveExplorerSidebarWidth({
      requestedWidth: input.requestedWidth,
      containerWidth: input.workspaceRowWidth,
      tabletColumns: input.tabletColumns,
      minWidth: input.minWidth,
    });
  }
  return input.canDockSidebars ? 0 : input.contentAreaWidth;
}

function resolveEffectiveOverlay(input: {
  activeOverlay: ActiveShellOverlay;
  leadingPlacement: RegionPlacement;
  trailingPlacement: RegionPlacement;
}): ActiveShellOverlay {
  if (input.activeOverlay === "leading" && input.leadingPlacement === "overlay") {
    return "leading";
  }
  if (input.activeOverlay === "trailing" && input.trailingPlacement === "overlay") {
    return "trailing";
  }
  return "none";
}

function resolveLeadingInsets(input: {
  placement: RegionPlacement;
  surfaceTopInset: number;
  viewport: ViewportSnapshot;
}): Readonly<EdgeInsets> {
  if (input.placement === "hidden") return ZERO_SAFE_AREA_INSETS;
  if (input.placement === "dock") {
    return {
      top: input.surfaceTopInset,
      right: 0,
      bottom: input.viewport.safeArea.bottom,
      left: 0,
    };
  }
  return {
    top: input.viewport.safeArea.top,
    right: 0,
    bottom: input.viewport.safeArea.bottom,
    left: 0,
  };
}

function resolveTrailingInsets(input: {
  placement: RegionPlacement;
  surfaceTopInset: number;
  viewport: ViewportSnapshot;
}): Readonly<EdgeInsets> {
  if (input.placement === "hidden") return ZERO_SAFE_AREA_INSETS;
  if (input.placement === "dock") {
    return {
      top: input.surfaceTopInset,
      right: 0,
      bottom: input.viewport.safeArea.bottom,
      left: 0,
    };
  }
  return {
    top: input.viewport.safeArea.top,
    right: 0,
    bottom: input.viewport.safeArea.bottom,
    left: 0,
  };
}

function resolveChromeCorners(input: {
  canDockSidebars: boolean;
  chromeEnabled: boolean;
  focusMode: boolean;
  leadingDocked: boolean;
  trailingDocked: boolean;
  hasTopLeftWindowControls: boolean;
}): ShellChromeCornersLayout {
  const leadingOwnsTopLeft = input.leadingDocked && input.hasTopLeftWindowControls;
  const leading: ShellChromeCorners = leadingOwnsTopLeft ? "top-left" : "none";
  let contentShellCorners: ShellChromeCorners = "both";
  if (input.canDockSidebars && leadingOwnsTopLeft) {
    contentShellCorners = "top-right";
  }
  const trailing: ShellChromeCorners =
    input.trailingDocked && includesCorner(contentShellCorners, "top-right") ? "top-right" : "none";
  const center: ShellChromeCorners = input.trailingDocked
    ? removeTopRightCorner(contentShellCorners)
    : contentShellCorners;

  let sidebarToggleOwner: ShellSidebarToggleOwner = "none";
  if (input.chromeEnabled) {
    if (!input.canDockSidebars) {
      sidebarToggleOwner = "content";
    } else if (!input.focusMode) {
      sidebarToggleOwner = input.hasTopLeftWindowControls ? "window" : "content";
    }
  }

  return { leading, center, trailing, sidebarToggleOwner };
}

/**
 * Shared titlebar-height rule used by both `solveShellLayout` and `CompactHeader` so reserved
 * header height and rendered header height never diverge across bar poses.
 */
export function usesCompactHeaderTitlebarHeight(input: {
  inTopBand: boolean;
  inDesktopTitlebar: boolean;
  barUse: VerticalBarUse;
}): boolean {
  return input.inTopBand || input.inDesktopTitlebar || input.barUse !== "nothing";
}

function resolveCenterChrome(input: {
  viewport: ViewportSnapshot;
  intent: ShellIntent;
  canDockSidebars: boolean;
  centerWidth: number;
  centerTopInset: number;
  obstructions: { topLeft: number; topRight: number };
}): CenterChromeGeometry {
  const headerVariant =
    !input.canDockSidebars || input.centerWidth < COMPACT_CONTENT_WIDTH ? "compact" : "full";
  const showsTabRail = headerVariant === "full";
  const floatingHeader = !input.canDockSidebars && input.intent.floatingHeaderEligible;

  const wideSizing = resolveSizing({
    compact: false,
    touchPrimaryPointer: input.intent.touchPrimaryPointer,
  });
  const wideToolbarStyle = resolveToolbarStyle(wideSizing === "touch");
  const barUse = resolveBarUse(
    { viewport: input.viewport, canDockSidebars: input.canDockSidebars },
    "center",
  );
  const usesCompactTitlebarHeight = usesCompactHeaderTitlebarHeight({
    inTopBand: input.viewport.topBand !== null,
    inDesktopTitlebar:
      input.canDockSidebars && input.intent.hasTopLeftWindowControls && !input.intent.focusMode,
    barUse,
  });

  let headerHeight = input.canDockSidebars
    ? resolveWideTopRowClearance(input.centerTopInset, wideToolbarStyle)
    : input.centerTopInset + BAR_HEIGHT[wideSizing];
  if (headerVariant === "compact" && !usesCompactTitlebarHeight) {
    headerHeight =
      input.centerTopInset +
      HEADER_TOP_PADDING_MOBILE +
      compactHeaderInnerHeight(input.viewport.fontScale);
  }

  const centerTabRailObstruction =
    input.intent.focusMode && input.canDockSidebars
      ? input.obstructions.topLeft + input.obstructions.topRight
      : 0;

  return {
    width: input.centerWidth,
    headerVariant,
    headerHeight,
    showsTabRail,
    tabRailWidth: Math.max(0, input.centerWidth - centerTabRailObstruction),
    floatingHeader,
  };
}

function resolveLeadingVisibility(placement: RegionPlacement): {
  visible: boolean;
  interactive: boolean;
} {
  // An overlay host stays mounted and visible so MobilePanelOverlay can drive
  // opening/closing swipe gestures from its animated Reanimated position.
  if (placement === "dock" || placement === "overlay") {
    return { visible: true, interactive: true };
  }
  return { visible: false, interactive: false };
}

function resolveTrailingVisible(
  placement: RegionPlacement,
  effectiveOverlay: ActiveShellOverlay,
): boolean {
  if (placement === "dock") return true;
  if (placement === "overlay") return effectiveOverlay === "trailing";
  return false;
}

function resolveLeadingDockState(input: {
  canDockSidebars: boolean;
  usableWidth: number;
  division: DesktopDivisionLayout | null;
  trailingDocked: boolean;
  effectiveTrailingMinWidth: number;
  intent: ShellIntent;
}): {
  candidateLeadingWidth: number;
  leadingDocked: boolean;
  forceOverlay: boolean;
  widthLimit: number;
} {
  let requiredCenterAndTrailing = input.trailingDocked
    ? Math.max(
        input.intent.centerMinWidth,
        MIN_WORKSPACE_BODY_WIDTH + input.effectiveTrailingMinWidth,
      )
    : input.intent.centerMinWidth;

  let widthLimit = clampLeadingWidth(MAX_SIDEBAR_WIDTH, input.usableWidth);
  let candidateLeadingWidth = clampLeadingWidth(
    input.intent.leadingPreferredWidth,
    input.usableWidth,
  );
  if (input.intent.tabletColumns) {
    const reservedExplorerWidth = input.trailingDocked
      ? Math.max(input.effectiveTrailingMinWidth, MIN_TABLET_COLUMN_WIDTH)
      : 0;
    // In a two-column portrait window let the header compact. In three columns
    // prefer the explorer, moving navigation into a drawer before chat shrinks.
    requiredCenterAndTrailing = Math.max(
      input.intent.centerMinWidth,
      input.trailingDocked
        ? TABLET_CONTENT_WIDTH + reservedExplorerWidth
        : MIN_DESKTOP_CENTER_WIDTH,
    );
    const reservedWidth = Math.max(
      input.intent.centerMinWidth,
      TABLET_CONTENT_WIDTH + reservedExplorerWidth,
    );
    widthLimit = Math.max(
      MIN_TABLET_COLUMN_WIDTH,
      Math.min(MAX_TABLET_COLUMN_WIDTH, input.usableWidth - reservedWidth),
    );
    candidateLeadingWidth = Math.max(
      MIN_TABLET_COLUMN_WIDTH,
      Math.min(widthLimit, input.intent.leadingPreferredWidth),
    );
  }
  if (input.division) candidateLeadingWidth = input.division.sidebarWidth;

  const leadingFits =
    input.division !== null ||
    input.usableWidth - candidateLeadingWidth >= requiredCenterAndTrailing;

  const leadingMounted = input.intent.leadingMounted ?? true;
  const leadingDocked =
    input.canDockSidebars &&
    input.intent.chromeEnabled &&
    !input.intent.focusMode &&
    leadingMounted &&
    (input.division !== null || (input.intent.leadingWantedDocked && leadingFits));

  const forceOverlay =
    !input.canDockSidebars || (Boolean(input.intent.tabletColumns) && !leadingFits);
  if (forceOverlay && input.canDockSidebars) {
    // An overlay no longer competes with the content for space.
    candidateLeadingWidth = Math.max(
      MIN_TABLET_COLUMN_WIDTH,
      Math.min(input.intent.leadingPreferredWidth, MAX_TABLET_COLUMN_WIDTH),
    );
  }
  return { candidateLeadingWidth, leadingDocked, forceOverlay, widthLimit };
}

function resolveSurfaceGeometry(input: {
  viewport: ViewportSnapshot;
  contentAreaWidth: number;
  canDockSidebars: boolean;
  consumesWideTopInset: boolean;
}) {
  const surfaceConsumesTopInset = input.consumesWideTopInset && input.canDockSidebars;
  return {
    usableWidth: input.contentAreaWidth,
    surfaceTopInset: surfaceConsumesTopInset ? 0 : input.viewport.safeArea.top,
    regionHeight: Math.max(
      0,
      input.viewport.height - (surfaceConsumesTopInset ? input.viewport.safeArea.top : 0),
    ),
  };
}

/** Width in points of the divider painted over a docked panel's resizing edge. */
export const DOCK_DIVIDER_WIDTH = 1;

function resolveLeadingFooter(input: {
  leadingWidth: number;
  leadingInsets: Readonly<EdgeInsets>;
  canDockSidebars: boolean;
  hasDivision: boolean;
  touchPrimaryPointer: boolean | undefined;
}) {
  const leadingBorderWidth = input.canDockSidebars && !input.hasDivision ? DOCK_DIVIDER_WIDTH : 0;
  const footerRowWidth = Math.max(
    0,
    input.leadingWidth - input.leadingInsets.left - input.leadingInsets.right - leadingBorderWidth,
  );
  const footerSizing = resolveSizing({
    compact: !input.canDockSidebars,
    touchPrimaryPointer: input.touchPrimaryPointer,
  });
  return {
    footerRowWidth,
    footerSizing,
  };
}

/**
 * Pure synchronous top-down shell constraint solver.
 * Produces exact region placements, widths, partitioned insets, chrome variants,
 * tab-rail widths, and footer action splits in one pass before first paint.
 */
export function solveShellLayout(viewport: ViewportSnapshot, intent: ShellIntent): ShellLayout {
  const contentArea = resolveContentArea(viewport);
  const canDockSidebars = !isPhoneShell(viewport);
  const windowLayout = toWindowLayout(viewport);
  const { usableWidth, surfaceTopInset, regionHeight } = resolveSurfaceGeometry({
    viewport,
    contentAreaWidth: contentArea.width,
    canDockSidebars,
    consumesWideTopInset: Boolean(intent.consumesWideTopInset),
  });

  // 1. Hardware book-fold division (vertical hinge spanning viewport height)
  const division = canDockSidebars
    ? resolveDesktopDivisionLayout({
        geometry: windowLayout,
        windowWidth: viewport.width,
        windowHeight: viewport.height,
        leftInset: viewport.safeArea.left,
        rightInset: viewport.safeArea.right,
      })
    : null;

  // 2. Trailing and leading dock eligibility
  const trailingDocked =
    canDockSidebars && intent.chromeEnabled && !intent.focusMode && intent.trailingWantedOpen;
  const effectiveTrailingMinWidth = resolveEffectiveTrailingMinWidth(intent.trailingMinWidth);
  const { candidateLeadingWidth, leadingDocked, forceOverlay, widthLimit } =
    resolveLeadingDockState({
      canDockSidebars,
      usableWidth,
      division,
      trailingDocked,
      effectiveTrailingMinWidth,
      intent,
    });

  // 3. Exact synchronous placements and widths (top-down — zero onLayout required)
  const leadingPlacement = resolveLeadingPlacement({
    chromeEnabled: intent.chromeEnabled,
    canDockSidebars,
    focusMode: intent.focusMode,
    leadingDocked,
  });
  const leadingWidth = canDockSidebars ? candidateLeadingWidth : contentArea.width;

  // WindowLayoutDivisionGap reserves the hinge gap (plus the sidebar slot when hidden),
  // so a live division always constrains workspaceRowWidth to division.contentWidth.
  const workspaceRowWidth = division
    ? division.contentWidth
    : Math.max(0, usableWidth - (leadingDocked ? leadingWidth : 0));

  const trailingPlacement = resolveTrailingPlacement({
    chromeEnabled: intent.chromeEnabled,
    canDockSidebars,
    trailingDocked,
  });
  const trailingWidth = resolveTrailingWidth({
    placement: trailingPlacement,
    tabletColumns: intent.tabletColumns,
    canDockSidebars,
    contentAreaWidth: contentArea.width,
    workspaceRowWidth,
    requestedWidth: intent.trailingPreferredWidth,
    minWidth: effectiveTrailingMinWidth,
  });
  const centerWidth = Math.max(
    0,
    workspaceRowWidth - (trailingPlacement === "dock" ? trailingWidth : 0),
  );

  // 4. Overlay reconciliation, partitioned insets, and chrome ownership
  const effectiveOverlay = resolveEffectiveOverlay({
    activeOverlay: intent.activeOverlay,
    leadingPlacement,
    trailingPlacement,
  });
  const leadingInsets = resolveLeadingInsets({
    placement: leadingPlacement,
    surfaceTopInset,
    viewport,
  });
  const centerInsets: Readonly<EdgeInsets> = {
    top: surfaceTopInset,
    right: 0,
    bottom: viewport.safeArea.bottom,
    left: 0,
  };
  const trailingInsets = resolveTrailingInsets({
    placement: trailingPlacement,
    surfaceTopInset,
    viewport,
  });
  const chromeCorners = resolveChromeCorners({
    canDockSidebars,
    chromeEnabled: intent.chromeEnabled,
    focusMode: intent.focusMode,
    leadingDocked,
    trailingDocked,
    hasTopLeftWindowControls: intent.hasTopLeftWindowControls,
  });

  // 5. Center chrome, trailing tab rail, and leading footer actions
  const obstructions = resolveTopObstructionWidths(viewport);
  const centerChrome = resolveCenterChrome({
    viewport,
    intent,
    canDockSidebars,
    centerWidth,
    centerTopInset: centerInsets.top,
    obstructions,
  });
  const trailingTabRailObstruction = includesCorner(chromeCorners.trailing, "top-right")
    ? obstructions.topRight
    : 0;
  const trailingTabRailWidth = Math.max(0, trailingWidth - trailingTabRailObstruction);
  const leadingFooter = resolveLeadingFooter({
    leadingWidth,
    leadingInsets,
    canDockSidebars,
    hasDivision: division !== null,
    touchPrimaryPointer: intent.touchPrimaryPointer,
  });

  const leadingState = resolveLeadingVisibility(leadingPlacement);
  const trailingVisible = resolveTrailingVisible(trailingPlacement, effectiveOverlay);

  return {
    viewport,
    contentArea,
    canDockSidebars,
    division,
    effectiveOverlay,
    leading: {
      placement: leadingPlacement,
      toggleAsOverlay: forceOverlay,
      widthLimit,
      visible: leadingState.visible,
      interactive: leadingState.interactive && intent.chromeEnabled,
      width: leadingWidth,
      height: leadingPlacement === "dock" ? regionHeight : viewport.height,
      insets: leadingInsets,
      resizable: leadingPlacement === "dock" && division === null,
      ...leadingFooter,
    },
    center: {
      placement: "dock",
      visible: true,
      interactive: true,
      width: centerWidth,
      height: regionHeight,
      insets: centerInsets,
      chrome: centerChrome,
    },
    trailing: {
      placement: trailingPlacement,
      visible: trailingVisible,
      interactive: trailingVisible,
      width: trailingWidth,
      height: trailingPlacement === "dock" ? regionHeight : viewport.height,
      insets: trailingInsets,
      resizable: trailingPlacement === "dock",
      minWidth: effectiveTrailingMinWidth,
      containerWidth: workspaceRowWidth,
      tabRailWidth: trailingTabRailWidth,
      touchesVerticalBar: trailingPlacement !== "hidden" && viewport.verticalBarEdge === "trailing",
    },
    chromeCorners,
  };
}
