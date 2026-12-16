/**
 * Vertical room the desktop sidebar keeps outside its nav block: top chrome, the nav divider, the
 * pinned filter bar, the Workspaces header, the first project and workspace row, and the footer.
 * Below this, the nav block gives way so the first workspace row is never cut off.
 */
export const DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT = 276;

/** The nav block's usual cap, and the least it may shrink to, as shares of the sidebar's height. */
const NAV_MAX_SHARE = 0.5;
const NAV_MIN_SHARE = 0.1;

/**
 * A pixel cap for the desktop nav block on a short sidebar, or null when its usual half-height cap
 * already leaves the workspace list enough room. Derived from the height on every render, so a
 * window that grows again gets its nav room back.
 */
export function resolveSidebarNavMaxHeight(containerHeight: number): number | null {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) return null;
  const usualCap = containerHeight * NAV_MAX_SHARE;
  const roomLeft = containerHeight - DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT;
  if (roomLeft >= usualCap) return null;
  return Math.max(containerHeight * NAV_MIN_SHARE, roomLeft);
}
