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

  it("breaks activity ties deterministically by projectName, hostLabel, serverId, and projectId for limit=3 and limit=20", () => {
    const hosts: RecentProjectHostSummary[] = [
      { serverId: "srv-b", label: "Shared" },
      { serverId: "srv-a", label: "Shared" },
      { serverId: "srv-c", label: "alpha-host" },
    ];

    const projects: WorkspaceStructureProject[] = [];
    const workspaces: RecentProjectWorkspaceRecord[] = [];

    for (let i = 0; i < 30; i += 1) {
      const serverId = hosts[i % hosts.length]!.serverId;
      const projectId = `proj-${String(30 - i).padStart(2, "0")}`;
      // Group into shared project names and identical activity timestamps to exercise all tie-breakers.
      const projectName = i % 3 === 0 ? "SameName" : `Project-${i % 7}`;
      projects.push(
        makeProject({
          viewKey: `vk-${i}`,
          projectName,
          hosts: [{ serverId, projectId, iconWorkingDir: `/repo/${i}` }],
        }),
      );
      workspaces.push({
        serverId,
        workspaceId: i % 5 === 0 ? "   " : `ws-${i}`,
        projectId,
        // All non-whitespace workspaces share one of two timestamps; whitespace-id ones must be ignored even with empty MRU.
        activityAtMs: i < 15 ? 5000 : 1000,
      });
    }

    const top3NoMru = selectRecentProjectCombos({
      mru: [],
      projects,
      workspaces,
      hosts,
      supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
      limit: 3,
    });
    const top20NoMru = selectRecentProjectCombos({
      mru: [],
      projects,
      workspaces,
      hosts,
      supportsWorkspaceMultiplicityByServerId: NO_MULTIPLICITY,
      limit: 20,
    });

    expect(top3NoMru).toHaveLength(3);
    expect(top20NoMru).toHaveLength(20);
    // Whitespace-id workspaces (i % 5 === 0) must not get activityAtMs = 5000, so proj-30 (i=0) cannot beat active 5000 entries in top 3.
    expect(top3NoMru.some((c) => c.projectId === "proj-30")).toBe(false);
    // With limit=3 and ties at 5000, "Project-0" (i=14 on alpha-host, i=7 on Shared) and "Project-1" (i=8 on alpha-host) win.
    expect(
      top3NoMru.map((c) => `${c.projectName}@${c.hostLabel}:${c.serverId}:${c.projectId}`),
    ).toEqual([
      "Project-0@alpha-host:srv-c:proj-16",
      "Project-0@Shared:srv-a:proj-23",
      "Project-1@alpha-host:srv-c:proj-22",
    ]);
  });

  it("matches baseline identically across randomized datasets, limits (3, 20, 32, 33, 45), MRU, and ties", () => {
    const textCollator = new Intl.Collator();
    const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    const compareBaseline = (
      left: { projectName: string; hostLabel: string; serverId: string; projectId: string },
      right: { projectName: string; hostLabel: string; serverId: string; projectId: string },
    ): number =>
      nameCollator.compare(left.projectName, right.projectName) ||
      nameCollator.compare(left.hostLabel, right.hostLabel) ||
      textCollator.compare(left.serverId, right.serverId) ||
      textCollator.compare(left.projectId, right.projectId);

    function baselineCollectEligible(input: {
      projects: readonly WorkspaceStructureProject[];
      hosts: readonly RecentProjectHostSummary[];
      supportsWorkspaceMultiplicityByServerId: ReadonlyMap<string, boolean>;
    }) {
      const hostLabels = new Map(
        input.hosts.map((h) => [h.serverId, h.label.trim() || h.serverId]),
      );
      const eligible = new Map<string, ReturnType<typeof selectRecentProjectCombos>[number]>();
      for (const project of input.projects) {
        for (const host of project.hosts) {
          const hostLabel = hostLabels.get(host.serverId);
          const sourceDirectory = host.iconWorkingDir.trim();
          if (!hostLabel || !sourceDirectory) continue;
          const allowAll =
            input.supportsWorkspaceMultiplicityByServerId.get(host.serverId) === true;
          if (!allowAll && host.worktreeSupport === "unsupported") continue;
          const pKey = `${host.serverId}\u0000${host.projectId}`;
          if (eligible.has(pKey)) continue;
          eligible.set(pKey, {
            key: `${host.serverId}:${host.projectId}`,
            serverId: host.serverId,
            hostLabel,
            projectId: host.projectId,
            projectViewKey: project.viewKey,
            projectName: project.projectName,
            sourceDirectory,
            customIconRevision: host.customIconRevision,
            iconRevision: host.iconRevision,
          });
        }
      }
      return eligible;
    }

    function baselineIndexWorkspaces(workspaces: readonly RecentProjectWorkspaceRecord[]) {
      const wsByKey = new Map<string, RecentProjectWorkspaceRecord>();
      const latestActivity = new Map<string, number>();
      for (const ws of workspaces) {
        const trimmed = ws.workspaceId.trim();
        if (!trimmed) continue;
        wsByKey.set(`${ws.serverId}\u0000${trimmed}`, ws);
        if (ws.background || ws.archivingAt) continue;
        const pKey = `${ws.serverId}\u0000${ws.projectId}`;
        if (ws.activityAtMs > (latestActivity.get(pKey) ?? -1)) {
          latestActivity.set(pKey, ws.activityAtMs);
        }
      }
      return { wsByKey, latestActivity };
    }

    function baselineSelect(input: {
      mru: readonly ActiveWorkspaceSelection[];
      projects: readonly WorkspaceStructureProject[];
      workspaces: readonly RecentProjectWorkspaceRecord[];
      hosts: readonly RecentProjectHostSummary[];
      supportsWorkspaceMultiplicityByServerId: ReadonlyMap<string, boolean>;
      limit?: number;
    }) {
      const limit = Math.max(0, input.limit ?? 3);
      if (limit === 0) return [];
      const eligible = baselineCollectEligible(input);
      if (eligible.size === 0) return [];

      const { wsByKey, latestActivity } = baselineIndexWorkspaces(input.workspaces);
      const selected: Array<ReturnType<typeof selectRecentProjectCombos>[number]> = [];
      const selectedKeys = new Set<string>();
      for (const visit of input.mru) {
        if (selected.length >= limit) break;
        const ws = wsByKey.get(`${visit.serverId}\u0000${visit.workspaceId.trim()}`);
        if (!ws) continue;
        const pKey = `${visit.serverId}\u0000${ws.projectId}`;
        if (selectedKeys.has(pKey)) continue;
        const combo = eligible.get(pKey);
        if (!combo) continue;
        selectedKeys.add(pKey);
        selected.push(combo);
      }

      if (selected.length < limit) {
        const remaining = [];
        for (const [pKey, combo] of eligible) {
          if (selectedKeys.has(pKey)) continue;
          remaining.push({ combo, activityAtMs: latestActivity.get(pKey) ?? -1 });
        }
        remaining.sort(
          (a, b) => b.activityAtMs - a.activityAtMs || compareBaseline(a.combo, b.combo),
        );
        for (const item of remaining) {
          if (selected.length >= limit) break;
          selected.push(item.combo);
        }
      }
      return selected.sort(compareBaseline);
    }

    let state = 0x12345678;
    const rand = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const hosts: RecentProjectHostSummary[] = [
      { serverId: "srv-1", label: "alpha" },
      { serverId: "srv-2", label: "Beta" },
      { serverId: "srv-3", label: "alpha" },
      { serverId: "srv-4", label: "   " },
    ];
    const mult = new Map<string, boolean>([
      ["srv-1", true],
      ["srv-2", false],
      ["srv-3", true],
    ]);

    const limits = [0, 1, 3, 20, 32, 33, 45, 200];
    for (let trial = 0; trial < 12; trial += 1) {
      const placementCount = 80;
      const projects: WorkspaceStructureProject[] = [];
      const placements: Array<{ serverId: string; projectId: string }> = [];
      for (let i = 0; i < placementCount; i += 1) {
        const serverId = hosts[Math.floor(rand() * hosts.length)]!.serverId;
        const projectId = `p-${i}`;
        placements.push({ serverId, projectId });
        projects.push(
          makeProject({
            viewKey: `vk-${i}`,
            projectName: ["alpha", "Alpha", "beta", "repo-2", "repo-10"][Math.floor(rand() * 5)]!,
            hosts: [
              {
                serverId,
                projectId,
                iconWorkingDir: rand() < 0.05 ? "  " : `/dir/${i}`,
                worktreeSupport: rand() < 0.2 ? "unsupported" : "supported",
              },
            ],
          }),
        );
      }

      const tieHeavy = trial % 2 === 0;
      const workspaces: RecentProjectWorkspaceRecord[] = [];
      for (let w = 0; w < 140; w += 1) {
        const pl = placements[Math.floor(rand() * placements.length)]!;
        workspaces.push({
          serverId: pl.serverId,
          workspaceId: rand() < 0.08 ? "  " : `ws-${w}`,
          projectId: pl.projectId,
          activityAtMs: tieHeavy ? Math.floor(rand() * 4) * 100 : Math.floor(rand() * 100_000),
          background: rand() < 0.15,
          archivingAt: rand() < 0.1 ? "2026-12-01T00:00:00Z" : null,
        });
      }

      const withMru = trial % 3 !== 0;
      const mru: ActiveWorkspaceSelection[] = [];
      if (withMru) {
        const mruLen = Math.floor(rand() * 15) + 1;
        for (let m = 0; m < mruLen; m += 1) {
          const ws = workspaces[Math.floor(rand() * workspaces.length)]!;
          mru.push({ serverId: ws.serverId, workspaceId: ` ${ws.workspaceId} ` });
        }
      }

      for (const limit of limits) {
        const input = {
          mru,
          projects,
          workspaces,
          hosts,
          supportsWorkspaceMultiplicityByServerId: mult,
          limit,
        };
        expect(selectRecentProjectCombos(input)).toEqual(baselineSelect(input));
      }
    }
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
