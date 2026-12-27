import { describe, expect, it } from "vitest";
import { shouldShowSidebarHostLabels } from "@/hooks/sidebar-workspaces-view-model";
import type { WorkspaceStructureProject } from "@/projects/workspace-structure";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { hitTestFloatingPill, resolveFloatingPillPlacement } from "./floating-pill-geometry";
import {
  createRecentProjectWorkspacesSelector,
  selectRecentProjectCombos,
  type RecentProjectHostSummary,
  type RecentProjectWorkspaceRecord,
} from "./recent-project-combos";

function makeProject(input: {
  viewKey: string;
  projectName: string;
  hosts: Array<{
    serverId: string;
    projectId: string;
    iconWorkingDir: string;
    worktreeSupport?: "supported" | "unsupported" | "unknown";
  }>;
}): WorkspaceStructureProject {
  return {
    viewKey: input.viewKey,
    projectKey: null,
    projectName: input.projectName,
    projectKind: "git",
    iconWorkingDir: input.hosts[0]?.iconWorkingDir ?? "/repo",
    hosts: input.hosts.map((host) => ({
      serverId: host.serverId,
      projectId: host.projectId,
      iconWorkingDir: host.iconWorkingDir,
      worktreeSupport: host.worktreeSupport ?? "supported",
    })),
    workspaceKeys: [],
  };
}

const HOSTS: RecentProjectHostSummary[] = [
  { serverId: "srv-mac", label: "mac" },
  { serverId: "srv-dev", label: "dev" },
  { serverId: "srv-build", label: "build" },
];

const NO_MULTIPLICITY = new Map<string, boolean>();

