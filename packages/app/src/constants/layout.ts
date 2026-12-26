import { bySizing, controlSizingForLayout, TOUCH_TARGET } from "@/components/ui/control-sizing";
import { supportsDesktopPaneSplits as presentationSupportsDesktopPaneSplits } from "@/constants/presentation";
import { useIsCompactViewport } from "@/shell-layout/viewport-context";

export const FOOTER_HEIGHT = 75;
/** Voice controls in their own row above the text field on narrow screens. */
export const VOICE_ROW_HEIGHT = 38;
// Voice panel beside the text field: three 44pt buttons, the level dots and padding.
export const VOICE_COLUMN_WIDTH = 208;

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

// A Settings list stays beside its open item only while the item's page keeps this much room.
export const SETTINGS_LIST_COLUMN_WIDTH = 320;
export const SETTINGS_ITEM_COLUMN_MIN_WIDTH = 640;
export const SETTINGS_LIST_AND_ITEM_MIN_WIDTH =
  SETTINGS_DESKTOP_SIDEBAR_WIDTH + SETTINGS_LIST_COLUMN_WIDTH + SETTINGS_ITEM_COLUMN_MIN_WIDTH;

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

// Keep splitting distinct from desktop-width layout: touch tablets use the desktop shell
// without split panes.
export function supportsDesktopPaneSplits(): boolean {
  return presentationSupportsDesktopPaneSplits;
}
