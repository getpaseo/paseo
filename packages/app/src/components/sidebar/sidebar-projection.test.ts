import { i18n } from "@/i18n/i18next";
import { describe, expect, it } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  buildSidebarProjection,
  buildSidebarShortcutModel,
  buildSidebarStructuralProjection,
  buildSidebarWorkspaceGroups,
  NO_PROJECT_GROUP_KEY,
} from "./sidebar-projection";
import type { SidebarSort } from "./sidebar-sort";

function makeWorkspace(
  id: string,
  statusBucket: SidebarWorkspaceEntry["statusBucket"] = "done",
  labels: string[] = [],
  projectViewKey = "project",
) {
  const placement: SidebarWorkspacePlacement = {
    workspaceKey: `srv:${id}`,
    serverId: "srv",
    workspaceId: id,
    projectViewKey,
    projectName: "Project",
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
  };
  const entry: SidebarWorkspaceEntry = {
    ...placement,
    workspaceDirectory: "",
    workspaceDirectoryLabel: "",
    title: null,
    currentBranch: null,
    statusBucket,
    statusEnteredAt: null,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    labels,
  };
  return { placement, entry };
}

function makeProject(
  workspaces: SidebarWorkspacePlacement[],
  viewKey = "project",
): SidebarProjectEntry {
  return {
    viewKey,
    projectName: "Project",
    projectKind: "git",
    iconWorkingDir: `/repo/${viewKey}`,
    hosts: [
      {
        serverId: "srv",
        projectId: viewKey,
        iconWorkingDir: `/repo/${viewKey}`,
        worktreeSupport: "supported" as const,
      },
    ],
    workspaces,
  };
}