describe("selectRecentProjectCombos", () => {
  it("picks top 3 distinct (serverId, projectId) pairs from MRU and sorts them alphabetically", () => {
    const projects: WorkspaceStructureProject[] = [
      makeProject({
        viewKey: "vk-paseo",
        projectName: "paseo",
        hosts: [
          { serverId: "srv-dev", projectId: "p-paseo-dev", iconWorkingDir: "/dev/paseo" },
          { serverId: "srv-mac", projectId: "p-paseo-mac", iconWorkingDir: "/mac/paseo" },
        ],
      }),
      makeProject({
        viewKey: "vk-leads",
        projectName: "leads",
        hosts: [{ serverId: "srv-mac", projectId: "p-leads-mac", iconWorkingDir: "/mac/leads" }],
      }),
      makeProject({
        viewKey: "vk-plugins",
        projectName: "plugins",
        hosts: [
          { serverId: "srv-build", projectId: "p-plugins-build", iconWorkingDir: "/build/plugins" },
        ],
      }),
    ];

    const workspaces: RecentProjectWorkspaceRecord[] = [
      { serverId: "srv-dev", workspaceId: "ws-1", projectId: "p-paseo-dev", activityAtMs: 400 },
      { serverId: "srv-dev", workspaceId: "ws-2", projectId: "p-paseo-dev", activityAtMs: 350 },
      { serverId: "srv-mac", workspaceId: "ws-3", projectId: "p-leads-mac", activityAtMs: 300 },
      { serverId: "srv-mac", workspaceId: "ws-4", projectId: "p-paseo-mac", activityAtMs: 200 },
      {
        serverId: "srv-build",
        workspaceId: "ws-5",
        projectId: "p-plugins-build",
        activityAtMs: 100,
      },
    ];

    const mru: ActiveWorkspaceSelection[] = [
      { serverId: "srv-dev", workspaceId: "ws-1" },
      // Duplicate (srv-dev, p-paseo-dev) via another workspace should be deduped.
      { serverId: "srv-dev", workspaceId: "ws-2" },
      { serverId: "srv-mac", workspaceId: "ws-3" },
      { serverId: "srv-mac", workspaceId: "ws-4" },
      // 4th distinct combo should be excluded by the 3-item cap.
      { serverId: "srv-build", workspaceId: "ws-5" },
    ];

    const result = selectRecentProjectCombos({
      mru,
      projects,
      workspaces,
      hosts: HOSTS,
      supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
    });

    // Alphabetical by projectName, then tie-broken by hostLabel ("dev" < "mac").
    expect(result.map((c) => `${c.projectName}@${c.hostLabel}`)).toEqual([
      "leads@mac",
      "paseo@dev",
      "paseo@mac",
    ]);
    expect(result[1]?.sourceDirectory).toBe("/dev/paseo");
    expect(result[1]?.projectId).toBe("p-paseo-dev");
    expect(result[2]?.sourceDirectory).toBe("/mac/paseo");
    expect(result[2]?.projectId).toBe("p-paseo-mac");
  });

  it("sorts case-insensitively and tie-breaks by host label", () => {
    const projects: WorkspaceStructureProject[] = [
      makeProject({
        viewKey: "vk-zeta",
        projectName: "Zeta",
        hosts: [{ serverId: "srv-mac", projectId: "p-zeta", iconWorkingDir: "/zeta" }],
      }),
      makeProject({
        viewKey: "vk-alpha",
        projectName: "alpha",
        hosts: [
          { serverId: "srv-mac", projectId: "p-a-mac", iconWorkingDir: "/mac/a" },
          { serverId: "srv-dev", projectId: "p-a-dev", iconWorkingDir: "/dev/a" },
        ],
      }),
    ];

    const result = selectRecentProjectCombos({
      mru: [],
      projects,
      workspaces: [],
      hosts: HOSTS,
      supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
    });

    expect(result.map((c) => `${c.projectName}@${c.hostLabel}`)).toEqual([
      "alpha@dev",
      "alpha@mac",
      "Zeta@mac",
    ]);
  });

  it("fills remaining slots from available projects ordered by most recent non-background workspace activity", () => {
    const projects: WorkspaceStructureProject[] = [
      makeProject({
        viewKey: "vk-old",
        projectName: "aaa-old",
        hosts: [{ serverId: "srv-mac", projectId: "p-old", iconWorkingDir: "/old" }],
      }),
      makeProject({
        viewKey: "vk-mru",
        projectName: "mmm-mru",
        hosts: [{ serverId: "srv-mac", projectId: "p-mru", iconWorkingDir: "/mru" }],
      }),
      makeProject({
        viewKey: "vk-recent-1",
        projectName: "zzz-recent-1",
        hosts: [{ serverId: "srv-dev", projectId: "p-r1", iconWorkingDir: "/r1" }],
      }),
      makeProject({
        viewKey: "vk-recent-2",
        projectName: "bbb-recent-2",
        hosts: [{ serverId: "srv-dev", projectId: "p-r2", iconWorkingDir: "/r2" }],
      }),
    ];

    const workspaces: RecentProjectWorkspaceRecord[] = [
      { serverId: "srv-mac", workspaceId: "ws-mru", projectId: "p-mru", activityAtMs: 10 },
      { serverId: "srv-dev", workspaceId: "ws-r1", projectId: "p-r1", activityAtMs: 900 },
      { serverId: "srv-dev", workspaceId: "ws-r2", projectId: "p-r2", activityAtMs: 500 },
      // Background workspace with newer timestamp must not bump p-old ahead of active ones.
      {
        serverId: "srv-mac",
        workspaceId: "ws-old-bg",
        projectId: "p-old",
        activityAtMs: 9999,
        background: true,
      },
      { serverId: "srv-mac", workspaceId: "ws-old", projectId: "p-old", activityAtMs: 50 },
    ];

    const result = selectRecentProjectCombos({
      mru: [{ serverId: "srv-mac", workspaceId: "ws-mru" }],
      projects,
      workspaces,
      hosts: HOSTS,
      supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
    });

    // Selected set: p-mru (from MRU) + p-r1 (900) + p-r2 (500); then sorted alphabetically.
    expect(result.map((c) => c.projectId)).toEqual(["p-r2", "p-mru", "p-r1"]);
  });

  it("returns only real combos when fewer than 3 exist, or empty when none are eligible", () => {
    const projects: WorkspaceStructureProject[] = [
      makeProject({
        viewKey: "vk-one",
        projectName: "solo",
        hosts: [{ serverId: "srv-mac", projectId: "p-solo", iconWorkingDir: "/solo" }],
      }),
    ];

    expect(
      selectRecentProjectCombos({
        mru: [],
        projects,
        workspaces: [],
        hosts: HOSTS,
        supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
      }),
    ).toHaveLength(1);

    expect(
      selectRecentProjectCombos({
        mru: [{ serverId: "srv-mac", workspaceId: "missing" }],
        projects: [],
        workspaces: [],
        hosts: HOSTS,
        supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
      }),
    ).toEqual([]);
  });

  it("respects workspace multiplicity and worktree support eligibility", () => {
    const projects: WorkspaceStructureProject[] = [
      makeProject({
        viewKey: "vk-plain-no-mult",
        projectName: "plain-dir",
        hosts: [
          {
            serverId: "srv-mac",
            projectId: "p-plain-mac",
            iconWorkingDir: "/mac/plain",
            worktreeSupport: "unsupported",
          },
          {
            serverId: "srv-dev",
            projectId: "p-plain-dev",
            iconWorkingDir: "/dev/plain",
            worktreeSupport: "unsupported",
          },
        ],
      }),
      makeProject({
        viewKey: "vk-git",
        projectName: "git-repo",
        hosts: [
          {
            serverId: "srv-mac",
            projectId: "p-git-mac",
            iconWorkingDir: "/mac/git",
            worktreeSupport: "supported",
          },
        ],
      }),
    ];

    const result = selectRecentProjectCombos({
      mru: [],
      projects,
      workspaces: [],
      hosts: HOSTS,
      // srv-dev supports multiplicity, srv-mac does not.
      supportsWorkspaceMultiplicityByServerId: new Map([
        ["srv-dev", true],
        ["srv-mac", false],
      ]),
    });

    expect(result.map((c) => `${c.projectName}@${c.hostLabel}`)).toEqual([
      "git-repo@mac",
      "plain-dir@dev",
    ]);
  });

  it("skips MRU entries whose workspace or host is no longer resolvable", () => {
    const projects: WorkspaceStructureProject[] = [
      makeProject({
        viewKey: "vk-live",
        projectName: "live",
        hosts: [{ serverId: "srv-mac", projectId: "p-live", iconWorkingDir: "/live" }],
      }),
      makeProject({
        viewKey: "vk-removed-host",
        projectName: "removed-host",
        hosts: [{ serverId: "srv-gone", projectId: "p-gone", iconWorkingDir: "/gone" }],
      }),
    ];

    const result = selectRecentProjectCombos({
      mru: [
        { serverId: "srv-gone", workspaceId: "ws-gone" },
        { serverId: "srv-mac", workspaceId: "ws-deleted" },
      ],
      projects,
      workspaces: [
        { serverId: "srv-gone", workspaceId: "ws-gone", projectId: "p-gone", activityAtMs: 500 },
      ],
      hosts: HOSTS,
      supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
    });

    expect(result.map((c) => c.projectId)).toEqual(["p-live"]);
  });
});

