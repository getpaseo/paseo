import { describe, expect, it } from "vitest";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import type { WorkspaceStructureProject } from "@/projects/workspace-structure";
import { buildWorkspaceAgentActivityIndex } from "@/utils/workspace-agent-activity";
import {
  appendMissingOrderKeys,
  applyStoredOrdering,
  buildSidebarWorkspaceEntries,
  buildSidebarWorkspacePlacementModel,
  buildSidebarProjectsFromStructure,
  computeSidebarOrderUpdates,
  createSidebarWorkspacePlacementSelector,
  createSidebarWorkspaceEntry,
  deriveProjectStatusBucket,
  deriveSidebarLoadingState,
  shouldShowSidebarHostLabels,
  type ProjectStatusSession,
  type SidebarProjectEntry,
  type SidebarWorkspacePlacement,
} from "./sidebar-workspaces-view-model";

function workspaceWithForge(forge: string | undefined, prUrl: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: "ws-1",
    projectId: "proj",
    projectDisplayName: "repo",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "feature",
    title: null,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    forge,
    githubRuntime: {
      featuresEnabled: true,
      pullRequest: {
        url: prUrl,
        title: "Change",
        state: "open",
        baseRefName: "main",
        headRefName: "feature",
        isMerged: false,
      },
      error: null,
    },
  };
}

describe("createSidebarWorkspaceEntry forge threading", () => {
  it("threads a gitlab summary forge onto the prHint", () => {
    const entry = createSidebarWorkspaceEntry({
      serverId: "srv",
      workspace: workspaceWithForge("gitlab", "https://gitlab.com/group/proj/-/merge_requests/7"),
    });
    expect(entry.prHint).toMatchObject({ number: 7, forge: "gitlab" });
  });

  it("falls back to github when the summary omits forge (old daemon)", () => {
    const entry = createSidebarWorkspaceEntry({
      serverId: "srv",
      workspace: workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42"),
    });
    expect(entry.prHint).toMatchObject({ number: 42, forge: "github" });
  });
});

describe("createSidebarWorkspaceEntry workspace directory label", () => {
  it("uses the daemon-provided slug for a Paseo-owned worktree", () => {
    const descriptor = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
    descriptor.workspaceDirectory = "/worktrees/feature/packages/app";
    descriptor.worktreeSlug = "feature";

    const entry = createSidebarWorkspaceEntry({ serverId: "srv", workspace: descriptor });

    expect(entry.workspaceDirectoryLabel).toBe("feature");
  });

  it("shortens the workspace path when the daemon omits a worktree slug", () => {
    const descriptor = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
    descriptor.workspaceDirectory = "/home/alice/external/feature";

    const entry = createSidebarWorkspaceEntry({ serverId: "srv", workspace: descriptor });

    expect(entry.workspaceDirectoryLabel).toBe("~/external/feature");
  });
});

describe("createSidebarWorkspaceEntry branch resolution", () => {
  it("falls back to persisted branch on cold start when gitRuntime is absent", () => {
    const descriptor = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
    descriptor.branch = "feature/cold-start";
    descriptor.gitRuntime = undefined;

    const entry = createSidebarWorkspaceEntry({ serverId: "srv", workspace: descriptor });

    expect(entry.currentBranch).toBe("feature/cold-start");
  });

  it("prefers live gitRuntime.currentBranch over persisted branch", () => {
    const descriptor = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
    descriptor.branch = "feature/old";
    descriptor.gitRuntime = {
      currentBranch: "feature/live",
      isDirty: false,
    };

    const entry = createSidebarWorkspaceEntry({ serverId: "srv", workspace: descriptor });

    expect(entry.currentBranch).toBe("feature/live");
  });

  it("treats detached HEAD in gitRuntime as null instead of falling back to persisted branch", () => {
    const descriptor = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
    descriptor.branch = "feature/stale";
    descriptor.gitRuntime = {
      currentBranch: null,
      isDirty: false,
    };

    const entry = createSidebarWorkspaceEntry({ serverId: "srv", workspace: descriptor });

    expect(entry.currentBranch).toBeNull();
  });
});

interface OrderedItem {
  key: string;
}

function item(key: string): OrderedItem {
  return { key };
}

function project(input: {
  projectKey: string;
  projectName?: string;
  projectKind?: WorkspaceStructureProject["projectKind"];
  iconWorkingDir?: string;
  workspaceKeys: string[];
  hosts?: Array<
    Omit<WorkspaceStructureProject["hosts"][number], "projectId"> & { projectId?: string }
  >;
}): WorkspaceStructureProject {
  return {
    viewKey: input.projectKey,
    projectKey: input.projectKey,
    projectName: input.projectName ?? input.projectKey,
    projectKind: input.projectKind ?? "git",
    iconWorkingDir: input.iconWorkingDir ?? input.projectKey,
    hosts: Array.from(
      input.hosts ?? [
        {
          serverId: "srv",
          iconWorkingDir: input.iconWorkingDir ?? input.projectKey,
          worktreeSupport: "supported" as const,
        },
      ],
      (host) => Object.assign({}, host, { projectId: host.projectId ?? input.projectKey }),
    ),
    workspaceKeys: input.workspaceKeys,
  };
}

function sidebarProject(input: {
  projectKey: string;
  workspaceKeys: string[];
}): SidebarProjectEntry {
  const projects = buildSidebarProjectsFromStructure({
    projects: [project({ projectKey: input.projectKey, workspaceKeys: input.workspaceKeys })],
  });
  const result = projects[0];
  if (!result) {
    throw new Error("expected a project entry");
  }
  return result;
}