function projectionInput(options?: {
  groupMode?: "project" | "status" | "none";
  workspaceSort?: SidebarSort;
  pinnedCollapsed?: boolean;
  workspacesCollapsed?: boolean;
}) {
  const pinned = makeWorkspace("pinned", "running");
  const unpinned = makeWorkspace("unpinned", "needs_input");
  return {
    projects: [makeProject([pinned.placement, unpinned.placement])],
    unownedWorkspaces: [] as SidebarWorkspacePlacement[],
    pinnedKeys: {
      pinnedWorkspaceKeys: [pinned.placement.workspaceKey],
      pinnedAtByKey: { [pinned.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
    },
    pinnedWorkspaceOrder: [],
    workspaceEntriesByKey: new Map([
      [pinned.entry.workspaceKey, pinned.entry],
      [unpinned.entry.workspaceKey, unpinned.entry],
    ]),
    projectNamesByViewKey: new Map([["project", "Project"]]),
    groupMode: options?.groupMode ?? ("project" as const),
    workspaceSort: options?.workspaceSort ?? ("created" as const),
    workspaceSortSupported: true,
    pinnedCollapsed: options?.pinnedCollapsed ?? false,
    workspacesCollapsed: options?.workspacesCollapsed ?? false,
    collapsedProjectKeys: new Set<string>(),
    collapsedWorkspaceGroupKeys: new Set<string>(),
    t: i18n.t,
  };
}

/**
 * Two projects, one workspace each, both labelled — so every grouping mode puts rows from more
 * than one project on screen, and a mode that asked for fewer icons than it renders would show it.
 */
function twoProjectInput(groupMode: "project" | "status" | "none") {
  const first = makeWorkspace("first", "running", ["Urgent"], "project");
  const second = makeWorkspace("second", "needs_input", ["Backend"], "other-project");
  return {
    ...projectionInput({ groupMode }),
    projects: [makeProject([first.placement]), makeProject([second.placement], "other-project")],
    pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
    workspaceEntriesByKey: new Map([
      [first.entry.workspaceKey, first.entry],
      [second.entry.workspaceKey, second.entry],
    ]),
    projectNamesByViewKey: new Map([
      ["project", "Project"],
      ["other-project", "Other project"],
    ]),
  };
}

function rowIds(rows: readonly { workspaceId: string }[] | undefined): string[] {
  return (rows ?? []).map((entry) => entry.workspaceId);
}

function iconTargetViewKeys(projection: ReturnType<typeof buildSidebarProjection>): string[] {
  return projection.projectIconTargets.map((target) => target.projectViewKey);
}

function groupedRowIds(projection: ReturnType<typeof buildSidebarProjection>): string[] {
  return projection.workspaceGroups.flatMap((group) => rowIds(group.rows));
}

describe("buildSidebarProjection", () => {
  // The rule that outlived the bug it was written for: a project icon is fetched per project, so
  // whatever a mode groups by, the rows it produces can only reference projects already covered.
  for (const groupMode of ["project", "status", "none"] as const) {
    it(`covers every row ${groupMode} grouping renders with a project icon target`, () => {
      const projection = buildSidebarProjection(twoProjectInput(groupMode));
      const covered = new Set(projection.projectIconTargets.map((target) => target.projectViewKey));

      // Every leading visual the sidebar can paint from this projection: pinned rows, grouped
      // rows, project headers and the rows under them.
      const renderedProjectViewKeys = new Set<string | null>();
      for (const entry of projection.pinnedGroups.pinnedChats) {
        renderedProjectViewKeys.add(entry.projectViewKey);
      }
      for (const group of projection.workspaceGroups) {
        for (const entry of group.rows) renderedProjectViewKeys.add(entry.projectViewKey);
      }
      for (const project of projection.pinnedGroups.unpinnedProjects) {
        renderedProjectViewKeys.add(project.viewKey);
        for (const entry of project.workspaces) renderedProjectViewKeys.add(entry.projectViewKey);
      }

      expect([...renderedProjectViewKeys].sort()).toEqual(["other-project", "project"]);
      expect(
        [...renderedProjectViewKeys].filter((viewKey) => viewKey === null || !covered.has(viewKey)),
      ).toEqual([]);
    });
  }

  it("uses one pin-aware projection for project rows and shortcut order", () => {
    const projection = buildSidebarProjection(projectionInput());

    expect(projection.pinnedGroups.pinnedChats.map((entry) => entry.workspaceId)).toEqual([
      "pinned",
    ]);
    const remainingProject = projection.pinnedGroups.unpinnedProjects[0];
    expect(remainingProject?.workspaces.map((entry) => entry.workspaceId)).toEqual(["unpinned"]);
    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "pinned" },
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("keeps pinned chats above status groups and removes them from those groups", () => {
    const projection = buildSidebarProjection(projectionInput({ groupMode: "status" }));

    expect(projection.workspaceGroups.map((group) => group.key)).toEqual(["needs_input"]);
    expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual(["unpinned"]);
    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "pinned" },
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });

  it("does not number pinned chats while the pinned section is collapsed", () => {
    const projection = buildSidebarProjection(
      projectionInput({ groupMode: "status", pinnedCollapsed: true }),
    );

    expect(projection.shortcutModel.shortcutTargets).toEqual([
      { serverId: "srv", workspaceId: "unpinned" },
    ]);
  });
  // The open workspace's row stays under a folded header, but like every row a fold hides, it
  // takes no number: Cmd+1 to 9 walk the rows of open containers only.
  for (const groupMode of ["project", "status", "none"] as const) {
    it(`does not number any row under a folded Workspaces section in ${groupMode} grouping`, () => {
      const projection = buildSidebarProjection(
        projectionInput({ groupMode, workspacesCollapsed: true }),
      );

      expect(projection.shortcutModel.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
      ]);
    });
  }

  describe("workspaces with no project", () => {
    function unowned(id: string) {
      const { placement, entry } = makeWorkspace(id, "done");
      const fields = {
        projectViewKey: null,
        projectName: null,
        projectKind: null,
        workspaceKind: "directory" as const,
      };
      return { placement: { ...placement, ...fields }, entry: { ...entry, ...fields } };
    }

    function withUnowned(
      options: Parameters<typeof projectionInput>[0] & { collapsedNoProject?: boolean },
    ) {
      const base = projectionInput(options);
      const scratch = unowned("scratch");
      return {
        ...base,
        unownedWorkspaces: [scratch.placement],
        workspaceEntriesByKey: new Map([
          ...base.workspaceEntriesByKey,
          [scratch.entry.workspaceKey, scratch.entry],
        ]),
        collapsedWorkspaceGroupKeys: new Set<string>(
          options?.collapsedNoProject ? [NO_PROJECT_GROUP_KEY] : [],
        ),
      };
    }

    it("numbers them after pinned chats and before the projects", () => {
      const projection = buildSidebarProjection(withUnowned({ groupMode: "project" }));

      expect(rowIds(projection.pinnedGroups.unpinnedUnownedWorkspaces)).toEqual(["scratch"]);
      expect(projection.shortcutModel.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "scratch" },
        { serverId: "srv", workspaceId: "unpinned" },
      ]);
    });

    it("takes no number while the No project group is folded", () => {
      const projection = buildSidebarProjection(
        withUnowned({ groupMode: "project", collapsedNoProject: true }),
      );

      expect(projection.shortcutModel.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "unpinned" },
      ]);
    });

    it("moves a pinned one into Pinned and out of the No project group", () => {
      const input = withUnowned({ groupMode: "project" });
      const projection = buildSidebarProjection({
        ...input,
        pinnedKeys: {
          pinnedWorkspaceKeys: ["srv:scratch"],
          pinnedAtByKey: { "srv:scratch": "2026-07-12T12:00:00.000Z" },
        },
      });

      expect(rowIds(projection.pinnedGroups.pinnedChats)).toEqual(["scratch"]);
      expect(projection.pinnedGroups.unpinnedUnownedWorkspaces).toEqual([]);
    });

    it("asks for no project icon", () => {
      const projection = buildSidebarProjection(withUnowned({ groupMode: "project" }));

      expect(iconTargetViewKeys(projection)).toEqual(["project"]);
    });

    for (const groupMode of ["status", "none"] as const) {
      it(`lists them among the rows in ${groupMode} grouping`, () => {
        const projection = buildSidebarProjection(withUnowned({ groupMode }));

        expect(groupedRowIds(projection)).toContain("scratch");
      });
    }
  });

  describe("ungrouped", () => {
    function ungroupedInput(workspaceSort: SidebarSort) {
      const pinned = makeWorkspace("pinned", "running");
      const old = makeWorkspace("old", "done");
      const recent = makeWorkspace("recent", "done");
      old.entry.name = "alpha";
      recent.entry.name = "zulu";
      old.entry.createdAt = new Date("2026-01-01T00:00:00Z");
      old.entry.statusEnteredAt = new Date("2026-03-02T00:00:00Z");
      recent.entry.createdAt = new Date("2026-02-01T00:00:00Z");
      recent.entry.statusEnteredAt = new Date("2026-03-01T00:00:00Z");
      return {
        ...projectionInput({ groupMode: "none", workspaceSort }),
        projects: [makeProject([pinned.placement, old.placement, recent.placement])],
        pinnedKeys: {
          pinnedWorkspaceKeys: [pinned.placement.workspaceKey],
          pinnedAtByKey: { [pinned.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
        },
        workspaceEntriesByKey: new Map(
          [pinned, old, recent].map(({ entry }) => [entry.workspaceKey, entry]),
        ),
      };
    }

    it("is one headerless list of the unpinned workspaces, with pinned chats above it", () => {
      const projection = buildSidebarProjection(ungroupedInput("created"));

      expect(projection.workspaceGroups).toHaveLength(1);
      expect(projection.workspaceGroups[0]?.leading).toBeNull();
      expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual(["recent", "old"]);
      expect(rowIds(projection.pinnedGroups.pinnedChats)).toEqual(["pinned"]);
      expect(projection.shortcutModel.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "recent" },
        { serverId: "srv", workspaceId: "old" },
      ]);
    });

    it("orders the list by the stored sort", () => {
      const byStatusChange = buildSidebarProjection(ungroupedInput("statusChange"));

      expect(rowIds(byStatusChange.workspaceGroups[0]?.rows)).toEqual(["old", "recent"]);
    });

    it("orders the flat list by status without group headers when sort is status", () => {
      const pinned = makeWorkspace("pinned", "running");
      const doneRecent = makeWorkspace("done-recent", "done");
      doneRecent.entry.statusEnteredAt = new Date("2026-03-05T00:00:00Z");
      const ready = makeWorkspace("ready", "attention");
      ready.entry.statusEnteredAt = new Date("2026-03-01T00:00:00Z");
      const running = makeWorkspace("running", "running");
      running.entry.statusEnteredAt = new Date("2026-03-02T00:00:00Z");

      const entries = new Map<string, SidebarWorkspaceEntry>();
      for (const { entry } of [pinned, doneRecent, ready, running]) {
        entries.set(entry.workspaceKey, entry);
      }
      const projection = buildSidebarProjection({
        ...projectionInput({ groupMode: "none", workspaceSort: "status" }),
        projects: [
          makeProject([pinned.placement, doneRecent.placement, ready.placement, running.placement]),
        ],
        pinnedKeys: {
          pinnedWorkspaceKeys: [pinned.placement.workspaceKey],
          pinnedAtByKey: { [pinned.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
        },
        workspaceEntriesByKey: entries,
      });

      expect(projection.workspaceGroups).toHaveLength(1);
      expect(projection.workspaceGroups[0]?.leading).toBeNull();
      expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual([
        "ready",
        "running",
        "done-recent",
      ]);
      expect(rowIds(projection.pinnedGroups.pinnedChats)).toEqual(["pinned"]);
      expect(projection.shortcutModel.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "ready" },
        { serverId: "srv", workspaceId: "running" },
        { serverId: "srv", workspaceId: "done-recent" },
      ]);
    });

    it("orders by name when a host cannot supply the sort times", () => {
      const projection = buildSidebarProjection({
        ...ungroupedInput("created"),
        workspaceSortSupported: false,
      });

      expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual(["old", "recent"]);
    });

    it("reads a stored sort this grouping does not offer as Created", () => {
      const projection = buildSidebarProjection(ungroupedInput("manual"));

      expect(rowIds(projection.workspaceGroups[0]?.rows)).toEqual(["recent", "old"]);
    });
  });

  describe("structural vs entry-dependent projection split", () => {
    it("computes structural pinnedGroups and projectIconTargets independently from workspace entries", () => {
      const input = projectionInput({ groupMode: "project" });
      const structural = buildSidebarStructuralProjection({
        projects: input.projects,
        unownedWorkspaces: input.unownedWorkspaces,
        pinnedKeys: input.pinnedKeys,
        pinnedWorkspaceOrder: input.pinnedWorkspaceOrder,
      });

      const groupsFirst = buildSidebarWorkspaceGroups({
        groupMode: "project",
        pinnedKeys: input.pinnedKeys,
        workspaceEntriesByKey: input.workspaceEntriesByKey,
        projectNamesByViewKey: input.projectNamesByViewKey,
        workspaceSort: input.workspaceSort,
        workspaceSortSupported: input.workspaceSortSupported,
        t: input.t,
      });
      const groupsSecond = buildSidebarWorkspaceGroups({
        groupMode: "project",
        pinnedKeys: input.pinnedKeys,
        workspaceEntriesByKey: new Map(),
        projectNamesByViewKey: input.projectNamesByViewKey,
        workspaceSort: input.workspaceSort,
        workspaceSortSupported: input.workspaceSortSupported,
        t: input.t,
      });

      expect(groupsFirst).toBe(groupsSecond);
      expect(groupsFirst).toEqual([]);

      const shortcuts = buildSidebarShortcutModel({
        groupMode: "project",
        pinnedGroups: structural.pinnedGroups,
        workspaceGroups: groupsFirst,
        pinnedCollapsed: input.pinnedCollapsed,
        workspacesCollapsed: input.workspacesCollapsed,
        collapsedProjectKeys: input.collapsedProjectKeys,
        collapsedWorkspaceGroupKeys: input.collapsedWorkspaceGroupKeys,
      });
      expect(shortcuts.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "unpinned" },
      ]);
      expect(structural.projectIconTargets).toHaveLength(1);
      expect(structural.projectIconTargets[0]?.projectViewKey).toBe("project");
    });
  });
});
