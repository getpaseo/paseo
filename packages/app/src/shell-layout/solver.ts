import type { EdgeInsets } from "react-native-safe-area-context";
import { MIN_DESKTOP_CENTER_WIDTH } from "@/components/desktop-sidebar-layout";
import {
  MIN_EXPLORER_SIDEBAR_WIDTH,
  MIN_WORKSPACE_BODY_WIDTH,
  resolveExplorerSidebarWidth,
} from "@/components/explorer-sidebar-layout";
import {
  resolveSidebarFooterLayout,
  sidebarFooterActions,
} from "@/components/sidebar-footer-layout";
import {
  controlSizingForLayout,
  resolveControlSizing,
  TOOLBAR_CONTROL_SIZES,
} from "@/components/ui/control-geometry";
import {
  BAR_HEIGHT,
  COMPACT_CONTENT_WIDTH,
  HEADER_INNER_HEIGHT_MOBILE,
  HEADER_TOP_PADDING_MOBILE,
} from "@/constants/layout";
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store/state";
import { SPACING } from "@/styles/theme";
import {
  resolveDesktopDivisionLayout,
  resolveWorkspaceActionPlacement,
  type DesktopDivisionLayout,
  type WindowLayout,
} from "@/window-layout/model";
import type {
  ActiveShellOverlay,
  CenterChromeGeometry,
  RegionPlacement,
  ShellActionsPlacement,
  ShellChromeCorners,
  ShellChromeCornersLayout,
  ShellIntent,
  ShellLayout,
  ShellSidebarToggleOwner,
  ViewportSnapshot,
} from "./types";
import { isCompactViewportWidth, ZERO_SAFE_AREA_INSETS } from "./viewport-model";

const FOOTER_ROW_PADDING = SPACING[2];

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
  canDockSidebars: boolean;
  viewportWidth: number;
  workspaceRowWidth: number;
  requestedWidth: number;
  minWidth: number;
}): number {
  if (input.placement === "dock") {
    return resolveExplorerSidebarWidth({
      requestedWidth: input.requestedWidth,
      containerWidth: input.workspaceRowWidth,
      minWidth: input.minWidth,
    });
  }
  return input.canDockSidebars ? 0 : input.viewportWidth;
}

function resolveEffectiveOverlay(input: {
  activeOverlay: ActiveShellOverlay;
  leadingPlacement: RegionPlacement;
  leadingSuspended: boolean;
  trailingPlacement: RegionPlacement;
}): ActiveShellOverlay {
  if (
    input.activeOverlay === "leading" &&
    (input.leadingPlacement === "overlay" || input.leadingSuspended)
  ) {
    return "leading";
  }
  if (input.activeOverlay === "trailing" && input.trailingPlacement === "overlay") {
    return "trailing";
  }
  return "none";
}

function resolveLeadingInsets(input: {
  placement: RegionPlacement;
  suspended: boolean;
  canDockSidebars: boolean;
  surfaceTopInset: number;
  viewport: ViewportSnapshot;
}): Readonly<EdgeInsets> {
  if (input.placement === "hidden" && !input.suspended) return ZERO_SAFE_AREA_INSETS;
  if (input.placement === "dock") {
    return {
      top: input.surfaceTopInset,
      right: 0,
      bottom: input.viewport.safeArea.bottom,
      left: 0,
    };
  }
  return {
    top: input.viewport.windowSafeArea.top,
    right: input.canDockSidebars ? 0 : input.viewport.safeArea.right,
    bottom: input.viewport.safeArea.bottom,
    left: input.viewport.safeArea.left,
  };
}

