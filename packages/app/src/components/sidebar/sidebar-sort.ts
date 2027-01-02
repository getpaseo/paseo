import type { WorkspaceSort } from "@/projects/workspace-structure";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";

/**
 * The stored Sort value. One field serves every grouping, and each grouping offers some of its
 * values: Manual only makes sense under project headers, Status and Status change only without them.
 */
export type SidebarSort = WorkspaceSort | "status" | "statusChange";

export const SIDEBAR_SORTS = [
  "manual",
  "name",
  "created",
  "lastPrompt",
  "status",
  "statusChange",
] as const satisfies readonly SidebarSort[];

export type UngroupedSort = Exclude<SidebarSort, "manual">;

const PROJECT_SORTS = [
  "manual",
  "name",
  "created",
  "lastPrompt",
] as const satisfies readonly WorkspaceSort[];
const UNGROUPED_SORTS = [
  "name",
  "created",
  "lastPrompt",
  "status",
  "statusChange",
] as const satisfies readonly UngroupedSort[];

const OFFERED_SORTS: Record<SidebarGroupMode, readonly SidebarSort[]> = {
  project: PROJECT_SORTS,
  // Status grouping has one fixed order, so it offers no choice.
  status: [],
  none: UNGROUPED_SORTS,
};

export function offeredSidebarSorts(mode: SidebarGroupMode): readonly SidebarSort[] {
  return OFFERED_SORTS[mode];
}

/**
 * What a grouping displays for the stored sort. A value the grouping does not offer reads as
 * Created, and the stored value is left alone so switching back restores it.
 */
export function resolveProjectSort(stored: SidebarSort): WorkspaceSort {
  return PROJECT_SORTS.find((sort) => sort === stored) ?? "created";
}

export function resolveUngroupedSort(stored: SidebarSort): UngroupedSort {
  return UNGROUPED_SORTS.find((sort) => sort === stored) ?? "created";
}

/** What the Sort row shows for a grouping, or null when the grouping offers no choice. */
export function resolveSidebarSort(
  mode: SidebarGroupMode,
  stored: SidebarSort,
): SidebarSort | null {
  if (mode === "project") return resolveProjectSort(stored);
  if (mode === "none") return resolveUngroupedSort(stored);
  return null;
}

/**
 * Created and Last prompt read times that only hosts from v0.13.0 send, so they cannot order a
 * list on an older host. Manual, Name, Status, and Status change need nothing newer.
 */
export function sortNeedsHostSortTimes(sort: SidebarSort): boolean {
  return sort === "created" || sort === "lastPrompt";
}

/**
 * The sort the flat list orders by, or undefined when it has none to apply: a time sort needs
 * times the host sends, and a host that predates them has none to order by. Project grouping falls
 * back to name order the same way, and the menu offers no matching choice either.
 */
export function resolveUngroupedSortForHosts(
  stored: SidebarSort,
  hostSortTimesSupported: boolean,
): UngroupedSort | undefined {
  const sort = resolveUngroupedSort(stored);
  return sortNeedsHostSortTimes(sort) && !hostSortTimesSupported ? undefined : sort;
}
