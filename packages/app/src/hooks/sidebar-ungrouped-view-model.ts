import type { UngroupedSort } from "@/components/sidebar/sidebar-sort";
import { compareNames, compareText } from "@/utils/collation";
import { workspaceSortTime } from "@/projects/workspace-structure";
import { compareStatusRows, compareWorkspacesByStatus } from "./sidebar-status-view-model";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";

/**
 * Orders every unpinned workspace as one list.
 *
 * Created and Last prompt use the same times, with the same fallback, as the per-project sort in
 * `buildWorkspaceStructureProjects`. With no sort, rows go by name. Status uses the status
 * grouping's bucket and within-bucket order (`compareWorkspacesByStatus`), without group headers.
 * Status change uses `compareStatusRows` directly across all statuses.
 */
export function sortUngroupedWorkspaces(
  workspaces: readonly SidebarWorkspaceEntry[],
  sort: UngroupedSort | undefined,
  projectNamesByViewKey: Map<string, string>,
): SidebarWorkspaceEntry[] {
  const rows = [...workspaces];
  if (sort === undefined) {
    return rows.sort(
      (a, b) => compareNames(a.name, b.name) || compareText(a.workspaceKey, b.workspaceKey),
    );
  }
  if (sort === "status") {
    return rows.sort((a, b) => compareWorkspacesByStatus(a, b, projectNamesByViewKey));
  }
  if (sort === "statusChange") {
    return rows.sort((a, b) => compareStatusRows(a, b, projectNamesByViewKey));
  }
  return rows.sort(
    (a, b) =>
      workspaceSortTime(b, sort) - workspaceSortTime(a, sort) ||
      a.workspaceKey.localeCompare(b.workspaceKey),
  );
}
