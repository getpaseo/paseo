import type { WorkspaceLabelProjection } from "@/workspace-labels";
import { workspaceLabelKey } from "@getpaseo/protocol/workspace-labels";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { SIDEBAR_UNLABELLED_LABEL_KEY, type SidebarLabelFilter } from "@/stores/sidebar-view-store";

/**
 * Applies the Labels page's selection to the sidebar.
 *
 * `Unlabelled` is a row like any other, so it is a key in the same list rather than a boolean
 * beside it; the only thing that makes it special is what the key asks of a workspace.
 * Selecting several labels includes workspaces carrying any of them.
 */
export function filterWorkspacesByLabels(
  input: { workspaces: readonly SidebarWorkspaceEntry[] } & SidebarLabelFilter,
): SidebarWorkspaceEntry[] {
  const { workspaces, labels } = input;
  if (labels.length === 0) return [...workspaces];
  return workspaces.filter((workspace) => {
    // Whitespace-only names normalize away, so `size === 0` is exactly "carries no real label"
    // and the empty key can only ever mean Unlabelled.
    const keys = new Set((workspace.labels ?? []).map(workspaceLabelKey).filter(Boolean));
    const matches = (key: string) =>
      key === SIDEBAR_UNLABELLED_LABEL_KEY ? keys.size === 0 : keys.has(key);
    return labels.some(matches);
  });
}

export function resolveActiveLabelFilter(input: {
  filter: SidebarLabelFilter;
  projection: WorkspaceLabelProjection;
  registeredHosts: readonly { serverId: string }[];
  workspaces: Iterable<SidebarWorkspaceEntry>;
}): SidebarLabelFilter {
  const { filter, projection, workspaces } = input;
  if (filter.labels.length === 0) return filter;
  const registered = new Set(input.registeredHosts.map((host) => host.serverId));
  const known = new Set<string>();
  for (const host of projection.hosts) {
    if (!registered.has(host.serverId) || host.status === "unsupported") continue;
    for (const label of host.labels) known.add(workspaceLabelKey(label.name));
  }
  for (const workspace of workspaces) {
    for (const name of workspace.labels ?? []) known.add(workspaceLabelKey(name));
  }
  const labels = filter.labels.filter(
    (key) => key === SIDEBAR_UNLABELLED_LABEL_KEY || known.has(key),
  );
  if (labels.length === filter.labels.length) return filter;
  return labels.length > 0 ? { labels } : EMPTY_LABEL_FILTER;
}

const EMPTY_LABEL_FILTER: SidebarLabelFilter = { labels: [] };
