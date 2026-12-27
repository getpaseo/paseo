import { MIN_DESKTOP_CENTER_WIDTH } from "@/shell-layout/viewport-model";
import { MIN_TABLET_COLUMN_WIDTH } from "@/shell-layout/tablet-columns";
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store";

export { MIN_DESKTOP_CENTER_WIDTH };

/**
 * The overlay sidebar starts at the window's left edge, over the workspace's safe-area padding, so
 * its content takes the left inset itself. The dock sits inside app chrome, which already pads it.
 */
export function resolveDesktopSidebarInsetLeft(input: {
  overlay: boolean;
  safeAreaLeft: number;
}): number {
  return input.overlay ? input.safeAreaLeft : 0;
}

/**
 * The overlay sidebar also starts at the window's top edge, over the layout surface's top padding,
 * so it takes the window's top inset. The dock reads the inset the surface leaves its content.
 */
export function resolveDesktopSidebarInsetTop(input: {
  overlay: boolean;
  safeAreaTop: number;
  windowSafeAreaTop: number;
}): number {
  return input.overlay ? input.windowSafeAreaTop : input.safeAreaTop;
}

function resolveDesktopPanelWidth(input: {
  requestedWidth: number;
  viewportWidth: number;
  minimumWidth: number;
  maximumWidth: number;
}): number {
  "worklet";
  const maximumVisibleWidth = Math.max(
    input.minimumWidth,
    Math.min(input.maximumWidth, input.viewportWidth - MIN_DESKTOP_CENTER_WIDTH),
  );
  return Math.max(input.minimumWidth, Math.min(maximumVisibleWidth, input.requestedWidth));
}

export function resolveDesktopSidebarWidth(input: {
  requestedWidth: number;
  viewportWidth: number;
  tabletWidthLimit?: number;
}): number {
  "worklet";
  if (input.tabletWidthLimit !== undefined) {
    return Math.max(
      MIN_TABLET_COLUMN_WIDTH,
      Math.min(input.tabletWidthLimit, input.requestedWidth),
    );
  }
  return resolveDesktopPanelWidth({
    ...input,
    minimumWidth: MIN_SIDEBAR_WIDTH,
    maximumWidth: MAX_SIDEBAR_WIDTH,
  });
}

export function resolveSidebarActivity(
  visible: boolean,
  compact: boolean,
  mobileActive: boolean,
): boolean {
  return visible && (!compact || mobileActive);
}