function workspace(input: {
  id: string;
  name: string;
  projectId: string;
  projectDisplayName: string;
  status?: WorkspaceDescriptor["status"];
  statusEnteredAt?: Date | null;
  waitingOn?: number;
  heartbeatCount?: number;
}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: input.projectDisplayName,
    projectRootPath: `/repo/${input.projectId}`,
    workspaceDirectory: `/repo/${input.projectId}/${input.id}`,
    projectKind: "git",
    workspaceKind: input.name === "main" ? "local_checkout" : "worktree",
    name: input.name,
    status: input.status ?? "done",
    statusEnteredAt: input.statusEnteredAt ?? null,
    ...(input.waitingOn !== undefined ? { waitingOn: input.waitingOn } : {}),
    ...(input.heartbeatCount !== undefined ? { heartbeatCount: input.heartbeatCount } : {}),
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

describe("applyStoredOrdering", () => {
  it("keeps unknown items on the baseline while applying stored order", () => {
    const result = applyStoredOrdering({
      items: [item("new"), item("a"), item("b")],
      storedOrder: ["b", "a"],
      getKey: (entry) => entry.key,
    });

    expect(result.map((entry) => entry.key)).toEqual(["new", "b", "a"]);
  });

  it("ignores stale and duplicate stored keys", () => {
    const result = applyStoredOrdering({
      items: [item("x"), item("y")],
      storedOrder: ["missing", "y", "y", "x"],
      getKey: (entry) => entry.key,
    });

    expect(result.map((entry) => entry.key)).toEqual(["y", "x"]);
  });

  it("returns baseline when there is no persisted order", () => {
    const baseline = [item("first"), item("second")];
    const result = applyStoredOrdering({
      items: baseline,
      storedOrder: [],
      getKey: (entry) => entry.key,
    });

    expect(result).toBe(baseline);
  });
});

describe("appendMissingOrderKeys", () => {
  it("appends unseen keys while preserving existing order", () => {
    const result = appendMissingOrderKeys({
      currentOrder: ["project-b", "project-a"],
      visibleKeys: ["project-a", "project-b", "project-c"],
    });

    expect(result).toEqual(["project-b", "project-a", "project-c"]);
  });

  it("returns the same array when there are no unseen keys", () => {
    const currentOrder = ["project-a", "project-b"];

    const result = appendMissingOrderKeys({
      currentOrder,
      visibleKeys: ["project-b", "project-a"],
    });

    expect(result).toBe(currentOrder);
  });
});

describe("buildSidebarProjectsFromStructure", () => {
  it("creates structural workspace rows from ordered workspace keys", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "project-1",
          projectName: "Project 1",
          iconWorkingDir: "/repo/main",
          workspaceKeys: ["ws-main"],
        }),
      ],
    });

    expect(projects).toHaveLength(1);
    expect(projects[0]?.projectName).toBe("Project 1");
    expect(projects[0]?.workspaces[0]).toMatchObject({
      workspaceKey: "srv:ws-main",
      serverId: "srv",
      workspaceId: "ws-main",
      projectRootPath: "/repo/main",
      projectKind: "git",
    });
  });

  it("preserves the structure hook project order", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({ projectKey: "project-b", workspaceKeys: ["ws-b"] }),
        project({ projectKey: "project-a", workspaceKeys: ["ws-a"] }),
      ],
    });

    expect(projects.map((entry) => entry.viewKey)).toEqual(["project-b", "project-a"]);
  });

  it("preserves the structure hook workspace order", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [project({ projectKey: "project-1", workspaceKeys: ["feature", "main"] })],
    });

    expect(projects[0]?.workspaces.map((placement) => placement.workspaceId)).toEqual([
      "feature",
      "main",
    ]);
  });

  it("resolves workspace keys by known host prefix when server ids contain colons", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "project-1",
          hosts: [
            {
              serverId: "relay:paseo-host",
              iconWorkingDir: "/repo/project-1",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["relay:paseo-host:ws-main"],
        }),
      ],
    });

    expect(projects[0]?.workspaces[0]).toMatchObject({
      workspaceKey: "relay:paseo-host:ws-main",
      serverId: "relay:paseo-host",
      workspaceId: "ws-main",
    });
  });
});