describe("host badge visibility via shouldShowSidebarHostLabels", () => {
  it("shows host badges when all 3 selected combos share one host in a multi-host workspace structure", () => {
    const projects: WorkspaceStructureProject[] = [
      makeProject({
        viewKey: "vk-game",
        projectName: "game",
        hosts: [{ serverId: "srv-dev", projectId: "p-game", iconWorkingDir: "/dev/game" }],
      }),
      makeProject({
        viewKey: "vk-leads",
        projectName: "leads",
        hosts: [{ serverId: "srv-dev", projectId: "p-leads", iconWorkingDir: "/dev/leads" }],
      }),
      makeProject({
        viewKey: "vk-paseo",
        projectName: "paseo",
        hosts: [
          { serverId: "srv-dev", projectId: "p-paseo-dev", iconWorkingDir: "/dev/paseo" },
          { serverId: "srv-mac", projectId: "p-paseo-mac", iconWorkingDir: "/mac/paseo" },
        ],
      }),
    ];

    const workspaces: RecentProjectWorkspaceRecord[] = [
      { serverId: "srv-dev", workspaceId: "ws-game", projectId: "p-game", activityAtMs: 300 },
      { serverId: "srv-dev", workspaceId: "ws-leads", projectId: "p-leads", activityAtMs: 200 },
      { serverId: "srv-dev", workspaceId: "ws-paseo", projectId: "p-paseo-dev", activityAtMs: 100 },
    ];

    const combos = selectRecentProjectCombos({
      mru: [
        { serverId: "srv-dev", workspaceId: "ws-game" },
        { serverId: "srv-dev", workspaceId: "ws-leads" },
        { serverId: "srv-dev", workspaceId: "ws-paseo" },
      ],
      projects,
      workspaces,
      hosts: HOSTS,
      supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
    });

    // All 3 selected pills live on srv-dev, yet the sidebar spans srv-dev + srv-mac.
    expect(combos.map((c) => `${c.projectName}@${c.hostLabel}`)).toEqual([
      "game@dev",
      "leads@dev",
      "paseo@dev",
    ]);
    expect(shouldShowSidebarHostLabels({ projects, unownedWorkspaces: [] })).toBe(true);
  });

  it("omits host badges when all projects live on a single host", () => {
    const singleHostProjects: WorkspaceStructureProject[] = [
      makeProject({
        viewKey: "vk-game",
        projectName: "game",
        hosts: [{ serverId: "srv-dev", projectId: "p-game", iconWorkingDir: "/dev/game" }],
      }),
      makeProject({
        viewKey: "vk-leads",
        projectName: "leads",
        hosts: [{ serverId: "srv-dev", projectId: "p-leads", iconWorkingDir: "/dev/leads" }],
      }),
      makeProject({
        viewKey: "vk-paseo",
        projectName: "paseo",
        hosts: [{ serverId: "srv-dev", projectId: "p-paseo", iconWorkingDir: "/dev/paseo" }],
      }),
    ];

    expect(shouldShowSidebarHostLabels({ projects: [], unownedWorkspaces: [] })).toBe(false);
    expect(
      shouldShowSidebarHostLabels({ projects: singleHostProjects, unownedWorkspaces: [] }),
    ).toBe(false);
  });
});

