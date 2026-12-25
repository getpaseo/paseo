import { describe, expect, it } from "vitest";
import { resolveSidebarGroupVisibility } from "@/components/sidebar/sidebar-group-visibility";
import type { SidebarSort } from "@/components/sidebar/sidebar-sort";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { i18n } from "@/i18n/i18next";
import {
  resolveProjectCreateHost,
  resolveSidebarProjectIconTargets,
} from "@/utils/sidebar-project-row-model";
import {
  ACTIVITY_GROUP_KEY,
  buildSidebarProjection,
  buildSidebarShortcutsProjection,
  collectVisibleKeys,
  NO_PROJECT_GROUP_KEY,
  PINNED_EXPAND_KEY,
  resolveEffectiveSidebarSelection,
  resolveNoProjectCreateServerId,
} from "./projection";
import type { ProjectionInput, SidebarRowPlacement, SidebarSection } from "./types";

function makeWorkspace(
  id: string,
  statusBucket: SidebarWorkspaceEntry["statusBucket"] = "done",
  labels: string[] = [],
  projectViewKey = "project",
  options?: {
    serverId?: string;
    projectName?: string;
    entryProjectName?: string;
    createdAt?: Date | null;
    lastUserMessageAt?: Date | null;
    statusEnteredAt?: Date | null;
    name?: string;
  },
) {
  const serverId = options?.serverId ?? "srv";
  const placement: SidebarWorkspacePlacement = {
    workspaceKey: `${serverId}:${id}`,
    serverId,
    workspaceId: id,
    projectViewKey,
    projectName: options?.projectName ?? "Project",
    projectKind: "git",
    workspaceKind: "worktree",
    name: options?.name ?? id,
  };
  const entry: SidebarWorkspaceEntry = {
    ...placement,
    projectName: options?.entryProjectName ?? options?.projectName ?? "Project",
    workspaceDirectory: `/repo/${projectViewKey}/${id}`,
    workspaceDirectoryLabel: id,
    title: null,
    currentBranch: null,
    statusBucket,
    statusEnteredAt: options?.statusEnteredAt ?? null,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: options?.createdAt ?? null,
    lastUserMessageAt: options?.lastUserMessageAt ?? null,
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

function makeUnownedWorkspace(
  id: string,
  statusBucket: SidebarWorkspaceEntry["statusBucket"] = "done",
  serverId = "srv",
) {
  const { placement, entry } = makeWorkspace(id, statusBucket, [], "unused", { serverId });
  const fields = {
    projectViewKey: null,
    projectName: null,
    projectKind: null,
    workspaceKind: "directory" as const,
  };
  return {
    placement: { ...placement, ...fields },
    entry: { ...entry, ...fields },
  };
}

function makeProject(
  workspaces: SidebarWorkspacePlacement[],
  viewKey = "project",
  options?: {
    projectName?: string;
    hosts?: SidebarProjectEntry["hosts"];
  },
): SidebarProjectEntry {
  return {
    viewKey,
    projectName: options?.projectName ?? "Project",
    projectKind: "git",
    iconWorkingDir: `/repo/${viewKey}`,
    hosts: options?.hosts ?? [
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

function baseInput(overrides: Partial<ProjectionInput> = {}): ProjectionInput {
  const pinned = makeWorkspace("pinned", "running");
  const unpinned = makeWorkspace("unpinned", "needs_input");
  return {
    projects: [makeProject([pinned.placement, unpinned.placement])],
    unownedWorkspaces: [],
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
    groupMode: "project",
    workspaceSort: "created",
    workspaceSortSupported: true,
    pinnedCollapsed: false,
    workspacesCollapsed: false,
    collapsedProjectKeys: new Set(),
    collapsedWorkspaceGroupKeys: new Set(),
    t: i18n.t,
    expanded: new Set(),
    badges: new Map(),
    icons: new Map(),
    pinning: new Set(["srv"]),
    allServerIds: ["srv"],
    connected: new Set(["srv"]),
    capabilities: new Map([["srv", { workspaceMultiplicity: true, projectlessWorkspaces: true }]]),
    hasActiveFilter: false,
    sidebarFilterEmpty: false,
    isInitialLoad: false,
    ...overrides,
  };
}

function findSection(sections: readonly SidebarSection[], key: string): SidebarSection | undefined {
  for (const section of sections) {
    if (section.key === key) return section;
    for (const block of section.body) {
      if (block.kind === "sections") {
        const match = findSection(block.items, key);
        if (match) return match;
      }
    }
  }
  return undefined;
}

function workspaceIdFromKey(key: string): string {
  return key.slice(key.indexOf(":") + 1);
}

function sectionRowIds(
  section: SidebarSection | undefined,
  activeSelectionKey: string | null = null,
): string[] {
  if (!section) return [];
  const resolved = resolveSidebarGroupVisibility(section.rows, activeSelectionKey);
  const ids: string[] = [];
  if (resolved.leading) ids.push(workspaceIdFromKey(resolved.leading.key));
  for (const row of resolved.items) ids.push(workspaceIdFromKey(row.key));
  return ids;
}

function collectAllRows(
  sections: readonly SidebarSection[],
  activeSelectionKey: string | null = null,
): SidebarRowPlacement[] {
  const rows: SidebarRowPlacement[] = [];
  const visit = (section: SidebarSection) => {
    const resolved = resolveSidebarGroupVisibility(section.rows, activeSelectionKey);
    if (resolved.leading) rows.push(resolved.leading);
    rows.push(...resolved.items);
    for (const block of section.body) {
      if (block.kind === "sections") block.items.forEach(visit);
    }
  };
  sections.forEach(visit);
  return rows;
}

function childSectionsOf(section: SidebarSection | undefined): SidebarSection[] {
  if (!section) return [];
  return section.body.flatMap((block): SidebarSection[] =>
    block.kind === "sections" ? [...block.items] : [],
  );
}

function rowWorkspaceIds(rows: readonly SidebarRowPlacement[]): string[] {
  return rows.map((row) => workspaceIdFromKey(row.key));
}

function sectionKeys(sections: readonly SidebarSection[]): string[] {
  return sections.map((section) => section.key);
}

function buildPinnedFixture(count: number) {
  const items = Array.from({ length: count }, (_, i) => makeWorkspace(`p-${i + 1}`, "running"));
  const pinnedAtByKey: Record<string, string> = {};
  for (let idx = 0; idx < items.length; idx += 1) {
    pinnedAtByKey[items[idx]!.placement.workspaceKey] = new Date(
      Date.UTC(2026, 6, 30 - idx),
    ).toISOString();
  }
  return {
    placements: items.map((x) => x.placement),
    pinnedWorkspaceKeys: items.map((x) => x.placement.workspaceKey),
    pinnedAtByKey,
    entries: new Map(items.map((x) => [x.entry.workspaceKey, x.entry])),
  };
}

function makeWorkspaceCollection(items: ReturnType<typeof makeWorkspace>[]) {
  return {
    placements: items.map((w) => w.placement),
    entries: new Map(items.map((w) => [w.entry.workspaceKey, w.entry])),
  };
}

describe("buildSidebarProjection (unified Phase 2 data model)", () => {
  for (const groupMode of ["project", "status", "none"] as const) {
    it(`covers every rendered row with a projectIconTarget in ${groupMode} mode`, () => {
      const first = makeWorkspace("first", "running", ["Urgent"], "project");
      const second = makeWorkspace("second", "needs_input", ["Backend"], "other-project", {
        projectName: "Other project",
      });
      const projects = [
        makeProject([first.placement], "project"),
        makeProject([second.placement], "other-project", { projectName: "Other project" }),
      ];
      const entriesByKey = new Map([
        [first.entry.workspaceKey, first.entry],
        [second.entry.workspaceKey, second.entry],
      ]);
      const projection = buildSidebarProjection(
        baseInput({
          groupMode,
          projects,
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: entriesByKey,
          projectNamesByViewKey: new Map([
            ["project", "Project"],
            ["other-project", "Other project"],
          ]),
        }),
      );

      const covered = new Set(
        resolveSidebarProjectIconTargets(projects).map((target) => target.projectViewKey),
      );
      const renderedProjectKeys = new Set(
        collectAllRows(projection.sections).map((row) => entriesByKey.get(row.key)?.projectViewKey),
      );
      expect([...renderedProjectKeys].sort()).toEqual(["other-project", "project"]);
      for (const key of renderedProjectKeys) {
        expect(key).not.toBeNull();
        expect(covered.has(key!)).toBe(true);
      }
    });
  }

  it("emits Pinned as the first section with pins reorder, and Workspaces below it in all modes", () => {
    for (const groupMode of ["project", "status", "none"] as const) {
      const projection = buildSidebarProjection(baseInput({ groupMode }));
      expect(projection.sections.map((s) => s.key)).toEqual([
        "section:pinned",
        "section:workspaces",
      ]);
      const pinned = projection.sections[0]!;
      expect(pinned.header?.testID).toBe("sidebar-pinned-section-header");
      expect(pinned.header?.ruled).toBe(false);
      expect(pinned.rows).toMatchObject({
        kind: "all",
        order: { kind: "pins" },
        listTestID: "sidebar-pinned-list",
      });
      expect(sectionRowIds(pinned)).toEqual(["pinned"]);

      const workspaces = projection.sections[1]!;
      expect(workspaces.header?.testID).toBe("sidebar-workspaces-section-header");
      expect(workspaces.header?.ruled).toBe(true);
      expect(workspaces.header?.showRule).toBe(false);
      expect(workspaces.header?.displayMenu).toBe(true);
      expect(projection.scrollTestID).toBe(
        groupMode === "project"
          ? "sidebar-project-workspace-list-scroll"
          : "sidebar-status-list-scroll",
      );
      expect(projection.shortcuts.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "unpinned" },
      ]);
    }
  });

  it("retains project header and shows empty ghost create row when all its workspaces are pinned", () => {
    const only = makeWorkspace("only", "running");
    const projection = buildSidebarProjection(
      baseInput({
        projects: [makeProject([only.placement])],
        pinnedKeys: {
          pinnedWorkspaceKeys: [only.placement.workspaceKey],
          pinnedAtByKey: { [only.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
        },
        workspaceEntriesByKey: new Map([[only.entry.workspaceKey, only.entry]]),
      }),
    );

    expect(sectionRowIds(findSection(projection.sections, "section:pinned"))).toEqual(["only"]);
    const projectSection = findSection(projection.sections, "project:project");
    expect(projectSection?.header?.title).toBe("Project");
    expect(projectSection?.body).toEqual([
      {
        kind: "create",
        target: expect.objectContaining({
          kind: "inProject",
          ghostTestID: "sidebar-project-new-workspace-row-project",
        }),
      },
    ]);
  });

  it("handles collapsed peeks at both section and group levels without numbering them in shortcuts", () => {
    for (const groupMode of ["project", "status", "none"] as const) {
      const projection = buildSidebarProjection(
        baseInput({
          groupMode,
          pinnedCollapsed: true,
          workspacesCollapsed: true,
        }),
      );
      const activeKey = "srv:unpinned";
      const pinned = findSection(projection.sections, "section:pinned")!;
      const resolvedPinned = resolveSidebarGroupVisibility(pinned.rows, activeKey);
      expect(resolvedPinned.leading).toBeNull();
      expect(resolvedPinned.items).toEqual([]);

      const workspaces = findSection(projection.sections, "section:workspaces")!;
      const resolvedWorkspaces = resolveSidebarGroupVisibility(workspaces.rows, activeKey);
      expect(resolvedWorkspaces.leading?.key).toBe("srv:unpinned");
      expect(resolvedWorkspaces.leading?.project?.name).toBe("Project");
      expect(resolvedWorkspaces.items).toEqual([]);

      // Visible keys include the peek for Shift range; shortcuts exclude folded sections.
      expect(collectVisibleKeys(projection.sections, activeKey)).toEqual(["srv:unpinned"]);
      expect(collectVisibleKeys(projection.sections, null)).toEqual([]);
      expect(projection.shortcuts.shortcutTargets).toEqual([]);
    }
  });

  describe("visibility caps (7/8/9, 20/21/22, late non-Done, promoted leader)", () => {
    function makeManyWorkspaces(
      count: number,
      statusAt?: Record<number, SidebarWorkspaceEntry["statusBucket"]>,
    ) {
      const items = Array.from({ length: count }, (_, i) =>
        makeWorkspace(`w-${i + 1}`, statusAt?.[i] ?? "done", [], "project", {
          createdAt: new Date(Date.UTC(2026, 0, count - i)),
        }),
      );
      return {
        placements: items.map((x) => x.placement),
        entries: new Map(items.map((x) => [x.entry.workspaceKey, x.entry])),
      };
    }

    it.each([
      { count: 7, expectedVisible: 7, expectedMore: null },
      { count: 8, expectedVisible: 7, expectedMore: { expanded: false, hiddenCount: 1 } },
      { count: 9, expectedVisible: 7, expectedMore: { expanded: false, hiddenCount: 2 } },
    ])(
      "enforces 7-row baseline on $count Done rows in project mode",
      ({ count, expectedVisible, expectedMore }) => {
        const { placements, entries } = makeManyWorkspaces(count);
        const projection = buildSidebarProjection(
          baseInput({
            projects: [makeProject(placements)],
            pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
            workspaceEntriesByKey: entries,
          }),
        );
        const section = findSection(projection.sections, "project:project")!;
        const resolved = resolveSidebarGroupVisibility(section.rows, null);
        expect(sectionRowIds(section)).toHaveLength(expectedVisible);
        expect(resolved.more).toEqual(
          expectedMore ? { ...expectedMore, testID: "sidebar-project-show-more-project" } : null,
        );
        expect(collectVisibleKeys(projection.sections, null)).toHaveLength(expectedVisible);
        // Shortcuts include capped rows in original position (numbered 1-9).
        expect(projection.shortcuts.shortcutTargets).toHaveLength(count);
      },
    );

    it.each([
      { count: 20, expectedVisible: 20, expectedMore: null },
      { count: 21, expectedVisible: 20, expectedMore: { expanded: false, hiddenCount: 1 } },
      { count: 22, expectedVisible: 20, expectedMore: { expanded: false, hiddenCount: 2 } },
    ])(
      "enforces 20-row pinned cap regardless of running status ($count pins)",
      ({ count, expectedVisible, expectedMore }) => {
        const fixture = buildPinnedFixture(count);
        const projection = buildSidebarProjection(
          baseInput({
            projects: [makeProject(fixture.placements)],
            pinnedKeys: {
              pinnedWorkspaceKeys: fixture.pinnedWorkspaceKeys,
              pinnedAtByKey: fixture.pinnedAtByKey,
            },
            workspaceEntriesByKey: fixture.entries,
          }),
        );
        const pinned = findSection(projection.sections, "section:pinned")!;
        const resolvedPinned = resolveSidebarGroupVisibility(pinned.rows, null);
        expect(sectionRowIds(pinned)).toHaveLength(expectedVisible);
        expect(resolvedPinned.more).toEqual(
          expectedMore ? { ...expectedMore, testID: "sidebar-pinned-show-more" } : null,
        );
      },
    );

    it("promotes a selected overflow row to leading without duplicating count, and keeps its original shortcut 8", () => {
      const { placements, entries } = makeManyWorkspaces(9);
      const projection = buildSidebarProjection(
        baseInput({
          projects: [makeProject(placements)],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: entries,
        }),
      );
      const section = findSection(projection.sections, "project:project")!;
      const resolved = resolveSidebarGroupVisibility(section.rows, "srv:w-8");
      expect(resolved.leading?.key).toBe("srv:w-8");
      expect(projection.shortcuts.shortcutIndexByWorkspaceKey.get("srv:w-8")).toBe(8);
      expect(rowWorkspaceIds(resolved.items)).toEqual([
        "w-1",
        "w-2",
        "w-3",
        "w-4",
        "w-5",
        "w-6",
        "w-7",
      ]);
      // Only w-9 remains hidden (w-8 is promoted, not counted in hiddenCount).
      expect(resolved.more).toEqual({
        expanded: false,
        hiddenCount: 1,
        testID: "sidebar-project-show-more-project",
      });
      // visibleKeys walks leading first, then baseline visible rows.
      expect(collectVisibleKeys(projection.sections, "srv:w-8")).toEqual([
        "srv:w-8",
        "srv:w-1",
        "srv:w-2",
        "srv:w-3",
        "srv:w-4",
        "srv:w-5",
        "srv:w-6",
        "srv:w-7",
      ]);
    });

    it("shows all rows in normal order with no toggle when the selected row is the only overflow", () => {
      const { placements, entries } = makeManyWorkspaces(8);
      const projection = buildSidebarProjection(
        baseInput({
          projects: [makeProject(placements)],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: entries,
        }),
      );
      const section = findSection(projection.sections, "project:project")!;
      const resolved = resolveSidebarGroupVisibility(section.rows, "srv:w-8");
      expect(resolved.leading).toBeNull();
      expect(resolved.more).toBeNull();
      expect(sectionRowIds(section, "srv:w-8")).toEqual([
        "w-1",
        "w-2",
        "w-3",
        "w-4",
        "w-5",
        "w-6",
        "w-7",
        "w-8",
      ]);
    });

    it("keeps late non-Done rows visible in original order and honors expanded Show less state", () => {
      const { placements, entries } = makeManyWorkspaces(10, { 8: "running" });
      const collapsedMore = buildSidebarProjection(
        baseInput({
          projects: [makeProject(placements)],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: entries,
        }),
      );
      const section = findSection(collapsedMore.sections, "project:project")!;
      expect(sectionRowIds(section)).toEqual([
        "w-1",
        "w-2",
        "w-3",
        "w-4",
        "w-5",
        "w-6",
        "w-7",
        "w-9",
      ]);
      expect(resolveSidebarGroupVisibility(section.rows, null).more?.hiddenCount).toBe(2);

      const expandedMore = buildSidebarProjection(
        baseInput({
          projects: [makeProject(placements)],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: entries,
          expanded: new Set(["project"]),
        }),
      );
      const expandedSection = findSection(expandedMore.sections, "project:project")!;
      expect(sectionRowIds(expandedSection)).toHaveLength(10);
      expect(resolveSidebarGroupVisibility(expandedSection.rows, null).more).toEqual({
        expanded: true,
        hiddenCount: 2,
        testID: "sidebar-project-show-more-project",
      });
    });

    it("treats missing entries as Done for visibility and omits them from rendered rows and visibleKeys", () => {
      const { placements, entries } = makeManyWorkspaces(9);
      entries.delete("srv:w-3");
      const projection = buildSidebarProjection(
        baseInput({
          projects: [makeProject(placements)],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: entries,
        }),
      );
      const section = findSection(projection.sections, "project:project")!;
      expect(sectionRowIds(section)).toEqual(["w-1", "w-2", "w-4", "w-5", "w-6", "w-7"]);
      expect(collectVisibleKeys(projection.sections, null)).not.toContain("srv:w-3");
    });
  });

  describe("collapsed project aggregate status priority", () => {
    it("ranks needs_input > failed > running > waiting > attention > done when collapsed, and null when expanded", () => {
      const attention = makeWorkspace("a", "attention");
      const running = makeWorkspace("r", "running");
      const expanded = buildSidebarProjection(
        baseInput({
          projects: [makeProject([attention.placement, running.placement])],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: new Map([
            [attention.entry.workspaceKey, attention.entry],
            [running.entry.workspaceKey, running.entry],
          ]),
        }),
      );
      expect(findSection(expanded.sections, "project:project")?.header?.mark).toEqual({
        kind: "icon",
        viewKey: "project",
        uri: null,
        status: null,
      });

      const collapsed = buildSidebarProjection(
        baseInput({
          projects: [makeProject([attention.placement, running.placement])],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: new Map([
            [attention.entry.workspaceKey, attention.entry],
            [running.entry.workspaceKey, running.entry],
          ]),
          collapsedProjectKeys: new Set(["project"]),
        }),
      );
      // Deliberately differs from status bucket order: running outranks attention on a collapsed project.
      expect(findSection(collapsed.sections, "project:project")?.header?.mark).toEqual({
        kind: "icon",
        viewKey: "project",
        uri: null,
        status: "running",
      });
    });
  });

  describe("No project, Status, None, empty states, and drag capabilities", () => {
    it("places fixed No project above draggable projects and resolves No project plus target", () => {
      const scratch = makeUnownedWorkspace("scratch", "done", "srv-2");
      const main = makeWorkspace("main", "done", [], "project", { serverId: "srv-1" });
      const projection = buildSidebarProjection(
        baseInput({
          projects: [makeProject([main.placement])],
          unownedWorkspaces: [scratch.placement],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: new Map([
            [main.entry.workspaceKey, main.entry],
            [scratch.entry.workspaceKey, scratch.entry],
          ]),
          workspaceSort: "manual",
          allServerIds: ["srv-1", "srv-2"],
          connected: new Set(["srv-1", "srv-2"]),
          capabilities: new Map([
            ["srv-1", { workspaceMultiplicity: true, projectlessWorkspaces: false }],
            ["srv-2", { workspaceMultiplicity: true, projectlessWorkspaces: true }],
          ]),
        }),
      );

      const workspaces = findSection(projection.sections, "section:workspaces")!;
      expect(workspaces.body).toHaveLength(2);
      expect(workspaces.body[0]).toMatchObject({ kind: "sections", order: null });
      expect(workspaces.body[1]).toMatchObject({
        kind: "sections",
        order: { kind: "projects" },
        testID: "sidebar-project-list",
      });

      const noProject = findSection(projection.sections, "group:no-project")!;
      expect(noProject.header?.mark).toEqual({ kind: "folder" });
      expect(noProject.header?.create).toEqual({
        kind: "noProject",
        fallbackServerId: "srv-2",
        connectedCapableServerIds: ["srv-2"],
        testID: "sidebar-no-project-new-workspace",
      });
      if (noProject.header?.create?.kind === "noProject") {
        expect(resolveNoProjectCreateServerId(noProject.header.create, "srv-1")).toBe("srv-2");
        expect(resolveNoProjectCreateServerId(noProject.header.create, "srv-2")).toBe("srv-2");
      }
      expect(noProject.header?.menu).toBeNull();
      expect(noProject.rows).toMatchObject({ kind: "all", order: null });

      const project = findSection(projection.sections, "project:project")!;
      expect(project.orderKey).toBe("project");
      expect(project.rows).toMatchObject({
        kind: "all",
        order: { kind: "workspaces", viewKey: "project" },
      });

      // No project rows come before project rows in shortcut order.
      expect(projection.shortcuts.shortcutTargets).toEqual([
        { serverId: "srv-2", workspaceId: "scratch" },
        { serverId: "srv-1", workspaceId: "main" },
      ]);
    });

    it("ignores stale fold keys for headerless flat 'all' group in none mode", () => {
      const projection = buildSidebarProjection(
        baseInput({
          groupMode: "none",
          collapsedWorkspaceGroupKeys: new Set(["all"]),
        }),
      );
      const flat = findSection(projection.sections, "flat:all")!;
      expect(flat.header).toBeNull();
      expect(sectionRowIds(flat)).toEqual(["unpinned"]);
      expect(projection.shortcuts.shortcutTargets).toEqual([
        { serverId: "srv", workspaceId: "pinned" },
        { serverId: "srv", workspaceId: "unpinned" },
      ]);
    });

    it("emits clearFilters body when sidebarFilterEmpty and addOrImport when project mode has zero groups", () => {
      const filteredEmpty = buildSidebarProjection(
        baseInput({
          projects: [],
          unownedWorkspaces: [],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: new Map(),
          hasActiveFilter: true,
          sidebarFilterEmpty: true,
        }),
      );
      const wsFiltered = findSection(filteredEmpty.sections, "section:workspaces")!;
      expect(wsFiltered.header?.displayMenu).toBe(true);
      expect(wsFiltered.body).toEqual([{ kind: "empty", view: "clearFilters" }]);

      const projectEmpty = buildSidebarProjection(
        baseInput({
          projects: [],
          unownedWorkspaces: [],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: new Map(),
        }),
      );
      const wsProjectEmpty = findSection(projectEmpty.sections, "section:workspaces")!;
      expect(wsProjectEmpty.header?.displayMenu).toBe(true);
      expect(wsProjectEmpty.body).toEqual([{ kind: "empty", view: "addOrImport" }]);

      const statusEmpty = buildSidebarProjection(
        baseInput({
          groupMode: "status",
          projects: [],
          unownedWorkspaces: [],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: new Map(),
        }),
      );
      const wsStatusEmpty = findSection(statusEmpty.sections, "section:workspaces")!;
      expect(wsStatusEmpty.header?.displayMenu).toBe(true);
      expect(wsStatusEmpty.body).toEqual([]);
    });

    it("preserves project-name source distinction between placement (project mode) and entry (status/none)", () => {
      const merged = makeWorkspace("m1", "running", [], "project", {
        projectName: "Merged Name",
        entryProjectName: "Host Local Name",
      });
      const projectProjection = buildSidebarProjection(
        baseInput({
          groupMode: "project",
          projects: [makeProject([merged.placement], "project", { projectName: "Merged Name" })],
          pinnedKeys: {
            pinnedWorkspaceKeys: [merged.placement.workspaceKey],
            pinnedAtByKey: { [merged.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
          },
          workspaceEntriesByKey: new Map([[merged.entry.workspaceKey, merged.entry]]),
        }),
      );
      const projectPinnedRow = collectAllRows(projectProjection.sections)[0]!;
      expect(projectPinnedRow.project?.name).toBe("Merged Name");

      const statusProjection = buildSidebarProjection(
        baseInput({
          groupMode: "status",
          projects: [makeProject([merged.placement], "project", { projectName: "Merged Name" })],
          pinnedKeys: {
            pinnedWorkspaceKeys: [merged.placement.workspaceKey],
            pinnedAtByKey: { [merged.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
          },
          workspaceEntriesByKey: new Map([[merged.entry.workspaceKey, merged.entry]]),
        }),
      );
      const statusPinnedRow = collectAllRows(statusProjection.sections)[0]!;
      expect(statusPinnedRow.project?.name).toBe("Host Local Name");
    });

    it("matches buildSidebarShortcutsProjection with buildSidebarProjection across all modes", () => {
      for (const groupMode of ["project", "status", "none"] as const) {
        const input = baseInput({ groupMode });
        const full = buildSidebarProjection(input);
        const light = buildSidebarShortcutsProjection(input);
        expect(light.shortcuts.shortcutTargets).toEqual(full.shortcuts.shortcutTargets);
      }
    });

    it("applies cold root selectionEnabled gate in project mode while keeping status/none direct", () => {
      const selected = { serverId: "srv", workspaceId: "unpinned" };
      expect(
        resolveEffectiveSidebarSelection({
          groupMode: "project",
          selected,
          selectionEnabled: false,
        }),
      ).toBeNull();
      expect(
        resolveEffectiveSidebarSelection({
          groupMode: "project",
          selected,
          selectionEnabled: true,
        }),
      ).toBe(selected);
      expect(
        resolveEffectiveSidebarSelection({
          groupMode: "status",
          selected,
          selectionEnabled: false,
        }),
      ).toBe(selected);
      expect(
        resolveEffectiveSidebarSelection({
          groupMode: "none",
          selected,
          selectionEnabled: false,
        }),
      ).toBe(selected);
    });

    it("resolves preferred online capable host imperatively for multi-host project and No project create targets", () => {
      const host1 = { serverId: "srv-1", projectId: "prj-1", iconWorkingDir: "/repo/a" };
      const host2 = { serverId: "srv-2", projectId: "prj-2", iconWorkingDir: "/repo/b" };
      const target = {
        kind: "inProject" as const,
        fallbackHost: host1,
        connectedHosts: [host2],
        displayName: "Project",
        testID: "test",
        ghostTestID: "ghost",
      };
      expect(resolveProjectCreateHost(target, "srv-2").serverId).toBe("srv-2");
      // Offline active host falls back to fallbackHost.
      expect(resolveProjectCreateHost(target, "srv-1").serverId).toBe("srv-1");
      expect(resolveProjectCreateHost(target, null).serverId).toBe("srv-1");

      const noProjectTarget = {
        kind: "noProject" as const,
        fallbackServerId: "srv-1",
        connectedCapableServerIds: ["srv-1", "srv-2"],
        testID: "test-no-project",
      };
      expect(resolveNoProjectCreateServerId(noProjectTarget, "srv-2")).toBe("srv-2");
      expect(resolveNoProjectCreateServerId(noProjectTarget, "srv-offline")).toBe("srv-1");
      expect(resolveNoProjectCreateServerId(noProjectTarget, null)).toBe("srv-1");
    });
  });

  describe("structural sharing", () => {
    it("reuses the entire projection on an in-place single-row diffStat/title update", () => {
      const a = makeWorkspace("a", "done", [], "p1", { projectName: "P1" });
      const b = makeWorkspace("b", "done", [], "p2", { projectName: "P2" });
      const p1 = makeProject([a.placement], "p1", { projectName: "P1" });
      const p2 = makeProject([b.placement], "p2", { projectName: "P2" });
      const initialInput = baseInput({
        projects: [p1, p2],
        pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
        workspaceEntriesByKey: new Map([
          [a.entry.workspaceKey, a.entry],
          [b.entry.workspaceKey, b.entry],
        ]),
        projectNamesByViewKey: new Map([
          ["p1", "P1"],
          ["p2", "P2"],
        ]),
      });

      const first = buildSidebarProjection(initialInput);
      const updatedB = { ...b.entry, name: "renamed-b", diffStat: { additions: 10, deletions: 2 } };
      const second = buildSidebarProjection(
        {
          ...initialInput,
          workspaceEntriesByKey: new Map([
            [a.entry.workspaceKey, a.entry],
            [updatedB.workspaceKey, updatedB],
          ]),
        },
        first,
      );

      // Because live entry fields do not live in SidebarRowPlacement, the entire structural
      // projection keeps its exact reference identity.
      expect(second).toBe(first);
      expect(second.sections).toBe(first.sections);
      expect(second.shortcuts).toBe(first.shortcuts);
    });

    it("moves a row between sections cleanly when its status bucket changes in status mode", () => {
      const a = makeWorkspace("a", "done", [], "p1", { projectName: "P1" });
      const b = makeWorkspace("b", "done", [], "p2", { projectName: "P2" });
      const initialInput = baseInput({
        groupMode: "status",
        projects: [
          makeProject([a.placement], "p1", { projectName: "P1" }),
          makeProject([b.placement], "p2", { projectName: "P2" }),
        ],
        pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
        workspaceEntriesByKey: new Map([
          [a.entry.workspaceKey, a.entry],
          [b.entry.workspaceKey, b.entry],
        ]),
      });

      const first = buildSidebarProjection(initialInput);
      expect(sectionRowIds(findSection(first.sections, "status:done"))).toEqual(["a", "b"]);
      expect(findSection(first.sections, "status:running")).toBeUndefined();

      const second = buildSidebarProjection(
        {
          ...initialInput,
          workspaceEntriesByKey: new Map([
            [a.entry.workspaceKey, a.entry],
            [b.entry.workspaceKey, { ...b.entry, statusBucket: "running" }],
          ]),
        },
        first,
      );

      expect(second).not.toBe(first);
      expect(sectionRowIds(findSection(second.sections, "status:running"))).toEqual(["b"]);
      expect(sectionRowIds(findSection(second.sections, "status:done"))).toEqual(["a"]);
    });
  });

  describe("ungrouped sort modes", () => {
    function ungroupedInput(workspaceSort: SidebarSort): ProjectionInput {
      const pinned = makeWorkspace("pinned", "running");
      const old = makeWorkspace("old", "done", [], "project", {
        name: "alpha",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        statusEnteredAt: new Date("2026-03-02T00:00:00Z"),
      });
      const recent = makeWorkspace("recent", "done", [], "project", {
        name: "zulu",
        createdAt: new Date("2026-02-01T00:00:00Z"),
        statusEnteredAt: new Date("2026-03-01T00:00:00Z"),
      });
      return baseInput({
        groupMode: "none",
        workspaceSort,
        projects: [makeProject([pinned.placement, old.placement, recent.placement])],
        pinnedKeys: {
          pinnedWorkspaceKeys: [pinned.placement.workspaceKey],
          pinnedAtByKey: { [pinned.placement.workspaceKey]: "2026-07-12T12:00:00.000Z" },
        },
        workspaceEntriesByKey: new Map([
          [pinned.entry.workspaceKey, pinned.entry],
          [old.entry.workspaceKey, old.entry],
          [recent.entry.workspaceKey, recent.entry],
        ]),
      });
    }

    it("supports created, statusChange, unsupported manual -> created, and name fallback when sort times unsupported", () => {
      const created = buildSidebarProjection(ungroupedInput("created"));
      expect(sectionRowIds(findSection(created.sections, "flat:all"))).toEqual(["recent", "old"]);

      const byStatusChange = buildSidebarProjection(ungroupedInput("statusChange"));
      expect(sectionRowIds(findSection(byStatusChange.sections, "flat:all"))).toEqual([
        "old",
        "recent",
      ]);

      const manualFallback = buildSidebarProjection(ungroupedInput("manual"));
      expect(sectionRowIds(findSection(manualFallback.sections, "flat:all"))).toEqual([
        "recent",
        "old",
      ]);

      const unsupportedTimes = buildSidebarProjection({
        ...ungroupedInput("created"),
        workspaceSortSupported: false,
      });
      expect(sectionRowIds(findSection(unsupportedTimes.sections, "flat:all"))).toEqual([
        "old",
        "recent",
      ]);
    });

    it("sorts status mode buckets in Needs input -> Failed -> Ready to review -> Working -> Waiting -> Done order", () => {
      const wDone = makeWorkspace("done", "done");
      const wWaiting = makeWorkspace("waiting", "waiting");
      const wRunning = makeWorkspace("running", "running");
      const wAttention = makeWorkspace("attention", "attention");
      const wFailed = makeWorkspace("failed", "failed");
      const wNeedsInput = makeWorkspace("needs", "needs_input");
      const all = [wDone, wWaiting, wRunning, wAttention, wFailed, wNeedsInput];

      const { placements, entries } = makeWorkspaceCollection(all);

      const projection = buildSidebarProjection(
        baseInput({
          groupMode: "status",
          projects: [makeProject(placements)],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: entries,
        }),
      );
      const statusSections = childSectionsOf(
        findSection(projection.sections, "section:workspaces"),
      );
      expect(sectionKeys(statusSections)).toEqual([
        "status:needs_input",
        "status:failed",
        "status:attention",
        "status:running",
        "status:waiting",
        "status:done",
      ]);
      expect(PINNED_EXPAND_KEY).toBe("pinned");
      expect(NO_PROJECT_GROUP_KEY).toBe("no-project");
    });

    it("reuses projection and section references when freshly constructed inputs are value-identical", () => {
      const buildFreshInput = (): ProjectionInput => {
        const first = makeWorkspace("first", "running", [], "project");
        const badge = {
          serverId: "srv",
          label: "Srv",
          color: "blue" as const,
          icon: "laptop" as const,
          showLabel: true,
        };
        return baseInput({
          projects: [
            {
              ...makeProject([first.placement], "project"),
              hosts: [
                {
                  serverId: "srv",
                  projectId: "prj-project",
                  iconWorkingDir: "/repo/project",
                  worktreeSupport: "supported",
                },
              ],
            },
          ],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: new Map([[first.entry.workspaceKey, first.entry]]),
          badges: new Map([["srv", badge]]),
          icons: new Map([["project", "data:image/png;base64,AAAA"]]),
        });
      };

      const firstProjection = buildSidebarProjection(buildFreshInput());
      const secondProjection = buildSidebarProjection(buildFreshInput(), firstProjection);

      expect(secondProjection).toBe(firstProjection);
      expect(secondProjection.sections).toBe(firstProjection.sections);
    });
  });
});

describe("Activity", () => {
  function activityInput(overrides: Partial<ProjectionInput> = {}) {
    const ready = makeWorkspace("ready", "attention");
    const archiving = makeWorkspace("archiving", "running");
    const done = makeWorkspace("done", "done");
    const base = baseInput();
    const entries = new Map(base.workspaceEntriesByKey);
    entries.set(ready.entry.workspaceKey, ready.entry);
    entries.set(archiving.entry.workspaceKey, {
      ...archiving.entry,
      archivingAt: "2026-12-20T00:00:00.000Z",
    });
    entries.set(done.entry.workspaceKey, done.entry);
    return baseInput({
      projects: [makeProject([...base.projects[0]!.workspaces, ready.placement, done.placement])],
      workspaceEntriesByKey: entries,
      showActivity: true,
      ...overrides,
    });
  }

  it("is off by default and outside Project grouping", () => {
    expect(buildSidebarProjection(baseInput()).activity).toBeNull();
    expect(buildSidebarProjection(activityInput({ groupMode: "status" })).activity).toBeNull();
    expect(buildSidebarProjection(activityInput({ groupMode: "none" })).activity).toBeNull();
  });

  it("groups non-done workspaces, pinned ones included, by status and leaves archiving rows out", () => {
    const { activity } = buildSidebarProjection(activityInput());
    expect(activity?.header).toMatchObject({
      title: "Activity",
      fold: { kind: "group", key: ACTIVITY_GROUP_KEY },
    });
    const groups = childSectionsOf(activity!);
    expect(groups.map((group) => group.key)).toEqual([
      "activity:needs_input",
      "activity:attention",
      "activity:running",
    ]);
    expect(groups.map((group) => group.header?.fold)).toEqual([
      { kind: "group", key: "activity:needs_input" },
      { kind: "group", key: "activity:attention" },
      { kind: "group", key: "activity:running" },
    ]);
    expect(groups.flatMap((group) => sectionRowIds(group))).toEqual([
      "unpinned",
      "ready",
      "pinned",
    ]);
  });

  it("takes no keyboard shortcut and no place in the visible-row order", () => {
    const without = buildSidebarProjection(activityInput({ showActivity: false }));
    const withActivity = buildSidebarProjection(activityInput());
    expect(withActivity.shortcuts).toEqual(without.shortcuts);
    expect(collectVisibleKeys(withActivity.sections, null)).toEqual(
      collectVisibleKeys(without.sections, null),
    );
  });

  it("folds to the active workspace and disappears when nothing is active", () => {
    const folded = buildSidebarProjection(
      activityInput({ collapsedWorkspaceGroupKeys: new Set([ACTIVITY_GROUP_KEY]) }),
    ).activity!;
    expect(folded.body).toEqual([]);
    expect(folded.rows?.kind).toBe("collapsed");
    const idle = makeWorkspace("idle", "done");
    expect(
      buildSidebarProjection(
        baseInput({
          showActivity: true,
          projects: [makeProject([idle.placement])],
          pinnedKeys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
          workspaceEntriesByKey: new Map([[idle.entry.workspaceKey, idle.entry]]),
        }),
      ).activity,
    ).toBeNull();
  });

  it("keeps the section when an unrelated input changes", () => {
    const input = activityInput();
    const first = buildSidebarProjection(input);
    const second = buildSidebarProjection({ ...input, hasActiveFilter: false }, first);
    expect(second.activity).toBe(first.activity);
  });
});
