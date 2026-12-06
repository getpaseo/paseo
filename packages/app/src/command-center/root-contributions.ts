import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import type { CommandCenterContribution, CommandCenterIcon } from "./contributions";

export interface GroupingCommandCenterSource {
  groupMode: SidebarGroupMode;
  /** True when a plugin sidebar view is currently replacing the built-in Project/Status list. */
  hasActivePluginSidebarView: boolean;
  labels: {
    section: string;
    groupByProject: string;
    groupByStatus: string;
  };
  icons: {
    project?: CommandCenterIcon;
    status?: CommandCenterIcon;
  };
  setGroupMode(mode: SidebarGroupMode): void;
}

function buildModeContribution(
  source: GroupingCommandCenterSource,
  target: SidebarGroupMode,
  id: string,
): CommandCenterContribution {
  return {
    id,
    group: "actions",
    groupRank: 0,
    rank: 8,
    keywords: ["group", "grouping", "sort", "sidebar", "project", "status"],
    visibility: "query",
    run: () => source.setGroupMode(target),
    presentation: {
      kind: "action",
      title: target === "status" ? source.labels.groupByStatus : source.labels.groupByProject,
      sectionTitle: source.labels.section,
      icon: target === "status" ? source.icons.status : source.icons.project,
    },
  };
}

// One entry that always names the mode you are not in, so it can never read as a no-op.
export function buildGroupingContribution(
  source: GroupingCommandCenterSource,
): CommandCenterContribution {
  // Collapse into nextGroupMode() from sidebar-view-store once #2504 lands.
  const target: SidebarGroupMode = source.groupMode === "project" ? "status" : "project";
  return buildModeContribution(source, target, "sidebar-grouping");
}

// When a plugin sidebar view is active, neither built-in grouping is active so both are offered.
export function buildGroupingContributions(
  source: GroupingCommandCenterSource,
): CommandCenterContribution[] {
  if (!source.hasActivePluginSidebarView) {
    return [buildGroupingContribution(source)];
  }
  return [
    buildModeContribution(source, "project", "sidebar-grouping-project"),
    buildModeContribution(source, "status", "sidebar-grouping-status"),
  ];
}