describe("shared sidebar workspace model", () => {
  it("feeds project placement and status grouping from the same cross-host workspace identities", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [
        project({
          projectKey: "getpaseo/paseo",
          projectName: "getpaseo/paseo",
          iconWorkingDir: "/repo/getpaseo/paseo",
          hosts: [
            {
              serverId: "host-a",
              iconWorkingDir: "/repo/getpaseo/paseo",
              worktreeSupport: "supported" as const,
            },
            {
              serverId: "host-b",
              iconWorkingDir: "/repo/getpaseo/paseo",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["host-a:main", "host-b:feature"],
        }),
      ],
    });
    const workspaceEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "host-a",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            [
              "main",
              workspace({
                id: "main",
                name: "main",
                projectId: "getpaseo/paseo",
                projectDisplayName: "getpaseo/paseo",
                status: "done",
              }),
            ],
          ]),
        },
        {
          serverId: "host-b",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            [
              "feature",
              workspace({
                id: "feature",
                name: "feature/status-flow",
                projectId: "getpaseo/paseo",
                projectDisplayName: "getpaseo/paseo",
                status: "running",
                statusEnteredAt: new Date("2026-06-10T00:00:00.000Z"),
              }),
            ],
          ]),
        },
      ],
    });

    expect(model.workspaces.map((entry) => entry.workspaceKey)).toEqual([
      "host-a:main",
      "host-b:feature",
    ]);
    expect(model.projects).toEqual([
      expect.objectContaining({
        viewKey: "getpaseo/paseo",
        hosts: [
          {
            serverId: "host-a",
            projectId: "getpaseo/paseo",
            iconWorkingDir: "/repo/getpaseo/paseo",
            worktreeSupport: "supported" as const,
          },
          {
            serverId: "host-b",
            projectId: "getpaseo/paseo",
            iconWorkingDir: "/repo/getpaseo/paseo",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaces: [
          expect.objectContaining({
            workspaceKey: "host-a:main",
            serverId: "host-a",
            name: "main",
          }),
          expect.objectContaining({
            workspaceKey: "host-b:feature",
            serverId: "host-b",
            name: "feature",
          }),
        ],
      }),
    ]);
    expect(
      Array.from(workspaceEntries.values()).map((entry) => [
        entry.workspaceKey,
        entry.statusBucket,
        entry.name,
      ]),
    ).toEqual([
      ["host-a:main", "done", "main"],
      ["host-b:feature", "running", "feature/status-flow"],
    ]);
    expect(model.projectNamesByViewKey).toEqual(new Map([["getpaseo/paseo", "getpaseo/paseo"]]));
  });

  it("preserves the collection when a retained sidebar reconnects to unchanged entries", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [project({ projectKey: "project", workspaceKeys: ["srv:one", "srv:two"] })],
    });
    const one = workspace({
      id: "one",
      name: "one",
      projectId: "project",
      projectDisplayName: "project",
    });
    const two = workspace({
      id: "two",
      name: "two",
      projectId: "project",
      projectDisplayName: "project",
    });
    const sessions = [
      {
        serverId: "srv",
        workspaceAgentActivity: new Map(),
        workspaces: new Map([
          ["one", one],
          ["two", two],
        ]),
      },
    ];
    const previousEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions,
    });
    expect(
      buildSidebarWorkspaceEntries({
        placements: model.workspaces,
        sessions,
        previousEntries,
      }),
    ).toBe(previousEntries);
    const reordered = buildSidebarWorkspaceEntries({
      placements: model.workspaces.toReversed(),
      sessions,
      previousEntries,
    });
    expect([...reordered.keys()]).toEqual(["srv:two", "srv:one"]);
    const removed = buildSidebarWorkspaceEntries({
      placements: model.workspaces.slice(0, 1),
      sessions,
      previousEntries,
    });
    expect([...removed.keys()]).toEqual(["srv:one"]);
  });

  it("preserves unchanged row identities when another workspace updates", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [project({ projectKey: "project", workspaceKeys: ["srv:one", "srv:two"] })],
    });
    const one = workspace({
      id: "one",
      name: "one",
      projectId: "project",
      projectDisplayName: "project",
    });
    const two = workspace({
      id: "two",
      name: "two",
      projectId: "project",
      projectDisplayName: "project",
    });
    const previousEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            ["one", one],
            ["two", two],
          ]),
        },
      ],
    });
    const nextEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            ["one", one],
            ["two", { ...two, status: "running" }],
          ]),
        },
      ],
      previousEntries,
    });

    expect(nextEntries.get("srv:one")).toBe(previousEntries.get("srv:one"));
    expect(nextEntries.get("srv:two")).not.toBe(previousEntries.get("srv:two"));
  });

  it("reads the waiting count from the workspace descriptor, and shows none for an older daemon", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [project({ projectKey: "project", workspaceKeys: ["srv:lead", "srv:old"] })],
    });
    const entries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            [
              "lead",
              workspace({
                id: "lead",
                name: "lead",
                projectId: "project",
                projectDisplayName: "project",
                status: "waiting",
                waitingOn: 3,
              }),
            ],
            [
              "old",
              workspace({
                id: "old",
                name: "old",
                projectId: "project",
                projectDisplayName: "project",
              }),
            ],
          ]),
        },
      ],
    });

    expect(entries.get("srv:lead")).toMatchObject({ statusBucket: "waiting", waitingOn: 3 });
    expect(entries.get("srv:old")).toMatchObject({ waitingOn: 0 });
  });

  it("gives a row a new identity when its own count changes and keeps its neighbours'", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [project({ projectKey: "project", workspaceKeys: ["srv:one", "srv:two"] })],
    });
    const two = workspace({
      id: "two",
      name: "two",
      projectId: "project",
      projectDisplayName: "project",
      status: "waiting",
      waitingOn: 2,
    });
    const build = (
      oneWaitingOn: number,
      previousEntries?: ReturnType<typeof buildSidebarWorkspaceEntries>,
    ) =>
      buildSidebarWorkspaceEntries({
        placements: model.workspaces,
        sessions: [
          {
            serverId: "srv",
            workspaceAgentActivity: new Map(),
            workspaces: new Map([
              [
                "one",
                workspace({
                  id: "one",
                  name: "one",
                  projectId: "project",
                  projectDisplayName: "project",
                  status: "running",
                  waitingOn: oneWaitingOn,
                }),
              ],
              ["two", two],
            ]),
          },
        ],
        previousEntries,
      });

    const before = build(1);
    const after = build(2, before);

    expect(after.get("srv:one")).not.toBe(before.get("srv:one"));
    expect(after.get("srv:one")?.waitingOn).toBe(2);
    expect(after.get("srv:two")).toBe(before.get("srv:two"));
  });

  it("reads the heartbeat count from the descriptor without moving a done row", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [project({ projectKey: "project", workspaceKeys: ["srv:beating", "srv:old"] })],
    });
    const entries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            [
              "beating",
              workspace({
                id: "beating",
                name: "beating",
                projectId: "project",
                projectDisplayName: "project",
                heartbeatCount: 2,
              }),
            ],
            [
              "old",
              workspace({
                id: "old",
                name: "old",
                projectId: "project",
                projectDisplayName: "project",
              }),
            ],
          ]),
        },
      ],
    });

    expect(entries.get("srv:beating")).toMatchObject({
      statusBucket: "done",
      waitingOn: 0,
      heartbeatCount: 2,
    });
    expect(entries.get("srv:old")).toMatchObject({ heartbeatCount: 0 });
  });

  it("gives a row a new identity when its heartbeat count changes and keeps its neighbours'", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [project({ projectKey: "project", workspaceKeys: ["srv:one", "srv:two"] })],
    });
    const two = workspace({
      id: "two",
      name: "two",
      projectId: "project",
      projectDisplayName: "project",
      heartbeatCount: 1,
    });
    const build = (
      oneHeartbeats: number,
      previousEntries?: ReturnType<typeof buildSidebarWorkspaceEntries>,
    ) =>
      buildSidebarWorkspaceEntries({
        placements: model.workspaces,
        sessions: [
          {
            serverId: "srv",
            workspaceAgentActivity: new Map(),
            workspaces: new Map([
              [
                "one",
                workspace({
                  id: "one",
                  name: "one",
                  projectId: "project",
                  projectDisplayName: "project",
                  heartbeatCount: oneHeartbeats,
                }),
              ],
              ["two", two],
            ]),
          },
        ],
        previousEntries,
      });

    const before = build(1);
    const after = build(2, before);

    expect(after.get("srv:one")).not.toBe(before.get("srv:one"));
    expect(after.get("srv:one")).toMatchObject({ statusBucket: "done", heartbeatCount: 2 });
    expect(after.get("srv:two")).toBe(before.get("srv:two"));
  });

  it("keeps the collection when a running agent's update leaves its workspace running", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [project({ projectKey: "project", workspaceKeys: ["srv:ws"] })],
    });
    const workspaces = new Map([
      [
        "ws",
        workspace({ id: "ws", name: "ws", projectId: "project", projectDisplayName: "project" }),
      ],
    ]);
    const first = agent({ id: "first", workspaceId: "ws", status: "running" });
    const second = agent({
      id: "second",
      workspaceId: "ws",
      status: "running",
      updatedAt: new Date(2_000),
    });
    const activity = buildWorkspaceAgentActivityIndex(
      new Map([
        [first.id, first],
        [second.id, second],
      ]),
    );
    const previousEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [{ serverId: "srv", workspaces, workspaceAgentActivity: activity }],
    });

    // A usage update moves the first agent's updatedAt past the second's.
    const nextActivity = buildWorkspaceAgentActivityIndex(
      new Map([
        [first.id, { ...first, updatedAt: new Date(3_000) }],
        [second.id, second],
      ]),
      activity,
    );
    const nextEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [{ serverId: "srv", workspaces, workspaceAgentActivity: nextActivity }],
      previousEntries,
    });

    expect(nextEntries).toBe(previousEntries);
  });

  it("keeps a structurally disambiguated project key in status entries", () => {
    const projectKey = "host:srv:project:prj_a";
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [project({ projectKey, projectName: "Clone A", workspaceKeys: ["srv:clone-a"] })],
    });
    const entries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            [
              "clone-a",
              workspace({
                id: "clone-a",
                name: "main",
                projectId: "prj_a",
                projectDisplayName: "acme/app",
              }),
            ],
          ]),
        },
      ],
    });

    expect(entries.get("srv:clone-a")?.projectViewKey).toBe(projectKey);
  });
});