function resolveTrailingInsets(input: {
  placement: RegionPlacement;
  surfaceTopInset: number;
  surfaceConsumesHorizontalInsets: boolean;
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
    top: input.viewport.windowSafeArea.top,
    right: input.surfaceConsumesHorizontalInsets ? 0 : input.viewport.safeArea.right,
    bottom: input.viewport.safeArea.bottom,
    left: input.surfaceConsumesHorizontalInsets ? 0 : input.viewport.safeArea.left,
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

function resolveCenterChrome(input: {
  viewport: ViewportSnapshot;
  intent: ShellIntent;
  canDockSidebars: boolean;
  centerWidth: number;
  centerTopInset: number;
  actionsPlacement: ShellActionsPlacement;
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
  const wideHeaderInnerHeight = BAR_HEIGHT[wideSizing];
  const usesCompactTitlebarHeight =
    input.viewport.topBand !== null ||
    (input.canDockSidebars && input.intent.hasTopLeftWindowControls && !input.intent.focusMode);

  let headerHeight = input.centerTopInset + wideHeaderInnerHeight;
  if (headerVariant === "compact" && !usesCompactTitlebarHeight) {
    headerHeight = input.centerTopInset + HEADER_TOP_PADDING_MOBILE + HEADER_INNER_HEIGHT_MOBILE;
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
    actionsPlacement: input.actionsPlacement,
  };
}

function resolveLeadingVisibility(input: {
  placement: RegionPlacement;
  suspended: boolean;
  suspendedVisible: boolean;
}): { visible: boolean; interactive: boolean } {
  if (input.suspended) {
    return { visible: input.suspendedVisible, interactive: true };
  }
  // An overlay host stays mounted and visible so MobilePanelOverlay can drive
  // opening/closing swipe gestures from its animated Reanimated position.
  if (input.placement === "dock" || input.placement === "overlay") {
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
}): { candidateLeadingWidth: number; leadingDocked: boolean } {
  const requiredCenterAndTrailing = input.trailingDocked
    ? Math.max(
        input.intent.centerMinWidth,
        MIN_WORKSPACE_BODY_WIDTH + input.effectiveTrailingMinWidth,
      )
    : input.intent.centerMinWidth;

  const candidateLeadingWidth = input.division
    ? input.division.sidebarWidth
    : clampLeadingWidth(input.intent.leadingPreferredWidth, input.usableWidth);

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

  return { candidateLeadingWidth, leadingDocked };
}

function resolveSurfaceGeometry(input: {
  viewport: ViewportSnapshot;
  canDockSidebars: boolean;
  actionsPlacement: ShellActionsPlacement;
  consumesWideTopInset: boolean;
}) {
  const surfaceConsumesHorizontalInsets =
    input.canDockSidebars || input.actionsPlacement === "vertical-bar";
  const surfaceConsumesTopInset = input.consumesWideTopInset && input.canDockSidebars;
  const horizontalInsetTotal = surfaceConsumesHorizontalInsets
    ? input.viewport.safeArea.left + input.viewport.safeArea.right
    : 0;
  return {
    surfaceConsumesHorizontalInsets,
    usableWidth: Math.max(0, input.viewport.width - horizontalInsetTotal),
    surfaceTopInset: surfaceConsumesTopInset ? 0 : input.viewport.safeArea.top,
    regionHeight: Math.max(
      0,
      input.viewport.height - (surfaceConsumesTopInset ? input.viewport.safeArea.top : 0),
    ),
  };
}

function resolveLeadingFooter(input: {
  leadingWidth: number;
  leadingInsets: Readonly<EdgeInsets>;
  canDockSidebars: boolean;
  hasDivision: boolean;
  touchPrimaryPointer: boolean | undefined;
  usageItemShown: boolean;
}) {
  const leadingBorderWidth = input.canDockSidebars && !input.hasDivision ? 1 : 0;
  const footerRowWidth = Math.max(
    0,
    input.leadingWidth - input.leadingInsets.left - input.leadingInsets.right - leadingBorderWidth,
  );
  const footerControlSize =
    TOOLBAR_CONTROL_SIZES[
      resolveSizing({
        compact: !input.canDockSidebars,
        touchPrimaryPointer: input.touchPrimaryPointer,
      })
    ];
  const footerLayout = resolveSidebarFooterLayout({
    rowWidth: footerRowWidth,
    controlSize: footerControlSize,
    rowPadding: FOOTER_ROW_PADDING,
    actions: sidebarFooterActions({ usageItemShown: input.usageItemShown }),
  });
  return {
    footerRowWidth,
    footerInlineActions: footerLayout.inline,
    footerOverflowActions: footerLayout.overflow,
  };
}

/**
 * Pure synchronous top-down shell constraint solver.
 * Produces exact region placements, widths, partitioned insets, chrome variants,
 * tab-rail widths, and footer action splits in one pass before first paint.
 */
export function solveShellLayout(viewport: ViewportSnapshot, intent: ShellIntent): ShellLayout {
  const canDockSidebars = !isCompactViewportWidth(viewport.width);
  const windowLayout = toWindowLayout(viewport);
  const actionsPlacement = resolveWorkspaceActionPlacement(windowLayout);
  const { surfaceConsumesHorizontalInsets, usableWidth, surfaceTopInset, regionHeight } =
    resolveSurfaceGeometry({
      viewport,
      canDockSidebars,
      actionsPlacement,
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
  const { candidateLeadingWidth, leadingDocked } = resolveLeadingDockState({
    canDockSidebars,
    usableWidth,
    division,
    trailingDocked,
    effectiveTrailingMinWidth,
    intent,
  });

  // 3. Exact synchronous placements and widths (top-down — zero onLayout required)
  const leadingSuspended = !canDockSidebars && intent.leadingSuspended;
  const leadingPlacement = resolveLeadingPlacement({
    chromeEnabled: intent.chromeEnabled,
    canDockSidebars,
    focusMode: intent.focusMode,
    leadingDocked,
  });
  const leadingWidth = canDockSidebars ? candidateLeadingWidth : viewport.width;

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
    canDockSidebars,
    viewportWidth: viewport.width,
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
    leadingSuspended,
    trailingPlacement,
  });
  const leadingInsets = resolveLeadingInsets({
    placement: leadingPlacement,
    suspended: leadingSuspended,
    canDockSidebars,
    surfaceTopInset,
    viewport,
  });
  const centerInsets: Readonly<EdgeInsets> = {
    top: surfaceTopInset,
    right: surfaceConsumesHorizontalInsets ? 0 : viewport.safeArea.right,
    bottom: viewport.safeArea.bottom,
    left: surfaceConsumesHorizontalInsets ? 0 : viewport.safeArea.left,
  };
  const trailingInsets = resolveTrailingInsets({
    placement: trailingPlacement,
    surfaceTopInset,
    surfaceConsumesHorizontalInsets,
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
    actionsPlacement,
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
    usageItemShown: Boolean(intent.leadingUsageItemShown),
  });

  const leadingState = resolveLeadingVisibility({
    placement: leadingPlacement,
    suspended: leadingSuspended,
    suspendedVisible: intent.leadingSuspendedVisible,
  });
  const trailingVisible = resolveTrailingVisible(trailingPlacement, effectiveOverlay);

  return {
    viewport,
    canDockSidebars,
    division,
    effectiveOverlay,
    leading: {
      placement: leadingPlacement,
      visible: leadingState.visible,
      interactive: leadingState.interactive && intent.chromeEnabled,
      width: leadingWidth,
      height: leadingPlacement === "dock" ? regionHeight : viewport.height,
      insets: leadingInsets,
      resizable: leadingPlacement === "dock" && division === null,
      suspended: leadingSuspended,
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
      containerWidth: workspaceRowWidth,
      tabRailWidth: trailingTabRailWidth,
    },
    chromeCorners,
  };
}
