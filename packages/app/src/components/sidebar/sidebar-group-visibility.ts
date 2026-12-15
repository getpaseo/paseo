import type { SidebarStateBucket } from "@/hooks/sidebar-workspaces-view-model";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

export interface SidebarGroupItem {
  serverId: string;
  workspaceId: string;
}

export interface SidebarGroupVisibilityInput<T> {
  items: readonly T[];
  /** "Show more" revealed the rows past the limit. */
  expanded: boolean;
  /** The container is folded to its header. */
  collapsed: boolean;
  policy: SidebarGroupVisibilityPolicy<T>;
  /** The workspace the group's rows highlight as selected. Null when no row can be selected. */
  selection: ActiveWorkspaceSelection | null;
}

export interface SidebarGroupVisibility<T> {
  /**
   * The open workspace when the limit or a collapsed header would hide it. Rendered before
   * `visibleItems`, out of group order, outside any drag list. Never also present in
   * `visibleItems`.
   */
  leadingItem: T | null;
  visibleItems: T[];
  canToggle: boolean;
  /** How many rows "Show more" reveals. */
  hiddenCount: number;
}

export type SidebarGroupVisibilityPolicy<T> =
  | { kind: "pinned" }
  | { kind: "workspaces"; getStatusBucket: (item: T) => SidebarStateBucket };

// A placement can outrun its entry: a retained sidebar that is inactive (compact layout with the
// sidebar closed) or still waiting for sessions keeps an empty entry map. A missing entry renders
// no row, so it counts as Done and claims no slot past the limit.
export function createWorkspaceVisibilityPolicy<T extends { workspaceKey: string }>(
  entriesByKey: ReadonlyMap<string, { statusBucket: SidebarStateBucket }>,
): SidebarGroupVisibilityPolicy<T> {
  return {
    kind: "workspaces",
    getStatusBucket: (item) => entriesByKey.get(item.workspaceKey)?.statusBucket ?? "done",
  };
}

export function isOpenWorkspace(
  item: SidebarGroupItem,
  selection: ActiveWorkspaceSelection | null,
): boolean {
  return (
    selection !== null &&
    item.serverId === selection.serverId &&
    item.workspaceId === selection.workspaceId
  );
}

/**
 * The row a collapsed container keeps under its header: the open workspace's, when it is one of
 * the container's, so you can still see where you are. Pinned, Workspaces, a project or status
 * group and Archived all fold through here.
 */
export function selectCollapsedRow<T extends SidebarGroupItem>(
  items: readonly T[],
  selection: ActiveWorkspaceSelection | null,
): T | null {
  return items.find((item) => isOpenWorkspace(item, selection)) ?? null;
}

export function selectSidebarGroupVisibility<T extends SidebarGroupItem>(
  input: SidebarGroupVisibilityInput<T>,
): SidebarGroupVisibility<T> {
  const { items, expanded, policy, selection } = input;
  if (input.collapsed) {
    return {
      leadingItem: selectCollapsedRow(items, selection),
      visibleItems: [],
      canToggle: false,
      hiddenCount: 0,
    };
  }
  const limit = policy.kind === "pinned" ? 20 : 7;
  const baseline: T[] = [];
  let leadingItem: T | null = null;
  let hiddenCount = 0;

  items.forEach((item, index) => {
    const inBaseline =
      index < limit || (policy.kind === "workspaces" && policy.getStatusBucket(item) !== "done");
    if (inBaseline) {
      baseline.push(item);
    } else if (leadingItem === null && isOpenWorkspace(item, selection)) {
      leadingItem = item;
    } else {
      hiddenCount += 1;
    }
  });
  const canToggle = hiddenCount > 0;

  if (expanded || !canToggle) {
    return { leadingItem: null, visibleItems: items.slice(), canToggle, hiddenCount };
  }

  return {
    leadingItem,
    visibleItems: baseline,
    canToggle,
    hiddenCount,
  };
}