describe("shouldShowSidebarHostLabels", () => {
  it("is false with no visible projects", () => {
    expect(shouldShowSidebarHostLabels({ projects: [], unownedWorkspaces: [] })).toBe(false);
  });

  it("is false when every project lives on a single host", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({ projectKey: "project-a", workspaceKeys: ["ws-1"] }),
        project({ projectKey: "project-b", workspaceKeys: ["ws-2"] }),
      ],
    });

    expect(shouldShowSidebarHostLabels({ projects, unownedWorkspaces: [] })).toBe(false);
  });

  it("is true when projects span separate hosts", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "project-a",
          hosts: [
            {
              serverId: "host-a",
              iconWorkingDir: "/repo/project-a",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["host-a:ws-1"],
        }),
        project({
          projectKey: "project-b",
          hosts: [
            {
              serverId: "host-b",
              iconWorkingDir: "/repo/project-b",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["host-b:ws-2"],
        }),
      ],
    });

    expect(shouldShowSidebarHostLabels({ projects, unownedWorkspaces: [] })).toBe(true);
  });

  it("counts the hosts of workspaces that belong to no project", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [project({ projectKey: "project-a", workspaceKeys: ["srv:ws-1"] })],
    });

    expect(
      shouldShowSidebarHostLabels({ projects, unownedWorkspaces: [{ serverId: "srv" }] }),
    ).toBe(false);
    expect(
      shouldShowSidebarHostLabels({ projects, unownedWorkspaces: [{ serverId: "other-host" }] }),
    ).toBe(true);
    expect(
      shouldShowSidebarHostLabels({
        projects: [],
        unownedWorkspaces: [{ serverId: "host-a" }, { serverId: "host-b" }],
      }),
    ).toBe(true);
  });

  it("is true for a single project shared across hosts", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "getpaseo/paseo",
          hosts: [
            {
              serverId: "host-a",
              iconWorkingDir: "/repo/paseo",
              worktreeSupport: "supported" as const,
            },
            {
              serverId: "host-b",
              iconWorkingDir: "/repo/paseo",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["host-a:main", "host-b:feature"],
        }),
      ],
    });

    expect(shouldShowSidebarHostLabels({ projects, unownedWorkspaces: [] })).toBe(true);
  });
});

