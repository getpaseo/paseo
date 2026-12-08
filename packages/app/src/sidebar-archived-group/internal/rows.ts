import type { ArchivedWorkspace } from "@/archived-workspaces";
import { selectCollapsedRow } from "@/components/sidebar/sidebar-group-visibility";
import { sidebarSectionHeight, type SidebarItemKind } from "@/components/sidebar/sidebar-metrics";
import type { ControlSizing } from "@/components/ui/control-geometry";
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
 * so a short sidebar shows fewer rows and "Show all" offers the rest. It never scrolls.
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
}): ArchivedGroup | null {
  const { latest, open } = input;
  if (latest.length === 0 && !open) return null;
  if (!input.expanded) {
    // An open workspace older than the latest is still one of Archived's.
    const peek = selectCollapsedRow(open ? [open, ...latest] : latest, input.selection);
    return { rows: peek ? [peek] : [], showMore: false };
  }

  const maxHeight = input.space === null ? null : input.space / 2;
  const fit = (withShowAll: boolean) => rowsThatFit(maxHeight, input.sizing, withShowAll);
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
function rowsThatFit(maxHeight: number | null, sizing: ControlSizing, withShowAll: boolean) {
  if (maxHeight === null) return ARCHIVED_GROUP_LIMIT;
  for (let count = ARCHIVED_GROUP_LIMIT; count > 1; count--) {
    if (sidebarSectionHeight(groupItems(count, withShowAll), sizing) <= maxHeight) return count;
  }
  return 1;
}

function groupItems(rows: number, withShowAll: boolean): SidebarItemKind[] {
  const items: SidebarItemKind[] = Array.from({ length: rows }, () => "row");
  return withShowAll ? [...items, "link"] : items;
}
