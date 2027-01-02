import { describe, expect, it } from "vitest";
import type { Agent, ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import {
  buildWorkspaceStructure,
  type WorkspaceStructureProject,
} from "@/projects/workspace-structure";
import { composeWorkspaceStructure } from "@/stores/session-store-hooks/selectors";
import { buildWorkspaceAgentActivityIndex } from "@/utils/workspace-agent-activity";
import { mergeWithRemainder } from "@/utils/sidebar-reorder";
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

  const makeGitProject = (id: string, repo: string, root: string): ProjectDescriptor => ({
    projectId: id,
    projectKey: `remote:github.com/acme/${repo}`,
    projectDisplayName: root,
    projectCustomName: null,
    projectRootPath: root,
    projectKind: "git",
  });
  const makeGitWorkspace = (id: string, projectId: string, root: string): WorkspaceDescriptor => ({
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId,
    projectDisplayName: root,
    projectCustomName: null,
    projectRootPath: root,
    workspaceDirectory: root,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  });

  const createSidebarOrderHarness = (initial: {
    projectOrder: string[];
    workspaceOrderByProject?: Record<string, string[]>;
  }) => {
    let projectOrder = [...initial.projectOrder];
    const workspaceOrderByProject: Record<string, string[]> = {
      ...initial.workspaceOrderByProject,
    };
    const reconcile = (
      sessions: Parameters<typeof buildWorkspaceStructure>[0]["sessions"],
      options?: {
        trackWorkspaces?: boolean;
      },
    ) => {
      const structure = buildWorkspaceStructure({ sessions });
      const workspaceOrderInput =
        options?.trackWorkspaces === false ? undefined : workspaceOrderByProject;
      const beforePersist = composeWorkspaceStructure({
        structure,
        projectOrder,
        workspaceOrderByProject: workspaceOrderInput,
      });
      const { projects } = buildSidebarWorkspacePlacementModel({
        projects: beforePersist.projects,
        unownedWorkspaceKeys: beforePersist.unownedWorkspaceKeys,
        serverIds: sessions.map((session) => session.serverId),
      });
      const updates = computeSidebarOrderUpdates({
        projects,
        persistedProjectOrder: projectOrder,
        getWorkspaceOrder:
          options?.trackWorkspaces === false
            ? undefined
            : (viewKey) => workspaceOrderByProject[viewKey] ?? [],
      });
      if (updates.projectOrder) {
        projectOrder = updates.projectOrder;
      }
      for (const update of updates.workspaceOrders) {
        workspaceOrderByProject[update.projectViewKey] = update.order;
      }
      const afterPersist = composeWorkspaceStructure({
        structure,
        projectOrder,
        workspaceOrderByProject: workspaceOrderInput,
      });
      expect(afterPersist.projects.map((entry) => entry.viewKey)).toEqual(
        beforePersist.projects.map((entry) => entry.viewKey),
      );
      if (workspaceOrderInput) {
        expect(afterPersist.projects.map((entry) => entry.workspaceKeys)).toEqual(
          beforePersist.projects.map((entry) => entry.workspaceKeys),
        );
      }
      const { projects: ordered } = buildSidebarWorkspacePlacementModel({
        projects: afterPersist.projects,
        unownedWorkspaceKeys: afterPersist.unownedWorkspaceKeys,
        serverIds: sessions.map((session) => session.serverId),
      });
      return { ordered, updates };
    };
    return {
      reconcile,
      getProjectOrder: () => projectOrder,
      dragProjects: (reorderedVisibleKeys: string[]) => {
        projectOrder = mergeWithRemainder({ currentOrder: projectOrder, reorderedVisibleKeys });
      },
      workspaceOrderByProject,
    };
  };

  it("preserves project position and workspace order across shared/placement round-trips with user drags", () => {
    const app = makeGitProject("prj_app", "app", "/work/app");
    const docs = makeGitProject("prj_docs", "docs", "/work/docs");
    const site = makeGitProject("prj_site", "site", "/work/site");
    const worktree = makeGitProject("prj_worktree", "app", "/work/app-review");
    const workspaces = [
      makeGitWorkspace("ws-1", "prj_app", "/work/app"),
      makeGitWorkspace("ws-2", "prj_app", "/work/app"),
      makeGitWorkspace("ws-wt", "prj_worktree", "/work/app-review"),
    ];

    const runScenario = (dragMode: "worktree-bottom" | "app-middle") => {
      const harness = createSidebarOrderHarness({
        projectOrder: [app, docs, site].map((entry) => entry.projectKey as string),
        workspaceOrderByProject: {
          [app.projectKey as string]: ["host-a:ws-2", "host-a:ws-1"],
        },
      });
      const reconcile = (hostAProjects: ProjectDescriptor[]) =>
        harness.reconcile([{ serverId: "host-a", projects: hostAProjects, workspaces }]);

      const split = reconcile([app, docs, site, worktree]);
      expect(split.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
        "prj_app",
        "prj_worktree",
        "prj_docs",
        "prj_site",
      ]);
      const p1 = split.ordered[0]?.viewKey as string;
      const p2 = split.ordered[1]?.viewKey as string;
      const docsKey = docs.projectKey as string;
      const siteKey = site.projectKey as string;
      const sharedAppKey = app.projectKey as string;

      // Shared key stays in place so hidden/offline hosts never lose their position,
      // while split placements anchor right after it and owned workspaces move to p1.
      expect(harness.getProjectOrder()).toEqual([sharedAppKey, p1, p2, docsKey, siteKey]);
      expect(harness.workspaceOrderByProject[p1]).toEqual(["host-a:ws-2", "host-a:ws-1"]);
      expect(harness.workspaceOrderByProject[p2]).toEqual(["host-a:ws-wt"]);
      expect(harness.workspaceOrderByProject[sharedAppKey]).toEqual([]);
      expect(reconcile([app, docs, site, worktree]).updates).toEqual({
        projectOrder: null,
        workspaceOrders: [],
      });

      // User drags projects via mergeWithRemainder and manually reorders p1's workspaces.
      harness.workspaceOrderByProject[p1] = ["host-a:ws-1", "host-a:ws-2"];
      harness.dragProjects(
        dragMode === "worktree-bottom" ? [p1, docsKey, siteKey, p2] : [docsKey, p1, siteKey, p2],
      );

      // Removing the duplicate returns app to its shared key at the dragged position.
      const merged = reconcile([app, docs, site]);
      expect(merged.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual(
        dragMode === "worktree-bottom"
          ? ["prj_app", "prj_docs", "prj_site"]
          : ["prj_docs", "prj_app", "prj_site"],
      );
      expect(harness.workspaceOrderByProject[sharedAppKey]).toEqual(["host-a:ws-1", "host-a:ws-2"]);
      expect(harness.workspaceOrderByProject[p1]).toEqual([]);
      expect(reconcile([app, docs, site]).updates).toEqual({
        projectOrder: null,
        workspaceOrders: [],
      });

      // Splitting a second time preserves both the dragged positions and reordered workspaces.
      const resplit = reconcile([app, docs, site, worktree]);
      expect(resplit.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual(
        dragMode === "worktree-bottom"
          ? ["prj_app", "prj_docs", "prj_site", "prj_worktree"]
          : ["prj_docs", "prj_app", "prj_site", "prj_worktree"],
      );
      expect(harness.workspaceOrderByProject[p1]).toEqual(["host-a:ws-1", "host-a:ws-2"]);
      expect(harness.workspaceOrderByProject[sharedAppKey]).toEqual([]);
      expect(reconcile([app, docs, site, worktree]).updates).toEqual({
        projectOrder: null,
        workspaceOrders: [],
      });
    };

    runScenario("worktree-bottom");
    runScenario("app-middle");
  });

  it("preserves both hosts' workspace orders across a multi-host split and merge-back round-trip", () => {
    const app = makeGitProject("prj_app", "app", "/work/app");
    const docs = makeGitProject("prj_docs", "docs", "/work/docs");
    const site = makeGitProject("prj_site", "site", "/work/site");
    const worktree = makeGitProject("prj_worktree", "app", "/work/app-review");
    const remoteApp = makeGitProject("prj_remote", "app", "/srv/app");
    const sharedAppKey = app.projectKey as string;

    const hostAWorkspaces = [
      makeGitWorkspace("ws-1", "prj_app", "/work/app"),
      makeGitWorkspace("ws-2", "prj_app", "/work/app"),
      makeGitWorkspace("ws-wt", "prj_worktree", "/work/app-review"),
    ];
    const hostBWorkspaces = [
      makeGitWorkspace("ws-r1", "prj_remote", "/srv/app"),
      makeGitWorkspace("ws-r2", "prj_remote", "/srv/app"),
    ];

    const harness = createSidebarOrderHarness({
      projectOrder: [app, docs, site].map((entry) => entry.projectKey as string),
      workspaceOrderByProject: {
        [sharedAppKey]: ["host-b:ws-r2", "host-a:ws-2", "host-a:ws-1", "host-b:ws-r1"],
      },
    });
    const reconcile = (hostAProjects: ProjectDescriptor[]) =>
      harness.reconcile([
        { serverId: "host-a", projects: hostAProjects, workspaces: hostAWorkspaces },
        { serverId: "host-b", projects: [remoteApp], workspaces: hostBWorkspaces },
      ]);

    const hostSummary = (entry: SidebarProjectEntry) =>
      entry.hosts.map((host) => `${host.serverId}:${host.projectId}`).join("+");

    // Split on host-a: host-b still owns sharedAppKey so it stays active; host-a's copies anchor after it.
    const split = reconcile([app, docs, site, worktree]);
    expect(split.ordered.map(hostSummary)).toEqual([
      "host-b:prj_remote",
      "host-a:prj_app",
      "host-a:prj_worktree",
      "host-a:prj_docs",
      "host-a:prj_site",
    ]);
    const p1 = split.ordered[1]?.viewKey as string;
    const p2 = split.ordered[2]?.viewKey as string;
    expect(harness.workspaceOrderByProject[sharedAppKey]).toEqual(["host-b:ws-r2", "host-b:ws-r1"]);
    expect(harness.workspaceOrderByProject[p1]).toEqual(["host-a:ws-2", "host-a:ws-1"]);
    expect(harness.workspaceOrderByProject[p2]).toEqual(["host-a:ws-wt"]);
    expect(reconcile([app, docs, site, worktree]).updates).toEqual({
      projectOrder: null,
      workspaceOrders: [],
    });

    // User reorders host-a's workspaces while split, then removes the duplicate worktree.
    harness.workspaceOrderByProject[p1] = ["host-a:ws-1", "host-a:ws-2"];
    const merged = reconcile([app, docs, site]);
    expect(merged.ordered.map(hostSummary)).toEqual([
      "host-a:prj_app+host-b:prj_remote",
      "host-a:prj_docs",
      "host-a:prj_site",
    ]);
    expect(harness.workspaceOrderByProject[sharedAppKey]).toEqual([
      "host-b:ws-r2",
      "host-b:ws-r1",
      "host-a:ws-1",
      "host-a:ws-2",
    ]);
    expect(harness.workspaceOrderByProject[p1]).toEqual([]);
    expect(reconcile([app, docs, site]).updates).toEqual({
      projectOrder: null,
      workspaceOrders: [],
    });

    // Dragging the re-merged shared project and splitting again must keep host-a beside it
    // instead of falling back to a stale dormant placement key pushed to the tail.
    harness.dragProjects([docs.projectKey as string, sharedAppKey, site.projectKey as string]);
    const worktree2 = makeGitProject("prj_worktree_2", "app", "/work/app-review-2");
    const resplit = reconcile([app, docs, site, worktree2]);
    expect(resplit.ordered.map(hostSummary)).toEqual([
      "host-a:prj_docs",
      "host-b:prj_remote",
      "host-a:prj_app",
      "host-a:prj_worktree_2",
      "host-a:prj_site",
    ]);
  });

  it("keeps the other host's saved position across filtered views when one or both hosts split (Round 3 & N5)", () => {
    const app = makeGitProject("prj_app", "app", "/work/app");
    const docs = makeGitProject("prj_docs", "docs", "/work/docs");
    const worktree = makeGitProject("prj_worktree", "app", "/work/app-review");
    const remoteApp = makeGitProject("prj_remote_app", "app", "/srv/app");
    const remoteWorktree = makeGitProject("prj_remote_wt", "app", "/srv/app-review");
    const remoteDocs = makeGitProject("prj_remote_docs", "docs", "/srv/docs");

    // Round 3: both hosts split while viewing host-a, then switching filter to host-b.
    const bothSplit = createSidebarOrderHarness({
      projectOrder: [app.projectKey as string, docs.projectKey as string],
    });
    const hostAView = bothSplit.reconcile(
      [{ serverId: "host-a", projects: [app, docs, worktree], workspaces: [] }],
      { trackWorkspaces: false },
    );
    expect(hostAView.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_app",
      "prj_worktree",
      "prj_docs",
    ]);

    const hostBSplitView = bothSplit.reconcile(
      [{ serverId: "host-b", projects: [remoteApp, remoteWorktree, remoteDocs], workspaces: [] }],
      { trackWorkspaces: false },
    );
    expect(hostBSplitView.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_remote_app",
      "prj_remote_wt",
      "prj_remote_docs",
    ]);

    // N5: host-a splits while filtered, host-b's extra clone is removed, then switching to host-b.
    const hostBMerged = createSidebarOrderHarness({
      projectOrder: [app.projectKey as string, docs.projectKey as string],
    });
    hostBMerged.reconcile(
      [{ serverId: "host-a", projects: [app, docs, worktree], workspaces: [] }],
      { trackWorkspaces: false },
    );
    const hostBView = hostBMerged.reconcile(
      [{ serverId: "host-b", projects: [remoteApp, remoteDocs], workspaces: [] }],
      { trackWorkspaces: false },
    );
    expect(hostBView.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_remote_app",
      "prj_remote_docs",
    ]);
  });

  it("preserves a filtered or offline-peer drag across split and merge-back (N1 & N2)", () => {
    const app = makeGitProject("prj_app", "app", "/work/app");
    const docs = makeGitProject("prj_docs", "docs", "/work/docs");
    const worktree = makeGitProject("prj_worktree", "app", "/work/app-review");

    // Start with Docs above App while host-b is filtered out or offline/unobserved.
    const harness = createSidebarOrderHarness({
      projectOrder: [docs.projectKey as string, app.projectKey as string],
    });
    const reconcileHostA = (hostAProjects: ProjectDescriptor[]) =>
      harness.reconcile([{ serverId: "host-a", projects: hostAProjects, workspaces: [] }], {
        trackWorkspaces: false,
      });

    // Split App on host-a, drag original App above Docs, then remove the extra clone.
    const split = reconcileHostA([app, docs, worktree]);
    expect(split.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_docs",
      "prj_app",
      "prj_worktree",
    ]);
    const pApp = split.ordered[1]?.viewKey as string;
    const pWorktree = split.ordered[2]?.viewKey as string;
    harness.dragProjects([pApp, docs.projectKey as string, pWorktree]);

    // Removing the extra clone keeps App at its dragged position above Docs.
    const merged = reconcileHostA([app, docs]);
    expect(merged.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_app",
      "prj_docs",
    ]);
  });

  it("restores saved project position and manual workspace order when upgrading while already split (N4 & N8)", () => {
    const app = makeGitProject("prj_app", "app", "/work/app");
    const docs = makeGitProject("prj_docs", "docs", "/work/docs");
    const site = makeGitProject("prj_site", "site", "/work/site");
    const worktree = makeGitProject("prj_worktree", "app", "/work/app-review");
    const sharedAppKey = app.projectKey as string;
    const p1 = JSON.stringify(["host-a", "prj_app"]);
    const p2 = JSON.stringify(["host-a", "prj_worktree"]);
    const workspaces = [
      makeGitWorkspace("ws-1", "prj_app", "/work/app"),
      makeGitWorkspace("ws-2", "prj_app", "/work/app"),
      makeGitWorkspace("ws-wt", "prj_worktree", "/work/app-review"),
    ];

    // Pre-upgrade persisted state: shared key at the top with custom workspace order,
    // plus stale placement keys appended at the tail with default alphabetical workspace order.
    const harness = createSidebarOrderHarness({
      projectOrder: [sharedAppKey, docs.projectKey as string, site.projectKey as string, p1, p2],
      workspaceOrderByProject: {
        [sharedAppKey]: ["host-a:ws-2", "host-a:ws-1"],
        [p1]: ["host-a:ws-1", "host-a:ws-2"],
      },
    });
    const reconcile = (hostAProjects: ProjectDescriptor[]) =>
      harness.reconcile([{ serverId: "host-a", projects: hostAProjects, workspaces }]);

    // Reconciling while still split does not clobber the saved shared position or workspace order.
    reconcile([app, docs, site, worktree]);
    expect(harness.workspaceOrderByProject[sharedAppKey]).toEqual(["host-a:ws-2", "host-a:ws-1"]);

    // Removing the duplicate restores app to the top and keeps its custom workspace order,
    // cleaning up the obsolete placement workspace order so future splits inherit it.
    const merged = reconcile([app, docs, site]);
    expect(merged.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_app",
      "prj_docs",
      "prj_site",
    ]);
    expect(harness.workspaceOrderByProject[sharedAppKey]).toEqual(["host-a:ws-2", "host-a:ws-1"]);
    expect(harness.workspaceOrderByProject[p1]).toEqual([]);

    // A later split with a new clone anchors it beside app and inherits the preserved custom workspace order.
    const nextWorktree = makeGitProject("prj_worktree_next", "app", "/work/app-next");
    const resplit = reconcile([app, docs, site, nextWorktree]);
    expect(resplit.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_app",
      "prj_worktree_next",
      "prj_docs",
      "prj_site",
    ]);
    expect(harness.workspaceOrderByProject[p1]).toEqual(["host-a:ws-2", "host-a:ws-1"]);
  });

  it("keeps a dragged-down host's merged position when another host was dragged to the top while both split (N6)", () => {
    const app = makeGitProject("prj_app", "app", "/work/app");
    const docs = makeGitProject("prj_docs", "docs", "/work/docs");
    const site = makeGitProject("prj_site", "site", "/work/site");
    const worktree = makeGitProject("prj_worktree", "app", "/work/app-review");
    const remoteApp = makeGitProject("prj_remote_app", "app", "/srv/app");
    const remoteWorktree = makeGitProject("prj_remote_wt", "app", "/srv/app-review");

    const harness = createSidebarOrderHarness({
      projectOrder: [
        app.projectKey as string,
        docs.projectKey as string,
        site.projectKey as string,
      ],
    });
    const split = harness.reconcile(
      [
        { serverId: "host-a", projects: [app, worktree, docs, site], workspaces: [] },
        { serverId: "host-b", projects: [remoteApp, remoteWorktree], workspaces: [] },
      ],
      { trackWorkspaces: false },
    );
    const keyFor = (projectId: string) =>
      split.ordered.find((entry) => entry.hosts[0]?.projectId === projectId)?.viewKey as string;

    harness.dragProjects([
      keyFor("prj_remote_app"),
      keyFor("prj_remote_wt"),
      docs.projectKey as string,
      site.projectKey as string,
      keyFor("prj_app"),
      keyFor("prj_worktree"),
    ]);

    // Filter to host-a after host-a removes its clone: host-a stays below docs/site.
    const mergedHostA = harness.reconcile(
      [{ serverId: "host-a", projects: [app, docs, site], workspaces: [] }],
      { trackWorkspaces: false },
    );
    expect(mergedHostA.ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_docs",
      "prj_site",
      "prj_app",
    ]);
  });

  it("does not let a project without a projectKey inherit order from a colliding placement-shaped key", () => {
    const collidingKey = JSON.stringify(["host-a", "prj_b"]);

    const prjA: ProjectDescriptor = {
      projectId: "prj_a",
      projectKey: collidingKey,
      projectDisplayName: "alpha",
      projectCustomName: null,
      projectRootPath: "/work/alpha",
      projectKind: "git",
    };
    const docs: ProjectDescriptor = {
      projectId: "prj_docs",
      projectKey: "remote:github.com/acme/docs",
      projectDisplayName: "docs",
      projectCustomName: null,
      projectRootPath: "/work/docs",
      projectKind: "git",
    };
    const prjB: ProjectDescriptor = {
      projectId: "prj_b",
      projectKey: null,
      projectDisplayName: "non-git-b",
      projectCustomName: null,
      projectRootPath: "/work/non-git-b",
      projectKind: "non_git",
    };
    const workspaces = [
      makeGitWorkspace("ws-a1", "prj_a", "/work/alpha"),
      makeGitWorkspace("ws-a2", "prj_a", "/work/alpha"),
      makeGitWorkspace("ws-b1", "prj_b", "/work/non-git-b"),
    ];

    const structure = buildWorkspaceStructure({
      sessions: [{ serverId: "host-a", projects: [prjA, docs, prjB], workspaces }],
    });
    const { projects } = buildSidebarWorkspacePlacementModel({
      projects: structure.projects,
      unownedWorkspaceKeys: structure.unownedWorkspaceKeys,
      serverIds: ["host-a"],
    });

    const persistedProjectOrder = [collidingKey, docs.projectKey as string];
    const workspaceOrderByProject: Record<string, string[]> = {
      [collidingKey]: ["host-a:ws-a2", "host-a:ws-a1"],
    };
    const updates = computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder,
      getWorkspaceOrder: (viewKey) => workspaceOrderByProject[viewKey] ?? [],
    });
    const nextProjectOrder = updates.projectOrder ?? persistedProjectOrder;
    const ordered = applyStoredOrdering({
      items: projects,
      storedOrder: nextProjectOrder,
      getKey: (entry) => entry.viewKey,
    });

    expect(ordered.map((entry) => entry.hosts[0]?.projectId)).toEqual([
      "prj_a",
      "prj_docs",
      "prj_b",
    ]);
    expect(updates.workspaceOrders).not.toContainEqual(
      expect.objectContaining({ projectViewKey: collidingKey }),
    );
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

it("prepends newly discovered manual workspaces without dropping filtered saved keys", () => {
  const projects = [sidebarProject({ projectKey: "p", workspaceKeys: ["new", "b", "a"] })];
  expect(
    computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder: ["p"],
      getWorkspaceOrder: (projectViewKey) =>
        projectViewKey === "p" ? ["srv:hidden", "srv:a", "srv:b"] : [],
    }),
  ).toEqual({
    projectOrder: null,
    workspaceOrders: [{ projectViewKey: "p", order: ["srv:new", "srv:hidden", "srv:a", "srv:b"] }],
  });
  expect(
    computeSidebarOrderUpdates({ projects, persistedProjectOrder: ["p"] }).workspaceOrders,
  ).toEqual([]);
});
