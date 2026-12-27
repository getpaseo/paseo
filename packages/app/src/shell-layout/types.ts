import type { EdgeInsets } from "react-native-safe-area-context";
import type { ControlSizing } from "@/components/ui/control-geometry";
import type {
  DesktopDivisionLayout,
  TopBand,
  WindowLayout,
  WindowLayoutRect,
} from "@/window-layout/model";

/** Primitive 1: Single atomic snapshot of the physical window. One clock per platform. */
export interface ViewportSnapshot {
  readonly width: number;
  readonly height: number;
  readonly safeArea: Readonly<EdgeInsets>;
  readonly topBand: TopBand | null;
  readonly divisions: readonly WindowLayoutRect[];
  readonly verticalBarEdge: "none" | "leading" | "trailing";
  readonly verticalBar: WindowLayoutRect | null;
  readonly occlusions: readonly WindowLayoutRect[];
  readonly fontScale: number;
  readonly windowLayout?: WindowLayout | null;
}

/** Atomic geometry payload emitted by native `PaseoWindowLayout` (iOS and Android). */
export interface NativeWindowGeometryEvent extends WindowLayout {
  safeAreaInsets?: EdgeInsets | null;
  fontScale?: number | null;
}

export interface ViewportCornerObstruction {
  readonly width: number;
  readonly height: number;
}

export interface ViewportChromeObstruction {
  readonly topLeft: ViewportCornerObstruction | null;
  readonly topRight: ViewportCornerObstruction | null;
}

export type ShellChromeCorners = "none" | "top-left" | "top-right" | "both";
export type ShellSidebarToggleOwner = "none" | "window" | "content";
export type RegionPlacement = "dock" | "overlay" | "hidden";
export type ActiveShellOverlay = "none" | "leading" | "trailing";
export type ShellHeaderVariant = "compact" | "full";

/** Unified user and route intent — single input to the synchronous constraint solver. */
export interface ShellIntent {
  readonly chromeEnabled: boolean;
  readonly focusMode: boolean;
  readonly leadingWantedDocked: boolean;
  readonly leadingPreferredWidth: number;
  /** Keep readable text and touch-friendly sidebars in an iPad window. */
  readonly tabletColumns?: boolean;
  readonly trailingWantedOpen: boolean;
  readonly trailingPreferredWidth: number;
  readonly trailingMinWidth: number;
  /** Route-specific center minimum (e.g. split settings = 720, workspace = 0). */
  readonly centerMinWidth: number;
  /** Active overlay drawer when a region is not docked. */
  readonly activeOverlay: ActiveShellOverlay;
  readonly floatingHeaderEligible: boolean;
  readonly hasTopLeftWindowControls: boolean;
  /** True when the leading sidebar's Usage row is shown above the footer icon line. */
  readonly leadingUsageItemShown?: boolean;
  /** True when the leading region has been mounted for docked presentation (default true). */
  readonly leadingMounted?: boolean;
  /** Optional pointer-capability override for pure solver tests. */
  readonly touchPrimaryPointer?: boolean;
  /** True when the host surface consumes the top safe area while sidebars can dock. */
  readonly consumesWideTopInset?: boolean;
}

export interface RegionGeometry {
  readonly placement: RegionPlacement;
  readonly visible: boolean;
  readonly interactive: boolean;
  /** Exact allocated width in points — authoritative on Frame 1, no onLayout required. */
  readonly width: number;
  readonly height: number;
  /** Exact insets this region applies (already partitioned so no edge is double-counted). */
  readonly insets: Readonly<EdgeInsets>;
}

export interface LeadingRegionGeometry extends RegionGeometry {
  /** The drawer must overlay when a dock would crowd the content. */
  readonly toggleAsOverlay: boolean;
  /** Maximum leading width after allocating space to the other visible columns. */
  readonly widthLimit: number;
  readonly resizable: boolean;
  /** Inner width available to the footer icon line after insets and divider border. */
  readonly footerRowWidth: number;
  readonly footerSizing: ControlSizing;
}

export interface CenterChromeGeometry {
  readonly width: number;
  readonly headerVariant: ShellHeaderVariant;
  readonly headerHeight: number;
  readonly showsTabRail: boolean;
  readonly tabRailWidth: number;
  readonly floatingHeader: boolean;
}

export interface CenterRegionGeometry extends RegionGeometry {
  readonly chrome: CenterChromeGeometry;
}

export interface TrailingRegionGeometry extends RegionGeometry {
  readonly resizable: boolean;
  /** Minimum width enforced for the active trailing panel (used by resize clamping). */
  readonly minWidth: number;
  /** Total content row width shared by center and docked trailing (used for resize clamping). */
  readonly containerWidth: number;
  /** Exact width available to the trailing pane's tab rail after top-right chrome obstruction. */
  readonly tabRailWidth: number;
  /** True when the trailing vertical system bar sits flush against this region's outer edge. */
  readonly touchesVerticalBar: boolean;
}

export interface ShellChromeCornersLayout {
  readonly leading: ShellChromeCorners;
  readonly center: ShellChromeCorners;
  readonly trailing: ShellChromeCorners;
  readonly sidebarToggleOwner: ShellSidebarToggleOwner;
}

export interface ContentArea {
  readonly x: number;
  readonly width: number;
}

/** Primitive 2 output: everything the shell needs to paint in one single commit. */
export interface ShellLayout {
  readonly viewport: ViewportSnapshot;
  /** Horizontal band of the window between the horizontal safe-area columns. */
  readonly contentArea: ContentArea;
  /** Viewport constraint (`contentArea.width >= 600pt`): sidebars can dock beside content. */
  readonly canDockSidebars: boolean;
  readonly division: DesktopDivisionLayout | null;
  /** Effective overlay target reconciled synchronously against solved region placements. */
  readonly effectiveOverlay: ActiveShellOverlay;
  readonly leading: LeadingRegionGeometry;
  readonly center: CenterRegionGeometry;
  readonly trailing: TrailingRegionGeometry;
  readonly chromeCorners: ShellChromeCornersLayout;
}

/** Structural shell geometry without high-frequency overlay open/close state (`useEffectiveOverlay`). */
export type ShellStructuralLayout = Omit<ShellLayout, "effectiveOverlay">;
