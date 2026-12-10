import { useSidebarJump } from "./sidebar-jump";
import { resolveActiveProjectFilters } from "./sidebar-project-filter";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import type { ProjectSummary } from "@/utils/projects";
import { filterWorkspacesByLabels } from "./sidebar-labels";

export function revealSidebarProject(project: ProjectSummary, catalog: readonly ProjectSummary[]) {
  const view = useSidebarViewStore.getState();
  const firstHost = project.hosts[0];
  if (!firstHost) return;
  let placements = project.hosts.filter(
    (host) => !view.hostFilters.length || view.hostFilters.includes(host.serverId),
  );
  if (!placements.length) {
    view.toggleHostFilter(firstHost.serverId);
    placements = [firstHost];
  }
  const { hostFilters } = useSidebarViewStore.getState();
  const visibleKeys = catalog
    .filter(
      (item) =>
        !hostFilters.length || item.hosts.some((host) => hostFilters.includes(host.serverId)),
    )
    .map((item) => item.viewKey);
  const effective = resolveActiveProjectFilters(view.projectFilters, new Set(visibleKeys));
  if (effective.length && !effective.includes(project.viewKey)) {
    view.toggleProjectFilter(project.viewKey);
  }
  const workspaces = placements.flatMap((host) => host.workspaces);
  if (!view.showBackground && workspaces.length && workspaces.every((row) => row.background)) {
    view.toggleBackground();
  }
  if (view.labelFilter.labels.length) {
    const showBackground = useSidebarViewStore.getState().showBackground;
    const sessions = useSessionStore.getState().sessions;
    const visible = placements.flatMap((host) =>
      host.workspaces.flatMap((row) => {
        const entry = sessions[host.serverId]?.workspaces.get(row.id);
        return entry && (!entry.background || showBackground) ? [entry] : [];
      }),
    );
    if (!filterWorkspacesByLabels({ workspaces: visible, ...view.labelFilter }).length)
      view.clearLabelFilter();
  }
  if (view.groupMode !== "project") view.setGroupMode("project");
  const sections = useSidebarCollapsedSectionsStore.getState();
  if (sections.collapsedWorkspaces) sections.toggleWorkspacesCollapsed();
  if (sections.collapsedProjectKeys.has(project.viewKey))
    sections.setProjectCollapsed(project.viewKey, false);
  useSidebarJump.setState({ pending: { kind: "project", key: project.viewKey } });
  const panels = usePanelStore.getState();
  panels.exitFocusMode();
  panels.openAgentListForLayout(panels.layout);
  // If the requested dock fits, the shell reconciles the overlay away when it publishes "dock".
  if (!panels.layout.isCompact && panels.layout.leftSidebar !== "dock")
    panels.showMobileAgentList();
}
