import { z } from "zod";
import { projectLinkPlacementKey, type ProjectLinkPlacementRef } from "./local-project-links";

// A string is a view key saved by earlier clients. Placement IDs retain significant whitespace.
export const SidebarProjectFilterSchema = z.union([
  z.string(),
  z.strictObject({ serverId: z.string().min(1), projectId: z.string().min(1) }),
]);

export type SidebarProjectFilter = z.infer<typeof SidebarProjectFilterSchema>;

export interface SidebarProjectFilterTarget {
  viewKey: string;
  hosts: readonly ProjectLinkPlacementRef[];
}

const EMPTY_PROJECT_FILTERS: readonly string[] = [];

/** Resolve selected placements to current groups. A filter is inactive while none are visible. */
export function resolveActiveProjectFilters(
  filters: readonly SidebarProjectFilter[],
  projects: readonly SidebarProjectFilterTarget[],
): readonly string[] {
  if (filters.length === 0) return EMPTY_PROJECT_FILTERS;
  const viewKeys = new Set<string>();
  const placementKeys = new Set<string>();
  for (const filter of filters) {
    if (typeof filter === "string") viewKeys.add(filter);
    else placementKeys.add(projectLinkPlacementKey(filter));
  }
  const matching = projects
    .filter(
      ({ viewKey, hosts }) =>
        viewKeys.has(viewKey) ||
        hosts.some((host) => placementKeys.has(projectLinkPlacementKey(host))),
    )
    .map(({ viewKey }) => viewKey);
  return matching.length > 0 ? matching : EMPTY_PROJECT_FILTERS;
}

export function toggleSidebarProjectFilter(
  filters: readonly SidebarProjectFilter[],
  project: SidebarProjectFilterTarget,
  groupHosts = project.hosts,
): SidebarProjectFilter[] {
  const selectedKeys = new Set(
    filters.flatMap((filter) =>
      typeof filter === "string" ? [] : [projectLinkPlacementKey(filter)],
    ),
  );
  // Whether the row is checked depends on the visible placements. A selection on a hidden
  // member alone must not make clicking an unchecked row clear that selection.
  const selected =
    filters.includes(project.viewKey) ||
    project.hosts.some((host) => selectedKeys.has(projectLinkPlacementKey(host)));
  if (selected) {
    const groupKeys = new Set(groupHosts.map(projectLinkPlacementKey));
    return filters.filter((filter) =>
      typeof filter === "string"
        ? filter !== project.viewKey
        : !groupKeys.has(projectLinkPlacementKey(filter)),
    );
  }

  return [
    ...filters,
    ...groupHosts
      .filter((host) => !selectedKeys.has(projectLinkPlacementKey(host)))
      .map(placementRef),
  ];
}

export function resolveSidebarProjectFilterHosts(
  project: SidebarProjectFilterTarget,
  directoryProjects: readonly SidebarProjectFilterTarget[],
): readonly ProjectLinkPlacementRef[] {
  const visible = new Set(project.hosts.map(projectLinkPlacementKey));
  const members = new Map(project.hosts.map((host) => [projectLinkPlacementKey(host), host]));
  for (const group of directoryProjects) {
    // A host-scoped projection may use a different view key for the same placement.
    if (!group.hosts.some((host) => visible.has(projectLinkPlacementKey(host)))) continue;
    for (const host of group.hosts) members.set(projectLinkPlacementKey(host), host);
  }
  return [...members.values()];
}

/** Upgrade against the full project directory, preserving any keys that still have no match. */
export function upgradeSidebarProjectFilters(
  filters: SidebarProjectFilter[],
  projects: readonly SidebarProjectFilterTarget[],
): SidebarProjectFilter[] {
  if (!filters.some((filter) => typeof filter === "string")) return filters;
  const byViewKey = new Map(projects.map((project) => [project.viewKey, project]));
  let upgraded = false;
  const next = filters.flatMap((filter): SidebarProjectFilter[] => {
    if (typeof filter !== "string") return [filter];
    const project = byViewKey.get(filter);
    if (!project) return [filter];
    upgraded = true;
    return project.hosts.map(placementRef);
  });
  return upgraded ? next : filters;
}

function placementRef({ serverId, projectId }: ProjectLinkPlacementRef): ProjectLinkPlacementRef {
  return { serverId, projectId };
}