describe("hitTestFloatingPill", () => {
  const maxPillWidth = 358; // 390 - 2 * 16

  it("cancels over +, in the 12pt gap below bottom pill, above top overshoot, and outside corridor", () => {
    // Over +
    expect(hitTestFloatingPill({ x: 24, y: 24, pillCount: 3, maxPillWidth })).toBe(-1);
    // Inside 12pt gap below bottom pill
    expect(hitTestFloatingPill({ x: 24, y: -11, pillCount: 3, maxPillWidth })).toBe(-1);
    // Past top overshoot (top pill top = -(12 + 2*60 + 48) = -180; -180 - 24 = -204)
    expect(hitTestFloatingPill({ x: 24, y: -205, pillCount: 3, maxPillWidth })).toBe(-1);
    // Outside horizontal corridor
    expect(hitTestFloatingPill({ x: 80, y: -36, pillCount: 3, maxPillWidth })).toBe(-1);
    expect(hitTestFloatingPill({ x: -350, y: -36, pillCount: 3, maxPillWidth })).toBe(-1);
    // Zero pills
    expect(hitTestFloatingPill({ x: 24, y: -36, pillCount: 0, maxPillWidth })).toBe(-1);
  });

  it("tracks the trailing edge of the labeled iOS launcher", () => {
    const input = { y: -36, pillCount: 3, maxPillWidth, launcherWidth: 180 };
    expect(hitTestFloatingPill({ ...input, x: 176 })).toBe(2);
    expect(hitTestFloatingPill({ ...input, x: 197 })).toBe(-1);
    expect(hitTestFloatingPill({ ...input, x: -195 })).toBe(-1);
  });

  it("maps vertical scrub positions continuously across 3 pills with no gap dead zones", () => {
    // Bottom pill (index 2): bottom=-12, center=-36, top=-60, gap midpoint=-66
    expect(hitTestFloatingPill({ x: 24, y: -12, pillCount: 3, maxPillWidth })).toBe(2);
    expect(hitTestFloatingPill({ x: 24, y: -36, pillCount: 3, maxPillWidth })).toBe(2);
    expect(hitTestFloatingPill({ x: 24, y: -65, pillCount: 3, maxPillWidth })).toBe(2);
    // Middle pill (index 1): gap midpoint=-66, center=-96, top=-120, next midpoint=-126
    expect(hitTestFloatingPill({ x: 24, y: -66, pillCount: 3, maxPillWidth })).toBe(1);
    expect(hitTestFloatingPill({ x: 24, y: -96, pillCount: 3, maxPillWidth })).toBe(1);
    expect(hitTestFloatingPill({ x: 24, y: -125, pillCount: 3, maxPillWidth })).toBe(1);
    // Top pill (index 0): gap midpoint=-126, center=-156, top=-180, top forgiveness=-204
    expect(hitTestFloatingPill({ x: 24, y: -126, pillCount: 3, maxPillWidth })).toBe(0);
    expect(hitTestFloatingPill({ x: 24, y: -156, pillCount: 3, maxPillWidth })).toBe(0);
    expect(hitTestFloatingPill({ x: 24, y: -204, pillCount: 3, maxPillWidth })).toBe(0);
  });

  it("handles 1 and 2 pill stacks accurately", () => {
    expect(hitTestFloatingPill({ x: 24, y: -36, pillCount: 1, maxPillWidth })).toBe(0);
    expect(hitTestFloatingPill({ x: 24, y: -85, pillCount: 1, maxPillWidth })).toBe(-1);

    expect(hitTestFloatingPill({ x: 24, y: -36, pillCount: 2, maxPillWidth })).toBe(1);
    expect(hitTestFloatingPill({ x: 24, y: -96, pillCount: 2, maxPillWidth })).toBe(0);
    expect(hitTestFloatingPill({ x: 24, y: -145, pillCount: 2, maxPillWidth })).toBe(-1);
  });

  it("keeps selection active when thumb drifts left onto the pill label", () => {
    expect(hitTestFloatingPill({ x: -120, y: -96, pillCount: 3, maxPillWidth })).toBe(1);
    expect(hitTestFloatingPill({ x: -280, y: -96, pillCount: 3, maxPillWidth })).toBe(1);
  });

  it("projects scrub corridor left into contentArea from a trailing vertical bar", () => {
    // Folded portrait Duo (466x678): + at x=394..442, pills at x=16..366 (horizontalOffset=76, maxPillWidth=350)
    const input = {
      pillCount: 3,
      maxPillWidth: 350,
      direction: "left" as const,
      horizontalOffset: 76,
    };
    // Straight up along vertical bar column
    expect(hitTestFloatingPill({ ...input, x: 24, y: -36 })).toBe(2);
    // Sliding left into contentArea onto pill labels
    expect(hitTestFloatingPill({ ...input, x: -200, y: -96 })).toBe(1);
    expect(hitTestFloatingPill({ ...input, x: -380, y: -156 })).toBe(0);
    // Outside left screen edge (corridorLeft = 48 - 76 - 350 - 16 = -394) or past right bar edge (64)
    expect(hitTestFloatingPill({ ...input, x: -395, y: -96 })).toBe(-1);
    expect(hitTestFloatingPill({ ...input, x: 65, y: -36 })).toBe(-1);
    // Back over + or 12pt gap cancels
    expect(hitTestFloatingPill({ ...input, x: 24, y: 12 })).toBe(-1);
    expect(hitTestFloatingPill({ ...input, x: -100, y: -11 })).toBe(-1);
  });

  it("projects scrub corridor right into contentArea from a leading vertical bar", () => {
    // Folded landscape Duo (678x466): + at x=24..72, pills at x=100..662 (horizontalOffset=76, maxPillWidth=562)
    const input = {
      pillCount: 3,
      maxPillWidth: 562,
      direction: "right" as const,
      horizontalOffset: 76,
    };
    // Straight up along leading vertical bar column
    expect(hitTestFloatingPill({ ...input, x: 24, y: -36 })).toBe(2);
    // Sliding right into contentArea onto pill labels
    expect(hitTestFloatingPill({ ...input, x: 200, y: -96 })).toBe(1);
    expect(hitTestFloatingPill({ ...input, x: 600, y: -156 })).toBe(0);
    // Outside left bar edge (corridorLeft = -16) or past right edge (corridorRight = 76 + 562 + 16 = 654)
    expect(hitTestFloatingPill({ ...input, x: -17, y: -36 })).toBe(-1);
    expect(hitTestFloatingPill({ ...input, x: 655, y: -96 })).toBe(-1);
    // Back over + or 12pt gap cancels
    expect(hitTestFloatingPill({ ...input, x: 24, y: 12 })).toBe(-1);
    expect(hitTestFloatingPill({ ...input, x: 150, y: -11 })).toBe(-1);
  });
});

