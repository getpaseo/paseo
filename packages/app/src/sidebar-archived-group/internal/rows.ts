import type { ArchivedWorkspace } from "@/archived-workspaces";
import { selectCollapsedRow } from "@/components/sidebar/sidebar-group-visibility";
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
 */
export function selectArchivedGroup(input: {
  /** Latest archive first. */
  latest: readonly ArchivedWorkspace[];
  hasMore: boolean;
  open: ArchivedWorkspace | null;
  expanded: boolean;
  selection: ActiveWorkspaceSelection | null;
}): ArchivedGroup | null {
  const { latest, open } = input;
  if (latest.length === 0 && !open) return null;
  if (!input.expanded) {
    // An open workspace older than the latest is still one of Archived's.
    const peek = selectCollapsedRow(open ? [open, ...latest] : latest, input.selection);
    return { rows: peek ? [peek] : [], showMore: false };
  }

  let rows = latest.slice(0, ARCHIVED_GROUP_LIMIT);
  let leftOut = latest.length - rows.length;
  if (open && !rows.some((row) => row.key === open.key)) {
    rows = [...latest.slice(0, ARCHIVED_GROUP_LIMIT - 1), open];
    leftOut = latest.length - (rows.length - 1);
  }
  return { rows, showMore: input.hasMore || leftOut > 0 };
}