describe("computeSidebarOrderUpdates", () => {
  it("returns no updates when there are no visible projects", () => {
    const updates = computeSidebarOrderUpdates({
      projects: [],
      persistedProjectOrder: ["stale-project"],
    });

    expect(updates).toEqual({ projectOrder: null, workspaceOrders: [] });
  });

  it("appends unseen projects without changing saved project order", () => {
    const projects = [
      sidebarProject({ projectKey: "project-a", workspaceKeys: ["ws-1", "ws-2"] }),
      sidebarProject({ projectKey: "project-b", workspaceKeys: ["ws-3"] }),
    ];

    const updates = computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder: ["project-a"],
    });

    expect(updates.projectOrder).toEqual(["project-a", "project-b"]);
  });

  it("returns no project-order update when persisted order already covers visible keys", () => {
    const projects = [
      sidebarProject({ projectKey: "project-a", workspaceKeys: ["ws-1"] }),
      sidebarProject({ projectKey: "project-b", workspaceKeys: ["ws-2"] }),
    ];

    const updates = computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder: ["project-b", "project-a"],
    });

    expect(updates.projectOrder).toBeNull();
  });
});

describe("deriveSidebarLoadingState", () => {
  it("reports initial-load while active and unhydrated with no projects", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        hostRegistryLoaded: true,
        serverIds: ["srv"],
        hydratedServerIds: [],
        hasProjects: false,
      }),
    ).toEqual({
      isLoading: true,
      isInitialLoad: true,
      isRevalidating: false,
    });
  });

  it("stays loading but not initial once projects are visible", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        hostRegistryLoaded: true,
        serverIds: ["srv"],
        hydratedServerIds: [],
        hasProjects: true,
      }),
    ).toEqual({
      isLoading: true,
      isInitialLoad: false,
      isRevalidating: false,
    });
  });

  it("clears loading once workspaces have hydrated", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        hostRegistryLoaded: true,
        serverIds: ["srv"],
        hydratedServerIds: ["srv"],
        hasProjects: true,
      }),
    ).toEqual({
      isLoading: false,
      isInitialLoad: false,
      isRevalidating: false,
    });
  });

  it("short-circuits to idle when inactive", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: false,
        hostRegistryLoaded: true,
        serverIds: ["srv"],
        hydratedServerIds: [],
        hasProjects: false,
      }),
    ).toEqual({
      isLoading: false,
      isInitialLoad: false,
      isRevalidating: false,
    });
  });

  it("reports initial-load while the host registry has not finished loading yet", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        hostRegistryLoaded: false,
        serverIds: [],
        hydratedServerIds: [],
        hasProjects: false,
      }),
    ).toEqual({
      isLoading: true,
      isInitialLoad: true,
      isRevalidating: false,
    });
  });

  it("clears initial-load once the host registry finishes with zero registered hosts", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        hostRegistryLoaded: true,
        serverIds: [],
        hydratedServerIds: [],
        hasProjects: false,
      }),
    ).toEqual({
      isLoading: false,
      isInitialLoad: false,
      isRevalidating: false,
    });
  });

  it("shows cached rows from Host A immediately even while Host B is slow or offline", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        hostRegistryLoaded: true,
        serverIds: ["srv-a", "srv-b"],
        hydratedServerIds: ["srv-a"],
        hasProjects: true,
      }),
    ).toEqual({
      isLoading: true,
      isInitialLoad: false,
      isRevalidating: false,
    });
  });
});

function workspacePlacement(input: {
  serverId?: string;
  workspaceId: string;
  projectViewKey?: string;
}): SidebarWorkspacePlacement {
  const serverId = input.serverId ?? "srv";
  const projectViewKey = input.projectViewKey ?? "project-a";
  return {
    workspaceKey: `${serverId}:${input.workspaceId}`,
    serverId,
    workspaceId: input.workspaceId,
    projectViewKey,
    projectName: projectViewKey,
    projectKind: "git",
    workspaceKind: "worktree",
    name: input.workspaceId,
  };
}

