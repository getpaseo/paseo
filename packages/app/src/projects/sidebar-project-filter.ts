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
): SidebarProjectFilter[] {
  const placementKeys = new Set(project.hosts.map(projectLinkPlacementKey));
  const remaining = filters.filter((filter) =>
    typeof filter === "string"
      ? filter !== project.viewKey
      : !placementKeys.has(projectLinkPlacementKey(filter)),
  );
  return remaining.length < filters.length
    ? remaining
    : [...filters, ...project.hosts.map(placementRef)];
}

/** Preserve unresolved keys until their hosts are visible so startup and host filters keep selections. */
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
