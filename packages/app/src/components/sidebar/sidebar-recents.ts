import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { SidebarWorkspaceGroup } from "./sidebar-labels";

// How many rows the Recents section keeps, like ChatGPT's flat recent list.
export const RECENT_WORKSPACES_LIMIT = 10;

type RecentTimeSource = Pick<
  SidebarWorkspaceEntry,
  "createdAt" | "lastUserMessageAt" | "statusEnteredAt"
>;

// The latest activity for a row.
//
// A prompt and a status change are both "recent", so the row orders by the
// later of the two. Example: prompt Mar 2 + status Mar 5 -> Mar 5.
export function recentTime(workspace: RecentTimeSource): number {
  const promptTime = (workspace.lastUserMessageAt ?? workspace.createdAt)?.getTime() ?? 0;

  const statusTime = workspace.statusEnteredAt?.getTime() ?? 0;

  return Math.max(promptTime, statusTime);
}

// The most recent workspaces first, across projects.
//
// Pinned rows are already above, so callers pass the unpinned list in and
// render what comes back under a Recents header.
export function selectRecents(
  workspaces: readonly SidebarWorkspaceEntry[],
  limit: number = RECENT_WORKSPACES_LIMIT,
): SidebarWorkspaceEntry[] {
  return [...workspaces]
    .sort(
      (left, right) =>
        recentTime(right) - recentTime(left) || left.workspaceKey.localeCompare(right.workspaceKey),
    )
    .slice(0, Math.max(0, limit));
}

// One headerless group for the sidebar bottom, labelled by the caller.
export function buildRecentGroups(
  workspaces: readonly SidebarWorkspaceEntry[],
  label: string,
  limit: number = RECENT_WORKSPACES_LIMIT,
): SidebarWorkspaceGroup[] {
  const rows = selectRecents(workspaces, limit);

  if (rows.length === 0) {
    return [];
  }

  return [{ key: "recents", label, rows, leading: null }];
}

// Same keys in the same order, so project mode keeps its list reference
// when a status pulse leaves the recent order untouched.
export function haveSameRecentKeys(
  left: readonly SidebarWorkspaceGroup[],
  right: readonly SidebarWorkspaceGroup[],
): boolean {
  const leftKeys = left.flatMap((group) => group.rows.map((row) => row.workspaceKey));
  const rightKeys = right.flatMap((group) => group.rows.map((row) => row.workspaceKey));

  return (
    leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index])
  );
}