function agent(input: {
  id: string;
  workspaceId: string;
  status: Agent["status"];
  updatedAt?: Date;
  parentAgentId?: string | null;
  archivedAt?: Date | null;
}): Agent {
  return {
    serverId: "srv",
    id: input.id,
    provider: "claude" as Agent["provider"],
    status: input.status,
    turn:
      input.status === "running"
        ? { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null }
        : { phase: "idle", cancellationRequestId: null },
    createdAt: new Date(0),
    updatedAt: input.updatedAt ?? new Date(1_000),
    lastUserMessageAt: null,
    lastActivityAt: new Date(1_000),
    capabilities: {} as Agent["capabilities"],
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    cwd: "/repo",
    workspaceId: input.workspaceId,
    model: null,
    parentAgentId: input.parentAgentId ?? null,
    archivedAt: input.archivedAt ?? null,
    labels: {},
  };
}

function sessionWith(input: {
  workspaces: WorkspaceDescriptor[];
  agents?: Agent[];
}): ProjectStatusSession {
  return {
    workspaces: new Map(input.workspaces.map((entry) => [entry.id, entry])),
    workspaceAgentActivity: buildWorkspaceAgentActivityIndex(
      new Map((input.agents ?? []).map((entry) => [entry.id, entry])),
    ),
  };
}

function projectWorkspace(id: string, status: WorkspaceDescriptor["status"]): WorkspaceDescriptor {
  return workspace({
    id,
    name: id,
    projectId: "project-a",
    projectDisplayName: "project-a",
    status,
  });
}

describe("deriveProjectStatusBucket", () => {
  it("is done when the project has no workspaces", () => {
    expect(deriveProjectStatusBucket({ workspaces: [], sessions: {} })).toBe("done");
  });

  it("is done when every workspace is done", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done"), projectWorkspace("ws-2", "done")],
          }),
        },
      }),
    ).toBe("done");
  });

  it("surfaces the most urgent workspace status in the project", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
          workspacePlacement({ workspaceId: "ws-3" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [
              projectWorkspace("ws-1", "done"),
              projectWorkspace("ws-2", "running"),
              projectWorkspace("ws-3", "needs_input"),
            ],
          }),
        },
      }),
    ).toBe("needs_input");
  });

  it("keeps a working project on running when a finished workspace also awaits review", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [
              projectWorkspace("ws-1", "running"),
              projectWorkspace("ws-2", "attention"),
            ],
          }),
        },
      }),
    ).toBe("running");
  });

  it("surfaces needs_input over a concurrently running workspace", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [
              projectWorkspace("ws-1", "needs_input"),
              projectWorkspace("ws-2", "running"),
            ],
          }),
        },
      }),
    ).toBe("needs_input");
  });

  it("surfaces failed over a concurrently running workspace", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "failed"), projectWorkspace("ws-2", "running")],
          }),
        },
      }),
    ).toBe("failed");
  });

  it("keeps a project on attention when only one workspace awaits review", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "attention"), projectWorkspace("ws-2", "done")],
          }),
        },
      }),
    ).toBe("attention");
  });

  it("aggregates across the hosts a project spans", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ serverId: "srv", workspaceId: "ws-1" }),
          workspacePlacement({ serverId: "other", workspaceId: "ws-9" }),
        ],
        sessions: {
          srv: sessionWith({ workspaces: [projectWorkspace("ws-1", "done")] }),
          other: sessionWith({ workspaces: [projectWorkspace("ws-9", "running")] }),
        },
      }),
    ).toBe("running");
  });

  it("skips workspaces whose session has not hydrated yet", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ serverId: "offline", workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({ workspaces: [projectWorkspace("ws-1", "running")] }),
        },
      }),
    ).toBe("running");
  });

  it("lifts a done workspace when one of its root agents is still working", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done")],
            agents: [agent({ id: "a1", workspaceId: "ws-1", status: "running" })],
          }),
        },
      }),
    ).toBe("running");
  });

  it("ignores archived agents and subagents", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done")],
            agents: [
              agent({
                id: "archived",
                workspaceId: "ws-1",
                status: "running",
                archivedAt: new Date(2_000),
              }),
              agent({
                id: "subagent",
                workspaceId: "ws-1",
                status: "running",
                parentAgentId: "a1",
              }),
            ],
          }),
        },
      }),
    ).toBe("done");
  });

  it("ignores agents belonging to workspaces outside the project", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done"), projectWorkspace("ws-other", "done")],
            agents: [agent({ id: "a1", workspaceId: "ws-other", status: "running" })],
          }),
        },
      }),
    ).toBe("done");
  });
});

it("retains unrelated projects and keyed row placements when one project reorders", () => {
  const select = createSidebarWorkspacePlacementSelector();
  const a = project({ projectKey: "a", workspaceKeys: ["srv:a1", "srv:a2"] });
  const b = project({ projectKey: "b", workspaceKeys: ["srv:b1"] });
  const structure = (projects: WorkspaceStructureProject[]) => ({
    projects,
    unownedWorkspaceKeys: [],
    serverIds: ["srv"],
  });
  const before = select(structure([a, b]));
  const after = select(structure([{ ...a, workspaceKeys: ["srv:a2", "srv:a1"] }, b]));
  expect(after.projects[1]).toBe(before.projects[1]);
  expect(after.projects[0].workspaces[0]).toBe(before.projects[0].workspaces[1]);
  expect(after.projects[0].workspaces[1]).toBe(before.projects[0].workspaces[0]);
});

