import { bySizing, controlSizingForLayout, TOUCH_TARGET } from "@/components/ui/control-sizing";
import { isWeb } from "@/constants/platform";
import { useIsCompactViewport } from "@/shell-layout/viewport-context";

export const FOOTER_HEIGHT = 75;

// A bar of icon buttons: touch-sized it is one touch target tall, like an iOS navigation bar.
export const BAR_HEIGHT = { touch: TOUCH_TARGET, pointer: 36 } as const;

// Shared header inner height from `md` up (excluding safe area insets and border).
// Used by both agent header (ScreenHeader) and explorer sidebar header
// This ensures both headers have the same visual height
export const HEADER_INNER_HEIGHT = BAR_HEIGHT[controlSizingForLayout(false)];
export const HEADER_INNER_HEIGHT_MOBILE = 56;
// Of the mobile row, this much is padding and icon chrome; the rest holds title text and scales with it.
const HEADER_MOBILE_TEXT_BLOCK = 28;
/** Compact header row height. The title block grows with the system font scale; 1x stays 56pt. */
export function compactHeaderInnerHeight(fontScale: number): number {
  const scale = Math.max(1, fontScale);
  return Math.ceil(
    HEADER_INNER_HEIGHT_MOBILE - HEADER_MOBILE_TEXT_BLOCK + HEADER_MOBILE_TEXT_BLOCK * scale,
  );
}
/** The tab rail and pane toolbars under the header. A breakpoint value for stylesheets. */
export const WORKSPACE_SECONDARY_HEADER_HEIGHT = bySizing(BAR_HEIGHT);
export const HEADER_TOP_PADDING_MOBILE = 8;

// Measured composer width; independent of the window's compact/wide breakpoint.
export const COMPACT_CONTENT_WIDTH = 500;

// Settings navigation can shrink below its preferred width to preserve the detail
// minimum. Both targets must fit before Settings shares width with app navigation.
export const SETTINGS_DESKTOP_SIDEBAR_WIDTH = 320;
export const SETTINGS_DESKTOP_DETAIL_MIN_WIDTH = 400;
export const SETTINGS_DESKTOP_SPLIT_MIN_WIDTH =
  SETTINGS_DESKTOP_SIDEBAR_WIDTH + SETTINGS_DESKTOP_DETAIL_MIN_WIDTH;

// Desktop app constants for macOS traffic light buttons
// These buttons (close/minimize/maximize) overlay the top-left corner
export const DESKTOP_TRAFFIC_LIGHT_WIDTH = 78;
export const DESKTOP_TRAFFIC_LIGHT_HEIGHT = 45;

// Custom desktop window controls (minimize/maximize/close) — top-right
export const DESKTOP_WINDOW_CONTROLS_HEIGHT = HEADER_INNER_HEIGHT;

export {
  getIsElectron as getIsElectronRuntime,
  getIsElectronMac as getIsElectronRuntimeMac,
} from "./platform";

/** Below md (600 points), sidebars overlay the workspace; wider layouts can dock them. */
export function isCompactBreakpoint(breakpoint: string | undefined): boolean {
  return breakpoint === "xs" || breakpoint === "sm";
}

/**
 * Reactive hook — re-renders the component when the atomic viewport crosses the 600pt boundary.
 * Always use this instead of reading UnistylesRuntime.breakpoint directly.
 */
export function useIsCompactFormFactor(): boolean {
  return useIsCompactViewport();
}

// SplitContainer relies on dnd-kit and DOM-backed accessibility helpers.
// Keep that capability distinct from desktop-width layout so touch tablets
// can use the desktop shell without entering web-only code paths.
export function supportsDesktopPaneSplits(): boolean {
  return isWeb;
}

/**
 * The wide layout that shows one pane's tabs and content directly. It stands in for the split
 * container where panes cannot split, so it paints the pane page the split container would.
 */
export function shouldRenderDesktopPaneFallback(input: {
  isCompact: boolean;
  supportsPaneSplits: boolean;
}): boolean {
  return !input.isCompact && !input.supportsPaneSplits;
}
