import { describe, expect, it } from "vitest";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import type { CommandCenterIconProps } from "./contributions";
import {
  buildGroupingContribution,
  buildGroupingContributions,
  type GroupingCommandCenterSource,
} from "./root-contributions";

function ProjectIcon(_props: CommandCenterIconProps) {
  return null;
}

function StatusIcon(_props: CommandCenterIconProps) {
  return null;
}

function source(
  groupMode: SidebarGroupMode,
  options: { hasActivePluginSidebarView?: boolean } = {},
): {
  value: GroupingCommandCenterSource;
  applied: SidebarGroupMode[];
} {
  const applied: SidebarGroupMode[] = [];
  return {
    value: {
      groupMode,
      hasActivePluginSidebarView: options.hasActivePluginSidebarView ?? false,
      labels: {
        section: "Actions",
        groupByProject: "Group by project",
        groupByStatus: "Group by status",
      },
      icons: { project: ProjectIcon, status: StatusIcon },
      setGroupMode: (mode) => applied.push(mode),
    },
    applied,
  };
}

describe("grouping command center contribution", () => {
  it("offers status while grouped by project", () => {
    const fixture = source("project");
    const contribution = buildGroupingContribution(fixture.value);

    expect(contribution.presentation).toMatchObject({
      title: "Group by status",
      icon: StatusIcon,
    });

    contribution.run?.();
    expect(fixture.applied).toEqual(["status"]);
  });

  it("offers project while grouped by status", () => {
    const fixture = source("status");
    const contribution = buildGroupingContribution(fixture.value);

    expect(contribution.presentation).toMatchObject({
      title: "Group by project",
      icon: ProjectIcon,
    });

    contribution.run?.();
    expect(fixture.applied).toEqual(["project"]);
  });

  it("keeps a stable id across both modes so the registry tiebreak never moves", () => {
    expect(buildGroupingContribution(source("project").value).id).toBe(
      buildGroupingContribution(source("status").value).id,
    );
  });

  it("stays out of the default empty-query list", () => {
    for (const mode of ["project", "status"] as const) {
      const contribution = buildGroupingContribution(source(mode).value);
      expect(contribution.visibility).toBe("query");
      expect(contribution.group).toBe("actions");
      // 6 is keyboard-shortcuts and 7 belongs to the workspace actions in #3013.
      expect(contribution.rank).toBe(8);
    }
  });

  it("offers only the opposite built-in mode when no plugin sidebar view is active", () => {
    const contributions = buildGroupingContributions(source("project").value);
    expect(contributions).toHaveLength(1);
    expect(contributions[0]?.id).toBe("sidebar-grouping");
    expect(contributions[0]?.presentation).toMatchObject({ title: "Group by status" });
  });

  it("offers both project and status when a plugin sidebar view is active", () => {
    const fixture = source("project", { hasActivePluginSidebarView: true });
    const contributions = buildGroupingContributions(fixture.value);

    expect(contributions.map((item) => item.id)).toEqual([
      "sidebar-grouping-project",
      "sidebar-grouping-status",
    ]);
    expect(contributions.map((item) => item.presentation)).toMatchObject([
      { kind: "action", title: "Group by project", icon: ProjectIcon },
      { kind: "action", title: "Group by status", icon: StatusIcon },
    ]);

    contributions[0]?.run?.();
    contributions[1]?.run?.();
    expect(fixture.applied).toEqual(["project", "status"]);
  });
});