it("places workspaces with no project apart, on their host, and keeps them across a reorder", () => {
  const select = createSidebarWorkspacePlacementSelector();
  const a = project({ projectKey: "a", workspaceKeys: ["srv:a1"] });
  const structure = (projects: WorkspaceStructureProject[]) => ({
    projects,
    unownedWorkspaceKeys: ["relay:host:scratch", "srv:notes"],
    serverIds: ["srv", "relay:host"],
  });
  const before = select(structure([a]));

  expect(before.unownedWorkspaces).toEqual([
    expect.objectContaining({
      workspaceKey: "relay:host:scratch",
      serverId: "relay:host",
      workspaceId: "scratch",
      projectViewKey: null,
      projectName: null,
    }),
    expect.objectContaining({ workspaceKey: "srv:notes", serverId: "srv", workspaceId: "notes" }),
  ]);
  expect(before.workspaces.map((entry) => entry.workspaceKey)).toEqual([
    "srv:a1",
    "relay:host:scratch",
    "srv:notes",
  ]);
  expect(before.projectNamesByViewKey.has("")).toBe(false);

  const after = select(structure([{ ...a, workspaceKeys: ["srv:a1", "srv:a2"] }]));
  expect(after.unownedWorkspaces).toBe(before.unownedWorkspaces);
});