describe("resolveFloatingPillPlacement", () => {
  it("keeps regular phone placement projecting left from the bottom-right rail", () => {
    expect(
      resolveFloatingPillPlacement({
        viewportWidth: 390,
        viewportHeight: 844,
        contentArea: { x: 0, width: 390 },
        leadingWidth: 390,
        bottomSafeArea: 34,
        verticalBarDirection: null,
      }),
    ).toEqual({
      direction: "left",
      horizontalOffset: 0,
      pillStackBottom: 106,
      maxPillWidth: 358,
    });
  });

  it("places folded portrait pills inside contentArea projecting left from trailing bar", () => {
    expect(
      resolveFloatingPillPlacement({
        viewportWidth: 466,
        viewportHeight: 678,
        contentArea: { x: 0, width: 382 },
        leadingWidth: 382,
        bottomSafeArea: 26,
        verticalBarDirection: "left",
        measuredButtonRect: { x: 394, y: 596, width: 48, height: 48 },
      }),
    ).toEqual({
      direction: "left",
      horizontalOffset: 76,
      pillStackBottom: 94,
      maxPillWidth: 350,
    });
  });

  it("places folded landscape pills inside contentArea projecting right from leading bar", () => {
    expect(
      resolveFloatingPillPlacement({
        viewportWidth: 678,
        viewportHeight: 466,
        contentArea: { x: 84, width: 594 },
        leadingWidth: 594,
        bottomSafeArea: 26,
        verticalBarDirection: "right",
        measuredButtonRect: { x: 24, y: 384, width: 48, height: 48 },
      }),
    ).toEqual({
      direction: "right",
      horizontalOffset: 76,
      pillStackBottom: 94,
      maxPillWidth: 562,
    });
  });

  it("trusts the reported verticalBarDirection even when opposite content margins are wider", () => {
    expect(
      resolveFloatingPillPlacement({
        viewportWidth: 678,
        viewportHeight: 466,
        contentArea: { x: 40, width: 500 },
        leadingWidth: 500,
        bottomSafeArea: 26,
        verticalBarDirection: "right",
      }).direction,
    ).toBe("right");
  });
});

