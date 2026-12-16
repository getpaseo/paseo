/**
 * How much of the desktop sidebar's height the top navigation block may take before it scrolls.
 * The default is the 50% cap the block always had; dragging the divider below it stores a
 * smaller share in app settings.
 */
export const DEFAULT_SIDEBAR_NAV_SHARE = 0.5;
export const MIN_SIDEBAR_NAV_SHARE = 0.1;
export const MAX_SIDEBAR_NAV_SHARE = 0.5;
/**
 * Vertical room reserved outside the desktop nav scroll block (top chrome, divider,
 * sticky filter bar, Workspaces header, first project + workspace row, and footer)
 * so short desktop viewports (e.g. 480px) keep the first workspace row fully visible.
 */
export const DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT = 276;

export function clampSidebarNavShare(share: number): number {
  return Math.min(MAX_SIDEBAR_NAV_SHARE, Math.max(MIN_SIDEBAR_NAV_SHARE, share));
}

/**
 * Cap the effective nav share on short desktop viewports without clobbering the
 * user's saved `sidebarNavShare` preference when the window grows taller again.
 */
export function effectiveSidebarNavShare(requestedShare: number, containerHeight: number): number {
  const clamped = clampSidebarNavShare(requestedShare);
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) {
    return clamped;
  }
  const usableShare = clampSidebarNavShare(
    (containerHeight - DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT) / containerHeight,
  );
  return Math.min(clamped, usableShare);
}

/** A stored share that is not a finite number falls back to the default; others are clamped. */
export function parseSidebarNavShare(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SIDEBAR_NAV_SHARE;
  }
  return clampSidebarNavShare(value);
}
