import type { UngroupedSort } from "@/components/sidebar/sidebar-sort";
import { prioritizeRunningWorkspaces } from "@/components/sidebar/sidebar-running-order";
import { compareNames, compareText } from "@/utils/collation";
import { workspaceSortTime } from "@/projects/workspace-structure";
import { compareStatusRows, compareWorkspacesByStatus } from "./sidebar-status-view-model";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";

/**
 * Orders every unpinned workspace as one list.
 *
 * Created and Last prompt use the same times, with the same fallback, as the per-project sort in
 * `buildWorkspaceStructureProjects`, with running workspaces floated to the top by most recent
 * start time (`statusEnteredAt` descending). With no sort, rows go by name with running workspaces
 * floated first. Status uses the status grouping's bucket and within-bucket order
 * (`compareWorkspacesByStatus`), without group headers. Status change uses `compareStatusRows`
 * directly across all statuses.
 */
export function sortUngroupedWorkspaces(
  workspaces: readonly SidebarWorkspaceEntry[],
  sort: UngroupedSort | undefined,
  projectNamesByViewKey: Map<string, string>,
): SidebarWorkspaceEntry[] {
  const rows = [...workspaces];
  if (sort === undefined) {
    rows.sort(
      (a, b) => compareNames(a.name, b.name) || compareText(a.workspaceKey, b.workspaceKey),
    );
    return [...prioritizeRunningWorkspaces(rows, (entry) => entry)];
  }
  if (sort === "status") {
    return rows.sort((a, b) => compareWorkspacesByStatus(a, b, projectNamesByViewKey));
  }
  if (sort === "statusChange") {
    return rows.sort((a, b) => compareStatusRows(a, b, projectNamesByViewKey));
  }
  rows.sort(
    (a, b) =>
      workspaceSortTime(b, sort) - workspaceSortTime(a, sort) ||
      a.workspaceKey.localeCompare(b.workspaceKey),
  );
  return [...prioritizeRunningWorkspaces(rows, (entry) => entry)];
}
