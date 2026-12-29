import { useSidebarJump } from "./sidebar-jump";
import { resolveActiveProjectFilters } from "./sidebar-project-filter";
import { usePanelStore } from "@/stores/panel-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import type { ProjectSummary } from "@/utils/projects";
import { filterWorkspacesByLabels } from "./sidebar-labels";

/** The sidebar's host-scoped directory may hydrate after Cmd-K's cached catalog. */
export function reconcileSidebarProjectFilters(
  key: string,
  catalog: readonly Pick<SidebarProjectEntry, "viewKey" | "workspaces">[],
  entriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>,
) {
  const project = catalog.find((item) => item.viewKey === key);
  if (!project) return;
  const view = useSidebarViewStore.getState();
  const effective = resolveActiveProjectFilters(
    view.projectFilters,
    new Set(catalog.map((item) => item.viewKey)),
  );
  if (effective.length && !effective.includes(key)) view.toggleProjectFilter(key);

  const entries = project.workspaces.flatMap((row) => {
    const entry = entriesByKey.get(row.workspaceKey);
    return entry ? [entry] : [];
  });
  if (entries.length !== project.workspaces.length) return;
  if (!view.showBackground && entries.length && entries.every((row) => row.background))
    view.toggleBackground();
  const visible = useSidebarViewStore.getState().showBackground
    ? entries
    : entries.filter((row) => !row.background);
  if (
    view.labelFilter.labels.length &&
    !filterWorkspacesByLabels({ workspaces: visible, ...view.labelFilter }).length
  )
    view.clearLabelFilter();
}

export function revealSidebarProject(
  project: Pick<ProjectSummary, "hosts">,
  layout: { isCompact: boolean; docked: boolean },
) {
  const view = useSidebarViewStore.getState();
  const firstHost = project.hosts[0];
  if (!firstHost) return;
  if (
    view.hostFilters.length &&
    !project.hosts.some((host) => view.hostFilters.includes(host.serverId))
  ) {
    view.toggleHostFilter(firstHost.serverId);
  }
  if (view.groupMode !== "project") view.setGroupMode("project");
  useSidebarJump.setState({
    pending: {
      kind: "project",
      hosts: project.hosts.map(({ serverId, projectId }) => ({ serverId, projectId })),
    },
  });
  const panels = usePanelStore.getState();
  panels.exitFocusMode();
  panels.openAgentListForLayout(layout);
  // If the requested dock fits, the shell reconciles the overlay away when it publishes "dock".
  if (!layout.isCompact && !layout.docked) panels.showMobileAgentList();
}
