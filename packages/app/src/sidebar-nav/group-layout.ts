/** Share of the window height the top sidebar group may take before it scrolls. */
export const SIDEBAR_NAV_GROUP_MAX_HEIGHT_FRACTION = 1 / 3;

/**
 * One desktop workspace row. Below this the group would show nothing at all, which reads as a
 * broken sidebar rather than a tight one.
 */
export const SIDEBAR_NAV_GROUP_MIN_MAX_HEIGHT = 36;

/**
 * The tallest the top sidebar group's rows may render before they scroll inside the
 * group, so plugin contributions never push the workspace list off the sidebar.
 *
 * The contract is exactly a third of the window at every height the app runs at; the
 * floor only answers a viewport of a few pixels, which is a measurement artefact
 * rather than a layout.
 */
export function resolveSidebarNavGroupMaxHeight(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return SIDEBAR_NAV_GROUP_MIN_MAX_HEIGHT;
  }
  return Math.max(
    SIDEBAR_NAV_GROUP_MIN_MAX_HEIGHT,
    Math.round(viewportHeight * SIDEBAR_NAV_GROUP_MAX_HEIGHT_FRACTION),
  );
}

/**
 * The most of the window a dragged group may take. The default share leaves the
 * workspace list the bulk of the sidebar; dragging past half of it would put the
 * navigation rows where the workspaces belong.
 */
export const SIDEBAR_NAV_GROUP_DRAGGED_MAX_HEIGHT_FRACTION = 1 / 2;

/** The group's own header, `sidebarFooter`, and one workspace row. */
const SIDEBAR_NAV_GROUP_HEADER_HEIGHT = 36;
export const SIDEBAR_FOOTER_DEFAULT_HEIGHT = 57;

/**
 * The sidebar chrome a dragged group has to leave behind. Half of a short window is
 * more than the sidebar can spare, and the list below would reach zero height.
 */
export const SIDEBAR_NAV_GROUP_CHROME_RESERVE =
  SIDEBAR_NAV_GROUP_HEADER_HEIGHT +
  SIDEBAR_FOOTER_DEFAULT_HEIGHT +
  SIDEBAR_NAV_GROUP_MIN_MAX_HEIGHT;

/**
 * The height the group's rows render at: what the owner dragged it to, or the default
 * share of the window until they drag it.
 */
export function resolveSidebarNavGroupHeight(input: {
  requestedHeight: number | null;
  viewportHeight: number;
  footerHeight: number;
  /** Header and workspace row height reserved below the dragged group. */
  rowHeight?: number;
  /** Height of one row inside the navigation group's scroller. */
  navigationRowHeight?: number;
}): number {
  const defaultHeight = resolveSidebarNavGroupMaxHeight(input.viewportHeight);
  if (input.requestedHeight === null || !Number.isFinite(input.requestedHeight)) {
    return defaultHeight;
  }
  const viewportHeight = Number.isFinite(input.viewportHeight)
    ? Math.max(input.viewportHeight, 0)
    : 0;
  const footerHeight = Number.isFinite(input.footerHeight)
    ? Math.max(input.footerHeight, 0)
    : SIDEBAR_FOOTER_DEFAULT_HEIGHT;
  const rowHeight = input.rowHeight ?? SIDEBAR_NAV_GROUP_HEADER_HEIGHT;
  const minimum = Math.max(
    SIDEBAR_NAV_GROUP_MIN_MAX_HEIGHT,
    input.navigationRowHeight ?? SIDEBAR_NAV_GROUP_MIN_MAX_HEIGHT,
  );
  // A dragged height is fixed where the default share only caps content-sized rows, so
  // the default is no floor here: on a short window it would take the list's last row.
  const maximum = Math.max(
    minimum,
    Math.min(
      Math.round(viewportHeight * SIDEBAR_NAV_GROUP_DRAGGED_MAX_HEIGHT_FRACTION),
      viewportHeight - (rowHeight * 2 + footerHeight),
    ),
  );
  return Math.min(maximum, Math.max(minimum, Math.round(input.requestedHeight)));
}
