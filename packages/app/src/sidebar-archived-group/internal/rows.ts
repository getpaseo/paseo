import type { ArchivedWorkspace } from "@/archived-workspaces";
import { selectCollapsedRow } from "@/components/sidebar/sidebar-group-visibility";
import {
  sidebarItemHeight,
  sidebarSectionHeight,
  type SidebarItemKind,
} from "@/components/sidebar/sidebar-metrics";
import type { ControlSizing } from "@/components/ui/control-geometry";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

/** Rows the group shows before "Show all" takes over. */
export const ARCHIVED_GROUP_LIMIT = 7;

export interface ArchivedGroup {
  rows: ArchivedWorkspace[];
  showMore: boolean;
  /** The row the group shows while closed, whether it is closed now or not. */
  closedRow: ArchivedWorkspace | null;
}

/**
 * What the Archived group shows, or null when it is absent. `open` is the workspace on screen
 * when that one is archived: its row stays visible under a closed header, as in every sidebar
 * container, and takes the last row of an open group when it is older than the rows above it.
 *
 * Open, the group takes at most half of `space`, the height it shares with the list above it,
 * so a short sidebar shows fewer rows and "Show all" offers the rest. It never scrolls. A row
 * counts as `rowHeight` once one has been measured: a host, project or branch line under the
 * title makes it taller than a one-line row.
 */
export function selectArchivedGroup(input: {
  /** Latest archive first. */
  latest: readonly ArchivedWorkspace[];
  hasMore: boolean;
  open: ArchivedWorkspace | null;
  expanded: boolean;
  selection: ActiveWorkspaceSelection | null;
  /** Null until the sidebar has been measured. */
  space: number | null;
  sizing: ControlSizing;
  scale?: number;
  /** The tallest rendered row; null until a row has been measured. */
  rowHeight: number | null;
}): ArchivedGroup | null {
  const { latest, open } = input;
  if (latest.length === 0 && !open) return null;
  // An open workspace older than the latest is still one of Archived's.
  const closedRow = selectCollapsedRow(open ? [open, ...latest] : latest, input.selection);
  if (!input.expanded) return { rows: closedRow ? [closedRow] : [], showMore: false, closedRow };

  const maxHeight = input.space === null ? null : input.space / 2;
  const fit = (withShowAll: boolean) =>
    rowsThatFit({
      maxHeight,
      sizing: input.sizing,
      scale: input.scale,
      rowHeight: input.rowHeight,
      withShowAll,
    });
  const everything = arrange(input, fit(false));
  const arranged = everything.showMore ? arrange(input, fit(true)) : everything;
  return { ...arranged, closedRow };
}

/**
 * How tall the group is while closed: its bar, and the row it keeps in sight, at that row's
 * measured height once it has one. The list above keeps this much room whether the group is
 * open or not, and an open group draws over the list's bottom, so a toggle moves no row.
 */
export function closedGroupHeight(input: {
  hasClosedRow: boolean;
  /** Null until that row has been measured. */
  closedRowHeight: number | null;
  sizing: ControlSizing;
  scale?: number;
}): number {
  if (!input.hasClosedRow) return sidebarSectionHeight([], input.sizing, input.scale);
  return (
    sidebarSectionHeight(["row"], input.sizing, input.scale) +
    measuredExtra(input.closedRowHeight, input.sizing, input.scale)
  );
}

function arrange(
  input: { latest: readonly ArchivedWorkspace[]; hasMore: boolean; open: ArchivedWorkspace | null },
  limit: number,
): Omit<ArchivedGroup, "closedRow"> {
  const { latest, open } = input;
  let rows = latest.slice(0, limit);
  let leftOut = latest.length - rows.length;
  if (open && !rows.some((row) => row.key === open.key)) {
    rows = [...latest.slice(0, limit - 1), open];
    leftOut = latest.length - (rows.length - 1);
  }
  return { rows, showMore: input.hasMore || leftOut > 0 };
}

/** The most rows, up to the limit and at least one, whose group fits in `maxHeight`. */
function rowsThatFit(input: {
  maxHeight: number | null;
  sizing: ControlSizing;
  scale?: number;
  rowHeight: number | null;
  withShowAll: boolean;
}) {
  const { maxHeight, sizing } = input;
  if (maxHeight === null) return ARCHIVED_GROUP_LIMIT;
  const extraPerRow = measuredExtra(input.rowHeight, sizing, input.scale);
  for (let count = ARCHIVED_GROUP_LIMIT; count > 1; count--) {
    const height =
      sidebarSectionHeight(groupItems(count, input.withShowAll), sizing, input.scale) +
      count * extraPerRow;
    if (height <= maxHeight) return count;
  }
  return 1;
}

/**
 * The rows' heights once one has been measured. A row whose height changed means the rows'
 * layout changed (sizing, or the lines under a title). A rendered row that did not change keeps
 * its height, since it will not report again; a row no longer rendered is forgotten, since its
 * height is stale, and it is measured afresh when it renders again.
 */
export function recordRowHeight(
  heights: ReadonlyMap<string, number>,
  measured: { workspaceKey: string; height: number },
  rendered: readonly string[],
): ReadonlyMap<string, number> {
  const previous = heights.get(measured.workspaceKey);
  if (previous === measured.height) return heights;
  const kept =
    previous === undefined
      ? heights
      : new Map([...heights].filter(([key]) => rendered.includes(key)));
  return new Map(kept).set(measured.workspaceKey, measured.height);
}

/** How tall the open group is with these rows, counting each at the tallest measured height. */
export function openGroupHeight(input: {
  group: ArchivedGroup;
  rowHeight: number | null;
  sizing: ControlSizing;
  scale?: number;
}): number {
  const { group, sizing } = input;
  const extraPerRow = measuredExtra(input.rowHeight, sizing, input.scale);
  return (
    sidebarSectionHeight(groupItems(group.rows.length, group.showMore), sizing, input.scale) +
    group.rows.length * extraPerRow
  );
}

/** How much a measured row differs from the row the table counts; nothing until one is measured. */
function measuredExtra(rowHeight: number | null, sizing: ControlSizing, scale?: number): number {
  return rowHeight === null ? 0 : rowHeight - sidebarItemHeight("row", sizing, scale);
}

function groupItems(rows: number, withShowAll: boolean): SidebarItemKind[] {
  const items: SidebarItemKind[] = Array.from({ length: rows }, () => "row");
  return withShowAll ? [...items, "link"] : items;
}
