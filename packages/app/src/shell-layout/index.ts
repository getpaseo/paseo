export {
  resolveInitialWorkspaceLayoutMode,
  resolveWorkspaceLayoutMode,
  type WorkspaceLayoutMode,
} from "./layout-mode";
export {
  mobilePanelTargetToShellOverlay,
  ShellLayoutProvider,
  useCenterChromeLayout,
  useCenterRegionLayout,
  useIsLeadingResizeActive,
  useLeadingPresentation,
  useLeadingRegionLayout,
  useSetLeadingResizeActive,
  useShellChromeCorners,
  useShellLayout,
  useTrailingRegionLayout,
  type ShellLayoutProviderProps,
} from "./provider";
export { RegionSlot, type RegionSlotProps } from "./region-slot";
export { ResizableDockFrame, type ResizableDockFrameProps } from "./resizable-dock-frame";
export { solveShellLayout } from "./solver";
export { syncShellStoresForViewportWidth } from "./store-sync";
export type {
  ActiveShellOverlay,
  CenterChromeGeometry,
  CenterRegionGeometry,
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
  TrailingRegionGeometry,
  ViewportChromeObstruction,
  ViewportCornerObstruction,
  ViewportSnapshot,
} from "./types";
export {
  CompactViewportContext,
  useIsCompactViewport,
  useViewportSnapshot,
  ViewportContext,
} from "./viewport-context";
export { COMPACT_VIEWPORT_MAX_WIDTH, isCompactViewportWidth } from "./viewport-model";