describe("createRecentProjectWorkspacesSelector", () => {
  it("leaves out workspaces that belong to no project", () => {
    const selector = createRecentProjectWorkspacesSelector(["srv-dev"]);
    const wsMap = new Map<string, WorkspaceDescriptor>([
      [
        "scratch",
        {
          id: "scratch",
          projectId: null,
          projectDisplayName: null,
          projectRootPath: null,
          workspaceDirectory: "/home/me/.paseo/workspaces/scratch",
          projectKind: null,
          workspaceKind: "directory",
          name: "scratch",
          status: "done",
          statusEnteredAt: new Date(1000),
          createdAt: new Date(1000),
          lastUserMessageAt: new Date(2000),
          archivingAt: null,
          diffStat: null,
          scripts: [],
        },
      ],
    ]);

    expect(selector({ sessions: { "srv-dev": { workspaces: wsMap } } })).toEqual([]);
  });

  it("returns the cached array reference when workspace maps have not changed", () => {
    const selector = createRecentProjectWorkspacesSelector(["srv-dev"]);
    const wsMap = new Map<string, WorkspaceDescriptor>([
      [
        "ws-1",
        {
          id: "ws-1",
          projectId: "p-1",
          projectDisplayName: "paseo",
          projectRootPath: "/dev/paseo",
          workspaceDirectory: "/dev/paseo",
          projectKind: "git",
          workspaceKind: "checkout",
          name: "ws-1",
          status: "done",
          statusEnteredAt: new Date(1000),
          createdAt: new Date(1000),
          lastUserMessageAt: new Date(2000),
          archivingAt: null,
          diffStat: null,
          scripts: [],
        },
      ],
    ]);

    const first = selector({ sessions: { "srv-dev": { workspaces: wsMap } } });
    // Unrelated session update (same workspaces Map reference) returns the exact same array.
    const second = selector({ sessions: { "srv-dev": { workspaces: wsMap } } });
    expect(second).toBe(first);
    expect(first).toEqual([
      {
        serverId: "srv-dev",
        workspaceId: "ws-1",
        projectId: "p-1",
        activityAtMs: 2000,
        background: undefined,
        archivingAt: null,
      },
    ]);

    // Replacing the workspaces Map triggers recomputation.
    const nextMap = new Map(wsMap);
    const third = selector({ sessions: { "srv-dev": { workspaces: nextMap } } });
    expect(third).not.toBe(first);
  });
});
