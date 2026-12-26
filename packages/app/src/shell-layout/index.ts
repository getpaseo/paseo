export {
  resolveInitialWorkspaceLayoutMode,
  resolveWorkspaceLayoutMode,
  type WorkspaceLayoutMode,
} from "./layout-mode";
export {
  mobilePanelTargetToShellOverlay,
  reconcileOverlayIntent,
  ShellLayoutFreezeBoundary,
  ShellLayoutProvider,
  shellOverlayToMobilePanelTarget,
  useCenterChromeLayout,
  useCenterRegionLayout,
  useContentArea,
  useContentAreaPadding,
  useEffectiveOverlay,
  useGetLeadingPresentation,
  useIsLeadingDocked,
  useIsLeadingResizeActive,
  useLeadingPresentation,
  useLeadingRegionLayout,
  useSetLeadingResizeActive,
  useShellChromeCorners,
  useShellLayout,
  useTrailingRegionLayout,
  type ShellLayoutProviderProps,
} from "./provider";
export { CenterSlot, RegionSlot, type CenterSlotProps, type RegionSlotProps } from "./region-slot";
export { ResizableDockFrame, type ResizableDockFrameProps } from "./resizable-dock-frame";
export { DOCK_DIVIDER_WIDTH, solveShellLayout } from "./solver";
export type {
  ActiveShellOverlay,
  CenterChromeGeometry,
  CenterRegionGeometry,
  ContentArea,
  LeadingRegionGeometry,
  NativeWindowGeometryEvent,
  RegionGeometry,
  RegionPlacement,
  ShellActionsPlacement,
  ShellChromeCorners,
  ShellChromeCornersLayout,
  ShellHeaderVariant,
  ShellIntent,
  ShellLayout,
  ShellSidebarToggleOwner,
  ShellStructuralLayout,
  TrailingRegionGeometry,
  ViewportChromeObstruction,
  ViewportCornerObstruction,
  ViewportSnapshot,
} from "./types";
export {
  CompactViewportContext,
  readCurrentViewportSnapshot,
  useIsCompactViewport,
  useViewportSnapshot,
  ViewportContext,
} from "./viewport-context";
export {
  COMPACT_VIEWPORT_MAX_WIDTH,
  INLINE_WORKSPACE_RENAME_MIN_WIDTH,
  isCompactViewportWidth,
  isPhoneShell,
  MIN_DESKTOP_CENTER_WIDTH,
  resolveContentArea,
  resolveContentAreaPadding,
  type HorizontalPadding,
} from "./viewport-model";
