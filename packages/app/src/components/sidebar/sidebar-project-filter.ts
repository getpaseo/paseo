import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";

export interface SidebarProjectFilterOption {
  key: string;
  project: SidebarProjectEntry;
  viewKeys: string[];
}

export function buildProjectFilterOptions(
  projects: readonly SidebarProjectEntry[],
): SidebarProjectFilterOption[] {
  const groups = new Map<string, SidebarProjectFilterOption>();
  for (const project of projects) {
    const key = project.projectKey || project.viewKey;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { key, project, viewKeys: [project.viewKey] });
      continue;
    }
    group.viewKeys.push(project.viewKey);
    const name = project.projectName;
    const current = group.project.projectName;
    if (
      name.length < current.length ||
      (name.length === current.length && name.localeCompare(current) < 0)
    ) {
      group.project = project;
    }
  }
  return [...groups.values()];
}

/**
 * Resolve stored repository and legacy placement keys to the visible filter options.
 *
 * Empty means "all projects" — both when nothing is pinned and when everything pinned has gone
 * away. That second case is why nothing ever deletes a stored key: the project list is narrowed
 * by the host filter and is empty before any host connects, so absence does not mean the project
 * is gone. A filter goes inert while its host is away and comes back with it.
 *
 * This is the only definition of "is a project filter active". The menu's indicator, the
 * "All projects" check and the per-row selection all read it, so they cannot disagree with what
 * the list is actually doing.
 */
export function resolveActiveProjectFilters(
  projectFilters: readonly string[],
  options: readonly SidebarProjectFilterOption[],
): { keys: string[]; viewKeys: string[] } {
  const stored = new Set(projectFilters);
  const selected = options.filter(
    (option) => stored.has(option.key) || option.viewKeys.some((viewKey) => stored.has(viewKey)),
  );
  return {
    keys: selected.map((option) => option.key),
    viewKeys: selected.flatMap((option) => option.viewKeys),
  };
}

/**
 * Applies the Project page's selection to the sidebar's workspace entries.
 *
 * A workspace belongs to exactly one project, so this is a plain allowlist — no tri-state, and
 * no "unassigned" row of the kind the label filter needs.
 */
export function filterWorkspacesByProjects(input: {
  workspaces: readonly SidebarWorkspaceEntry[];
  projectFilters: readonly string[];
}): SidebarWorkspaceEntry[] {
  const { workspaces, projectFilters } = input;
  if (projectFilters.length === 0) return [...workspaces];
  const included = new Set(projectFilters);
  return workspaces.filter((workspace) => included.has(workspace.projectViewKey));
}
