import type { UngroupedSort } from "@/components/sidebar/sidebar-sort";
import { resolveSidebarWorkspacePrimaryLabel } from "@/components/sidebar/sidebar-workspace-title";
import { compareNames, compareText } from "@/utils/collation";
import { workspaceSortTime } from "@/projects/workspace-structure";
import type { WorkspaceTitleSource } from "./use-settings";
import { compareStatusRows, compareWorkspacesByStatus } from "./sidebar-status-view-model";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";

/**
 * Orders every unpinned workspace as one list.
 *
 * Created and Last prompt use the same times, with the same fallback, as the per-project sort in
 * `buildWorkspaceStructureProjects`. With no sort, rows go by name. Name uses the title each row
 * shows, which can be its branch. Status uses the status
 * grouping's bucket and within-bucket order (`compareWorkspacesByStatus`), without group headers.
 * Status change uses `compareStatusRows` directly across all statuses.
 */
export function sortUngroupedWorkspaces(
  workspaces: readonly SidebarWorkspaceEntry[],
  sort: UngroupedSort | undefined,
  projectNamesByViewKey: Map<string, string>,
  workspaceTitleSource: WorkspaceTitleSource = "title",
): SidebarWorkspaceEntry[] {
  const rows = [...workspaces];
  if (sort === undefined) {
    return rows.sort(
      (a, b) => compareNames(a.name, b.name) || compareText(a.workspaceKey, b.workspaceKey),
    );
  }
  if (sort === "name") {
    const label = (workspace: SidebarWorkspaceEntry) =>
      resolveSidebarWorkspacePrimaryLabel({ workspace, workspaceTitleSource });
    return rows.sort(
      (a, b) => compareNames(label(a), label(b)) || compareText(a.workspaceKey, b.workspaceKey),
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