describe("sidebar workspace placement selector and host prefix resolution", () => {
  const structure = (projects: WorkspaceStructureProject[]) => ({
    projects,
    unownedWorkspaceKeys: [] as string[],
    serverIds: [] as string[],
  });

  it("resolves multi-host longest-prefix matching regardless of host order and falls back to hosts[0] for bare keys", () => {
    const model = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [
        project({
          projectKey: "multi-host",
          hosts: [
            { serverId: "relay", iconWorkingDir: "/repo", worktreeSupport: "supported" },
            { serverId: "relay:east:gpu", iconWorkingDir: "/repo", worktreeSupport: "supported" },
            { serverId: "relay:east", iconWorkingDir: "/repo", worktreeSupport: "supported" },
          ],
          workspaceKeys: [
            "relay:east:gpu:ws-1",
            "relay:east:ws-2",
            "relay:ws-3",
            "relay:",
            "unknown:ws-4",
            "bare-ws",
          ],
        }),
      ],
    });

    expect(
      model.workspaces.map((entry) => ({
        workspaceKey: entry.workspaceKey,
        serverId: entry.serverId,
        workspaceId: entry.workspaceId,
        name: entry.name,
      })),
    ).toEqual([
      {
        workspaceKey: "relay:east:gpu:ws-1",
        serverId: "relay:east:gpu",
        workspaceId: "ws-1",
        name: "ws-1",
      },
      {
        workspaceKey: "relay:east:ws-2",
        serverId: "relay:east",
        workspaceId: "ws-2",
        name: "ws-2",
      },
      {
        workspaceKey: "relay:ws-3",
        serverId: "relay",
        workspaceId: "ws-3",
        name: "ws-3",
      },
      {
        workspaceKey: "relay:",
        serverId: "relay",
        workspaceId: "",
        name: "",
      },
      {
        workspaceKey: "unknown:ws-4",
        serverId: "unknown",
        workspaceId: "ws-4",
        name: "ws-4",
      },
      {
        workspaceKey: "relay:bare-ws",
        serverId: "relay",
        workspaceId: "bare-ws",
        name: "bare-ws",
      },
    ]);
  });

  it("handles single-host fast path and zero-host fallback identically to prefix resolution", () => {
    const singleHostModel = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [
        project({
          projectKey: "single-host",
          hosts: [
            { serverId: "relay:single", iconWorkingDir: "/repo", worktreeSupport: "supported" },
          ],
          workspaceKeys: ["relay:single:ws-1", "relay:single:", "other:ws-2", "bare-ws"],
        }),
      ],
    });

    expect(
      singleHostModel.workspaces.map((entry) => [
        entry.workspaceKey,
        entry.serverId,
        entry.workspaceId,
      ]),
    ).toEqual([
      ["relay:single:ws-1", "relay:single", "ws-1"],
      ["relay:single:", "relay", "single:"],
      ["other:ws-2", "other", "ws-2"],
      ["relay:single:bare-ws", "relay:single", "bare-ws"],
    ]);

    const zeroHostModel = buildSidebarWorkspacePlacementModel({
      unownedWorkspaceKeys: [],
      serverIds: [],
      projects: [
        project({
          projectKey: "zero-host",
          hosts: [],
          workspaceKeys: ["other:ws-1", "bare-ws", ":leading"],
        }),
      ],
    });

    expect(
      zeroHostModel.workspaces.map((entry) => [
        entry.workspaceKey,
        entry.serverId,
        entry.workspaceId,
      ]),
    ).toEqual([
      ["other:ws-1", "other", "ws-1"],
      ["bare-ws:bare-ws", "bare-ws", "bare-ws"],
      [":leading::leading", ":leading", ":leading"],
    ]);
  });

  it("preserves untouched project/workspace identities across incremental 1-project updates, reorders, and clones", () => {
    const select = createSidebarWorkspacePlacementSelector();
    const p0 = project({
      projectKey: "p0",
      projectName: "Alpha",
      hosts: [
        { serverId: "host-a", iconWorkingDir: "/repo/a", worktreeSupport: "supported" },
        { serverId: "host-a:gpu", iconWorkingDir: "/repo/a", worktreeSupport: "supported" },
      ],
      workspaceKeys: ["host-a:w1", "host-a:gpu:w2"],
    });
    const p1 = project({
      projectKey: "p1",
      projectName: "Beta",
      workspaceKeys: ["srv:b1", "srv:b2"],
    });
    const p2 = project({
      projectKey: "p2",
      projectName: "Gamma",
      workspaceKeys: ["srv:c1"],
    });

    const initial = select(structure([p0, p1, p2]));

    // Exact same array reference returns the same model
    expect(select(structure([p0, p1, p2]))).toBe(initial);

    // Shallow clone of unchanged project preserves project & workspace references
    const cloned = select(structure([{ ...p0 }, p1, p2]));
    expect(cloned).toBe(initial);
    expect(cloned.projects[0]).toBe(initial.projects[0]);

    // Incremental 1-project update: add workspace to p0
    const p0Updated = {
      ...p0,
      workspaceKeys: ["host-a:w1", "host-a:gpu:w2", "host-a:w3"],
    };
    const afterAdd = select(structure([p0Updated, p1, p2]));
    expect(afterAdd.projects[0]).not.toBe(initial.projects[0]);
    expect(afterAdd.projects[0]!.workspaces[0]).toBe(initial.projects[0]!.workspaces[0]);
    expect(afterAdd.projects[0]!.workspaces[1]).toBe(initial.projects[0]!.workspaces[1]);
    expect(afterAdd.projects[0]!.workspaces[2]?.workspaceId).toBe("w3");
    expect(afterAdd.projects[1]).toBe(initial.projects[1]);
    expect(afterAdd.projects[2]).toBe(initial.projects[2]);
    expect(afterAdd.projectNamesByViewKey).toBe(initial.projectNamesByViewKey);

    // Reorder projects without modifying them: preserves every project entry identity
    const afterReorder = select(structure([p2, p0Updated, p1]));
    expect(afterReorder.projects[0]).toBe(afterAdd.projects[2]);
    expect(afterReorder.projects[1]).toBe(afterAdd.projects[0]);
    expect(afterReorder.projects[2]).toBe(afterAdd.projects[1]);
    expect([...afterReorder.projectNamesByViewKey.keys()]).toEqual(["p2", "p0", "p1"]);

    // Rename a project: updates projectName and workspace projectName
    const p1Renamed = { ...p1, projectName: "Beta Renamed" };
    const afterRename = select(structure([p2, p0Updated, p1Renamed]));
    expect(afterRename.projects[0]).toBe(afterReorder.projects[0]);
    expect(afterRename.projects[1]).toBe(afterReorder.projects[1]);
    expect(afterRename.projects[2]).not.toBe(afterReorder.projects[2]);
    expect(afterRename.projects[2]!.workspaces[0]?.projectName).toBe("Beta Renamed");
    expect(afterRename.projectNamesByViewKey.get("p1")).toBe("Beta Renamed");

    // Empty project list transition
    const empty = select(structure([]));
    expect(empty.projects).toEqual([]);
    expect(empty.workspaces).toEqual([]);
    expect(empty.projectNamesByViewKey.size).toBe(0);
    expect(select(structure([]))).toBe(empty);
  });

  it("matches buildSidebarWorkspacePlacementModel deeply across multi-step updates", () => {
    const select = createSidebarWorkspacePlacementSelector();
    const projects = Array.from({ length: 12 }, (_, idx) =>
      project({
        projectKey: `proj-${idx}`,
        projectName: `Project ${idx}`,
        hosts:
          idx % 3 === 0
            ? [{ serverId: "srv-0", iconWorkingDir: `/repo/${idx}`, worktreeSupport: "supported" }]
            : [
                { serverId: "srv", iconWorkingDir: `/repo/${idx}`, worktreeSupport: "supported" },
                {
                  serverId: "srv:west:1",
                  iconWorkingDir: `/repo/${idx}`,
                  worktreeSupport: "supported",
                },
                {
                  serverId: "srv:west",
                  iconWorkingDir: `/repo/${idx}`,
                  worktreeSupport: "supported",
                },
              ],
        workspaceKeys:
          idx % 3 === 0
            ? [`srv-0:ws-${idx}-a`, `bare-${idx}`]
            : [`srv:west:1:ws-${idx}-a`, `srv:west:ws-${idx}-b`, `srv:ws-${idx}-c`],
      }),
    );

    const step1 = select(structure(projects));
    expect(step1).toEqual(buildSidebarWorkspacePlacementModel(structure(projects)));

    const step2Input = projects.slice();
    step2Input[4] = {
      ...step2Input[4]!,
      workspaceKeys: [...step2Input[4]!.workspaceKeys.toReversed(), `srv:west:ws-4-new`],
    };
    const step2 = select(structure(step2Input));
    expect(step2).toEqual(buildSidebarWorkspacePlacementModel(structure(step2Input)));
    for (let i = 0; i < step2Input.length; i += 1) {
      if (i !== 4) {
        expect(step2.projects[i]).toBe(step1.projects[i]);
      }
    }
  });
});

it("prepends newly discovered manual workspaces without dropping filtered saved keys", () => {
  const projects = [sidebarProject({ projectKey: "p", workspaceKeys: ["new", "b", "a"] })];
  expect(
    computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder: ["p"],
      getWorkspaceOrder: () => ["srv:hidden", "srv:a", "srv:b"],
    }),
  ).toEqual({
    projectOrder: null,
    workspaceOrders: [{ projectViewKey: "p", order: ["srv:new", "srv:hidden", "srv:a", "srv:b"] }],
  });
  expect(
    computeSidebarOrderUpdates({ projects, persistedProjectOrder: ["p"] }).workspaceOrders,
  ).toEqual([]);
});
