import {
  MAX_TABLET_COLUMN_WIDTH,
  MIN_TABLET_COLUMN_WIDTH,
  TABLET_CONTENT_WIDTH,
} from "@/shell-layout/tablet-columns";

export const DEFAULT_EXPLORER_SIDEBAR_WIDTH = 320;
export const MIN_EXPLORER_SIDEBAR_WIDTH = 240;
export const MIN_WORKSPACE_BODY_WIDTH = 360;
export const EXPLORER_WORKSPACE_MIN_WIDTH = MIN_EXPLORER_SIDEBAR_WIDTH + MIN_WORKSPACE_BODY_WIDTH;

export function resolveExplorerSidebarWidth(input: {
  requestedWidth?: number;
  containerWidth: number;
  minWidth?: number;
  tabletColumns?: boolean;
}): number {
  "worklet";
  const requestedWidth = input.requestedWidth ?? DEFAULT_EXPLORER_SIDEBAR_WIDTH;
  const effectiveMinWidth =
    input.minWidth !== undefined && Number.isFinite(input.minWidth) && input.minWidth > 0
      ? Math.max(MIN_EXPLORER_SIDEBAR_WIDTH, input.minWidth)
      : MIN_EXPLORER_SIDEBAR_WIDTH;
  const maximumVisibleWidth =
    input.containerWidth > 0
      ? Math.max(MIN_EXPLORER_SIDEBAR_WIDTH, input.containerWidth - MIN_WORKSPACE_BODY_WIDTH)
      : Math.max(effectiveMinWidth, requestedWidth);
  if (input.tabletColumns && input.containerWidth > 0) {
    // At the narrowest split widths the hard workspace minimum wins.
    const minWidth = Math.min(
      maximumVisibleWidth,
      Math.max(MIN_TABLET_COLUMN_WIDTH, effectiveMinWidth),
    );
    const maxWidth = Math.min(MAX_TABLET_COLUMN_WIDTH, input.containerWidth - TABLET_CONTENT_WIDTH);
    return Math.max(minWidth, Math.min(requestedWidth, maxWidth));
  }
  const clampedMinWidth = Math.min(maximumVisibleWidth, effectiveMinWidth);
  return Math.max(clampedMinWidth, Math.min(maximumVisibleWidth, requestedWidth));
}
