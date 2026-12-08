import type { ArchivedWorkspace } from "@/archived-workspaces";
import { selectCollapsedRow } from "@/components/sidebar/sidebar-group-visibility";
import { sidebarSectionHeight, type SidebarItemKind } from "@/components/sidebar/sidebar-metrics";
import type { ControlSizing } from "@/components/ui/control-geometry";
import { ROW_HEIGHTS } from "@/styles/density";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

/** Rows the group shows before "Show all" takes over. */
export const ARCHIVED_GROUP_LIMIT = 7;

export interface ArchivedGroup {
  rows: ArchivedWorkspace[];
  showMore: boolean;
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
  /** The tallest rendered row; null until a row has been measured. */
  rowHeight: number | null;
}): ArchivedGroup | null {
  const { latest, open } = input;
  if (latest.length === 0 && !open) return null;
  if (!input.expanded) {
    // An open workspace older than the latest is still one of Archived's.
    const peek = selectCollapsedRow(open ? [open, ...latest] : latest, input.selection);
    return { rows: peek ? [peek] : [], showMore: false };
  }

  const maxHeight = input.space === null ? null : input.space / 2;
  const fit = (withShowAll: boolean) =>
    rowsThatFit({
      maxHeight,
      sizing: input.sizing,
      rowHeight: input.rowHeight,
      withShowAll,
    });
  const everything = arrange(input, fit(false));
  return everything.showMore ? arrange(input, fit(true)) : everything;
}

function arrange(
  input: { latest: readonly ArchivedWorkspace[]; hasMore: boolean; open: ArchivedWorkspace | null },
  limit: number,
): ArchivedGroup {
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
  rowHeight: number | null;
  withShowAll: boolean;
}) {
  const { maxHeight, sizing } = input;
  if (maxHeight === null) return ARCHIVED_GROUP_LIMIT;
  // Section padding is set by a one-line row; a taller row only adds its own extra height.
  const extraPerRow = Math.max(0, (input.rowHeight ?? 0) - ROW_HEIGHTS[sizing]);
  for (let count = ARCHIVED_GROUP_LIMIT; count > 1; count--) {
    const height =
      sidebarSectionHeight(groupItems(count, input.withShowAll), sizing) + count * extraPerRow;
    if (height <= maxHeight) return count;
  }
  return 1;
}

/**
 * The rows' rendered heights once `workspaceKey` measured `height`. A row whose height changed
 * means every row's layout changed (sizing, or the lines under a title), so the others' heights
 * are stale, including those of rows no longer rendered, which will never report again.
 */
export function recordRowHeight(
  heights: ReadonlyMap<string, number>,
  workspaceKey: string,
  height: number,
): ReadonlyMap<string, number> {
  const previous = heights.get(workspaceKey);
  if (previous === height) return heights;
  if (previous === undefined) return new Map(heights).set(workspaceKey, height);
  return new Map([[workspaceKey, height]]);
}

function groupItems(rows: number, withShowAll: boolean): SidebarItemKind[] {
  const items: SidebarItemKind[] = Array.from({ length: rows }, () => "row");
  return withShowAll ? [...items, "link"] : items;
}
