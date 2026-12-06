import type {
  SidebarProjectEntry,
  SidebarStatusWorkspacePlacement,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import { STATUS_BUCKET_ORDER } from "@/utils/sidebar-agent-state";

/**
 * Orders each project's workspaces by status bucket, in the order the Status grouping lists its
 * groups: anything you have to act on before anything still moving on its own, done last.
 *
 * The sort is stable, so workspaces in the same bucket keep the order they arrived in. The model
 * feeds this the Last prompt order, which is what breaks ties. A workspace whose status is not
 * known yet goes after every known one rather than being guessed into a bucket.
 */
export function sortProjectWorkspacesByStatus(
  projects: readonly SidebarProjectEntry[],
  entriesByKey: ReadonlyMap<string, SidebarStatusWorkspacePlacement>,
): SidebarProjectEntry[] {
  const unknownRank = STATUS_BUCKET_ORDER.length;
  const rankOf = (workspaceKey: string): number => {
    const bucket = entriesByKey.get(workspaceKey)?.statusBucket;
    return bucket ? STATUS_BUCKET_ORDER.indexOf(bucket) : unknownRank;
  };
  return projects.map((project) => {
    const sorted = project.workspaces
      .map((workspace, index) => ({ workspace, index, rank: rankOf(workspace.workspaceKey) }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index);
    const unchanged = sorted.every((item, index) => item.index === index);
    return unchanged ? project : { ...project, workspaces: sorted.map((item) => item.workspace) };
  });
}

/**
 * The Active only view: every workspace that is not done.
 *
 * The open workspace always survives, so finishing the work you are looking at does not pull its
 * row out from under you.
 */
export function filterActiveSidebarWorkspaces(
  workspaces: readonly SidebarWorkspaceEntry[],
  openWorkspaceKey: string | null,
): SidebarWorkspaceEntry[] {
  return workspaces.filter(
    (workspace) => workspace.statusBucket !== "done" || workspace.workspaceKey === openWorkspaceKey,
  );
}

/** Whether the one Collapse/Expand row should read Expand. No projects means nothing to expand. */
export function areAllProjectsCollapsed(
  projectViewKeys: readonly string[],
  collapsedProjectKeys: ReadonlySet<string>,
): boolean {
  return (
    projectViewKeys.length > 0 &&
    projectViewKeys.every((viewKey) => collapsedProjectKeys.has(viewKey))
  );
}
