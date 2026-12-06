import type { UngroupedSort } from "@/components/sidebar/sidebar-sort";
import { workspaceSortTime } from "@/projects/workspace-structure";
import { compareStatusRows } from "./sidebar-status-view-model";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";

/**
 * Orders every unpinned workspace as one list, newest first by the chosen time.
 *
 * Created and Last prompt use the same times, with the same fallback, as the per-project sort in
 * `buildWorkspaceStructureProjects`. Status change uses the time status grouping orders rows by
 * inside a group, so the row's right-hand time and the order never disagree.
 */
export function sortUngroupedWorkspaces(
  workspaces: readonly SidebarWorkspaceEntry[],
  sort: UngroupedSort,
  projectNamesByViewKey: Map<string, string>,
): SidebarWorkspaceEntry[] {
  const rows = [...workspaces];
  if (sort === "statusChange") {
    return rows.sort((a, b) => compareStatusRows(a, b, projectNamesByViewKey));
  }
  return rows.sort(
    (a, b) =>
      workspaceSortTime(b, sort) - workspaceSortTime(a, sort) ||
      a.workspaceKey.localeCompare(b.workspaceKey),
  );
}
