import { afterEach, describe, expect, it } from "vitest";
import { createProjectViewKey } from "@/projects/workspace-structure";
import { deriveProjectsFromReplica } from "@/hooks/use-projects";

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  composeWorkspaceStructure,
  createWorkspaceStructureSelector,
  selectHasWorkspaces,
  selectHydratedWorkspaceServerIds,
  selectWorkspaceDirectoryServerIds,
  selectProjectOrder,
  selectRecommendedProjectPaths,
  selectWorkspace,
  selectWorkspaceDirectory,
  selectWorkspaceFields,
  selectWorkspaceKeys,
  selectWorkspaceStructure,
  workspaceEqualityFns,
  type SidebarOrderSnapshot,
} from "./selectors";
import {
  useSessionStore,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "../session-store";

const SERVER_ID = "test-server";

function equivalenceViewKey(projectKey: string): string {
  return createProjectViewKey({ kind: "equivalence", projectKey });
}

type ProjectWorkspace = WorkspaceDescriptor & {
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  projectKind: ProjectDescriptor["projectKind"];
};

function createWorkspace(
  input: Partial<ProjectWorkspace> & Pick<WorkspaceDescriptor, "id">,
): ProjectWorkspace {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId ?? "project-1",
    projectDisplayName: input.projectDisplayName ?? "Project 1",
    projectRootPath: input.projectRootPath ?? "/repo",
    workspaceDirectory: input.workspaceDirectory ?? "/repo",
    projectKind: input.projectKind ?? "git",
    workspaceKind: input.workspaceKind ?? "local_checkout",
    name: input.name ?? "main",
    status: input.status ?? "done",
    archivingAt: input.archivingAt ?? null,
    statusEnteredAt: null,
    diffStat: input.diffStat ?? null,
    scripts: input.scripts ?? [],
  };
}

function createUnownedWorkspace(id: string): WorkspaceDescriptor {
  return {
    ...createWorkspace({ id, name: id, workspaceKind: "directory" }),
    projectId: null,
    projectDisplayName: null,
    projectRootPath: null,
    projectKind: null,
    workspaceDirectory: `/home/me/.paseo/workspaces/${id}`,
  };
}

function projectDescriptorFromTestWorkspace(workspace: ProjectWorkspace): ProjectDescriptor {
  return {
    projectId: workspace.projectId,
    projectKey: workspace.projectId,
    projectDisplayName: workspace.projectDisplayName,
    projectCustomName: workspace.projectCustomName ?? null,
    projectCustomIconRevision: workspace.projectCustomIconRevision ?? null,
    projectRootPath: workspace.projectRootPath,
    projectKind: workspace.projectKind,
  };
}

function initializeWorkspaces(workspaces: ProjectWorkspace[]): void {
  useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  useSessionStore
    .getState()
    .setWorkspaces(SERVER_ID, new Map(workspaces.map((workspace) => [workspace.id, workspace])));
  useSessionStore
    .getState()
    .setProjects(
      SERVER_ID,
      new Map(
        workspaces.map((workspace) => [
          workspace.projectId,
          projectDescriptorFromTestWorkspace(workspace),
        ]),
      ).values(),
    );
}

interface Subscribable<S> {
  getState(): S;
  subscribe(listener: (state: S, prev: S) => void): () => void;
}

interface TrackedSelector<T> {
  readonly current: T;
  stop(): void;
}

// Mirrors what useStoreWithEqualityFn does: hold onto the previous selection and only
// publish a new value when the equality function rejects it. Lets tests assert reference
// stability without React or a DOM.
function trackSelector<S, T>(
  store: Subscribable<S>,
  select: (state: S) => T,
  eq: (a: T, b: T) => boolean,
): TrackedSelector<T> {
  let current = select(store.getState());
  const stop = store.subscribe((state) => {
    const candidate = select(state);
    if (!eq(candidate, current)) {
      current = candidate;
    }
  });
  return {
    get current() {
      return current;
    },
    stop,
  };
}

function emptySidebarOrder(): SidebarOrderSnapshot {
  return {
    projectOrder: [],
  };
}

function selectWorkspaceStructureProjects(...args: Parameters<typeof selectWorkspaceStructure>) {
  return selectWorkspaceStructure(...args).projects;
}

function selectWorkspaceStructureProjectViewKeys(
  state: Parameters<typeof selectWorkspaceStructureProjects>[0],
): string[] {
  return selectWorkspaceStructureProjects(state, [SERVER_ID]).map((project) => project.viewKey);
}

afterEach(() => {
  useSessionStore.getState().clearSession(SERVER_ID);
});

describe("workspace replica authority", () => {
  it("honors a saved link as soon as an offline host's cached directory is accepted", () => {
    const serverIds = ["host-a", "host-b", "host-c"];
    const remoteUrl = "https://github.com/acme/app.git";
    const hosts = serverIds.map((serverId) => {
      const root = `/repos/${serverId}`;
      const workspace = {
        ...createWorkspace({
          id: "workspace",
          projectId: "project",
          projectRootPath: root,
          workspaceDirectory: root,
        }),
        gitRuntime: { remoteUrl },
        project: {
          projectKey: "project",
          projectName: "App",
          checkout: {
            cwd: root,
            isGit: true as const,
            currentBranch: "main",
            remoteUrl,
            worktreeRoot: root,
            isPaseoOwnedWorktree: false as const,
            mainRepoRoot: null,
          },
        },
      };
      const project = {
        ...projectDescriptorFromTestWorkspace(workspace),
        projectKey: serverId === "host-b" ? "other-daemon-key" : "remote:github.com/acme/app",
      };
      return {
        serverId,
        serverName: serverId,
        hasHydratedWorkspaces: serverId !== "host-b",
        workspace,
        project,
      };
    });
    const localProjectLinks = [
      {
        id: "link-ab",
        members: [
          { serverId: "host-a", projectId: "project" },
          { serverId: "host-b", projectId: "project" },
        ],
        identity: { repository: "github.com/acme/app", subdirectory: "" },
      },
    ];
    const sessions = Object.fromEntries(
      hosts.map(({ serverId, hasHydratedWorkspaces, workspace, project }) => [
        serverId,
        {
          hasHydratedWorkspaces,
          hasWorkspaceDirectorySnapshot: false,
          workspaces: new Map([[workspace.id, workspace]]),
          projects: new Map([[project.projectId, project]]),
        },
      ]),
    );
    const selectStructure = createWorkspaceStructureSelector(
      serverIds,
      undefined,
      localProjectLinks,
    );
    expect(
      selectStructure({ sessions }).projects.map((project) => project.workspaceKeys),
    ).toContainEqual(["host-a:workspace", "host-c:workspace"]);

    sessions["host-b"]!.hasWorkspaceDirectorySnapshot = true;

    expect(
      selectStructure({ sessions }).projects.map((project) => project.workspaceKeys),
    ).toContainEqual(["host-a:workspace", "host-b:workspace"]);
    const settingsProjects = deriveProjectsFromReplica({
      replicas: hosts.map(
        ({ serverId, serverName, hasHydratedWorkspaces, project, workspace }) => ({
          serverId,
          serverName,
          hasHydratedWorkspaces,
          hasWorkspaceDirectorySnapshot: serverId === "host-b",
          projects: [project],
          workspaces: [workspace],
        }),
      ),
      runtimeStates: [],
      localProjectLinks,
    }).projects;
    const settingsGroups = [];
    for (const project of settingsProjects) {
      settingsGroups.push(project.hosts.map((host) => host.serverId));
    }
    expect(settingsGroups).toEqual([["host-a", "host-b"], ["host-c"]]);
  });

  it("publishes a restored directory while keeping remote hydration false", () => {
    const cachedWorkspace = createWorkspace({ id: "cached-workspace" });
    const store = useSessionStore.getState();
    store.initializeSession(SERVER_ID, null);
    store.setWorkspaces(SERVER_ID, new Map([[cachedWorkspace.id, cachedWorkspace]]));
    store.setProjects(SERVER_ID, [projectDescriptorFromTestWorkspace(cachedWorkspace)]);
    store.setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
    const cachedSession = useSessionStore.getState().sessions[SERVER_ID];
    if (!cachedSession) throw new Error("expected initialized session");

    const cachedServerIds = selectWorkspaceDirectoryServerIds(useSessionStore.getState(), [
      SERVER_ID,
    ]);

    expect(selectWorkspace(useSessionStore.getState(), SERVER_ID, cachedWorkspace.id)).toBe(
      cachedWorkspace,
    );
    expect(cachedSession.hasHydratedWorkspaces).toBe(false);
    expect(
      selectWorkspaceStructureProjects(useSessionStore.getState(), cachedServerIds).map(
        (project) => project.workspaceKeys,
      ),
    ).toEqual([[`${SERVER_ID}:${cachedWorkspace.id}`]]);

    const authoritativeWorkspace = createWorkspace({
      id: "authoritative-workspace",
      projectId: "authoritative-project",
    });
    useSessionStore
      .getState()
      .setWorkspaces(SERVER_ID, new Map([[authoritativeWorkspace.id, authoritativeWorkspace]]));
    useSessionStore
      .getState()
      .setProjects(
        SERVER_ID,
        new Map([
          [
            authoritativeWorkspace.projectId,
            projectDescriptorFromTestWorkspace(authoritativeWorkspace),
          ],
        ]).values(),
      );
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    const hydratedServerIds = selectHydratedWorkspaceServerIds(useSessionStore.getState(), [
      SERVER_ID,
    ]);

    expect(hydratedServerIds).toEqual([SERVER_ID]);
    expect(
      Array.from(useSessionStore.getState().sessions[SERVER_ID]?.projects.keys() ?? []),
    ).toEqual([authoritativeWorkspace.projectId]);
    expect(
      selectWorkspaceStructureProjects(useSessionStore.getState(), hydratedServerIds).map(
        (project) => project.workspaceKeys,
      ),
    ).toEqual([[`${SERVER_ID}:${authoritativeWorkspace.id}`]]);
  });

  it("publishes each host to the workspace directory independently", () => {
    const loadingServerId = "loading-server";
    const hydratedServerId = "hydrated-server";
    const loadingWorkspace = createWorkspace({ id: "loading-workspace" });
    const hydratedWorkspace = createWorkspace({
      id: "hydrated-workspace",
      projectId: "hydrated-project",
    });
    const state = {
      sessions: {
        [loadingServerId]: {
          hasHydratedWorkspaces: false,
          projects: new Map([
            [loadingWorkspace.projectId, projectDescriptorFromTestWorkspace(loadingWorkspace)],
          ]),
          workspaces: new Map([[loadingWorkspace.id, loadingWorkspace]]),
        },
        [hydratedServerId]: {
          hasHydratedWorkspaces: true,
          projects: new Map([
            [hydratedWorkspace.projectId, projectDescriptorFromTestWorkspace(hydratedWorkspace)],
          ]),
          workspaces: new Map([[hydratedWorkspace.id, hydratedWorkspace]]),
        },
      },
    };

    const directoryServerIds = selectHydratedWorkspaceServerIds(state, [
      loadingServerId,
      hydratedServerId,
    ]);
    const directoryProjects = selectWorkspaceStructureProjects(state, directoryServerIds);

    expect(directoryServerIds).toEqual([hydratedServerId]);
    expect(directoryProjects.map((project) => project.workspaceKeys)).toEqual([
      [`${hydratedServerId}:${hydratedWorkspace.id}`],
    ]);
  });
  it("keeps automatic grouping when a linked host is excluded while hydrating", () => {
    const primaryServerId = "primary-server";
    const loadingServerId = "loading-server";
    const projectKey = "remote:github.com/acme/app";
    const primaryWorkspace = createWorkspace({
      id: "primary-workspace",
      projectId: "primary-project",
      projectRootPath: "/repos/app",
    });
    const primaryProject = {
      ...projectDescriptorFromTestWorkspace(primaryWorkspace),
      projectKey,
    };
    const state = {
      sessions: {
        [primaryServerId]: {
          hasHydratedWorkspaces: true,
          projects: new Map([[primaryProject.projectId, primaryProject]]),
          workspaces: new Map([[primaryWorkspace.id, primaryWorkspace]]),
        },
        [loadingServerId]: {
          hasHydratedWorkspaces: false,
          projects: new Map(),
          workspaces: new Map(),
        },
      },
    };

    const directoryServerIds = selectWorkspaceDirectoryServerIds(state, [
      primaryServerId,
      loadingServerId,
    ]);
    const projects = selectWorkspaceStructureProjects(state, directoryServerIds, undefined, [
      {
        id: "local-link",
        members: [
          { serverId: primaryServerId, projectId: primaryProject.projectId },
          { serverId: loadingServerId, projectId: "loading-project" },
        ],
        identity: { repository: "github.com/acme/app", subdirectory: "" },
      },
    ]);

    expect(directoryServerIds).toEqual([primaryServerId]);
    expect(projects).toMatchObject([{ viewKey: projectKey, projectKey }]);
  });
});

describe("selectWorkspace", () => {
  it("resolves a descriptor when the route id matches workspace identity but not the map key", () => {
    const workspace = createWorkspace({ id: "workspace-a" });
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    useSessionStore.getState().setWorkspaces(SERVER_ID, new Map([["map-key-a", workspace]]));

    expect(selectWorkspace(useSessionStore.getState(), SERVER_ID, workspace.id)).toBe(workspace);
  });

  it("keeps the descriptor reference for unrelated workspace updates", () => {
    const workspaceA = createWorkspace({ id: "workspace-a", name: "A" });
    const workspaceB = createWorkspace({ id: "workspace-b", name: "B" });
    initializeWorkspaces([workspaceA, workspaceB]);

    const tracked = trackSelector(
      useSessionStore,
      (state) => selectWorkspace(state, SERVER_ID, workspaceA.id),
      workspaceEqualityFns.identity,
    );
    const before = tracked.current;

    useSessionStore.getState().mergeWorkspaces(SERVER_ID, [{ ...workspaceB, status: "running" }]);
    expect(tracked.current).toBe(before);

    useSessionStore.getState().mergeWorkspaces(SERVER_ID, [{ ...workspaceA, status: "attention" }]);
    expect(tracked.current).not.toBe(before);

    tracked.stop();
  });

  it("keeps the descriptor reference when the observed workspace is rewritten with content-equal data", () => {
    const workspace = createWorkspace({ id: "workspace-a", scripts: [] });
    initializeWorkspaces([workspace]);

    const tracked = trackSelector(
      useSessionStore,
      (state) => selectWorkspace(state, SERVER_ID, workspace.id),
      workspaceEqualityFns.identity,
    );
    const before = tracked.current;

    useSessionStore
      .getState()
      .setWorkspaces(SERVER_ID, new Map([[workspace.id, { ...workspace, scripts: [] }]]));
    expect(tracked.current).toBe(before);

    tracked.stop();
  });
});

describe("selectWorkspaceDirectory", () => {
  it("returns the workspace directory, never the opaque workspace id", () => {
    const workspace = createWorkspace({
      id: "wks_3f9a2b1c",
      workspaceDirectory: "/Users/dev/project",
    });
    initializeWorkspaces([workspace]);

    const directory = selectWorkspaceDirectory(
      useSessionStore.getState(),
      SERVER_ID,
      "wks_3f9a2b1c",
    );

    expect(directory).toBe("/Users/dev/project");
    expect(directory).not.toBe("wks_3f9a2b1c");
  });

  it("returns null when the workspace is missing", () => {
    initializeWorkspaces([]);

    expect(
      selectWorkspaceDirectory(useSessionStore.getState(), SERVER_ID, "missing-id"),
    ).toBeNull();
  });
});

describe("selectWorkspaceFields", () => {
  it("keeps deep-equal projection references until projected fields change", () => {
    const workspace = createWorkspace({ id: "workspace-a", name: "A", status: "done" });
    initializeWorkspaces([workspace]);

    const selectIdentity = (current: { id: string; name: string }) => ({
      identity: { id: current.id, name: current.name },
    });
    const tracked = trackSelector(
      useSessionStore,
      (state) => selectWorkspaceFields(state, SERVER_ID, workspace.id, selectIdentity),
      workspaceEqualityFns.deep,
    );
    const before = tracked.current;

    useSessionStore.getState().mergeWorkspaces(SERVER_ID, [{ ...workspace, status: "running" }]);
    expect(tracked.current).toBe(before);

    useSessionStore
      .getState()
      .mergeWorkspaces(SERVER_ID, [{ ...workspace, name: "A renamed", status: "running" }]);
    expect(tracked.current).not.toBe(before);

    tracked.stop();
  });
});

describe("workspace structure composition", () => {
  it("reuses structure when unrelated session state changes", () => {
    const workspace = createWorkspace({ id: "workspace-a" });
    const workspaces = new Map([[workspace.id, workspace]]);
    const projects = new Map([
      [workspace.projectId, projectDescriptorFromTestWorkspace(workspace)],
    ]);
    const selectProjects = createWorkspaceStructureSelector([SERVER_ID]);
    const before = selectProjects({ sessions: { [SERVER_ID]: { workspaces, projects } } });
    const after = selectProjects({
      sessions: {
        [SERVER_ID]: {
          workspaces,
          projects,
          hasHydratedWorkspaces: true,
        },
      },
    });

    expect(after).toBe(before);
  });

  function snapshotStructure(
    serverId: string,
    sidebar: SidebarOrderSnapshot,
  ): ReturnType<typeof composeWorkspaceStructure> {
    return composeWorkspaceStructure({
      structure: selectWorkspaceStructure(useSessionStore.getState(), [serverId]),
      projectOrder: selectProjectOrder(sidebar),
    });
  }

  it("keeps a project parent visible throughout the last workspace archive transition", () => {
    const workspace = createWorkspace({
      id: "workspace-a",
      projectId: "project-a",
      projectDisplayName: "Project A",
      projectRootPath: "/repo/a",
      workspaceDirectory: "/repo/a",
    });
    const emptyProject: ProjectDescriptor = {
      projectId: "project-a",
      projectKey: "project-a",
      projectDisplayName: "Project A",
      projectCustomName: null,
      projectCustomIconRevision: null,
      projectRootPath: "/repo/a",
      projectKind: "git",
    };
    initializeWorkspaces([workspace]);

    const emittedProjectKeys = [
      selectWorkspaceStructureProjectViewKeys(useSessionStore.getState()),
    ];
    const stop = useSessionStore.subscribe((state) => {
      emittedProjectKeys.push(selectWorkspaceStructureProjectViewKeys(state));
    });

    try {
      useSessionStore.getState().removeWorkspace(SERVER_ID, workspace.id);
      useSessionStore.getState().upsertProject(SERVER_ID, emptyProject);
    } finally {
      stop();
    }

    expect(emittedProjectKeys).toEqual([
      [equivalenceViewKey("project-a")],
      [equivalenceViewKey("project-a")],
    ]);
  });

  it("changes for membership updates but not status-only updates", () => {
    const workspaceA = createWorkspace({ id: "workspace-a", name: "A" });
    const workspaceB = createWorkspace({ id: "workspace-b", name: "B" });
    initializeWorkspaces([workspaceA]);

    const tracked = trackSelector(
      useSessionStore,
      (state) => selectWorkspaceStructureProjects(state, [SERVER_ID]),
      workspaceEqualityFns.deep,
    );
    const before = tracked.current;

    useSessionStore.getState().mergeWorkspaces(SERVER_ID, [workspaceB]);
    const afterAdd = tracked.current;
    expect(afterAdd).not.toBe(before);
    expect(afterAdd[0]?.workspaceKeys).toEqual([
      "test-server:workspace-a",
      "test-server:workspace-b",
    ]);

    useSessionStore.getState().mergeWorkspaces(SERVER_ID, [{ ...workspaceA, status: "running" }]);
    expect(tracked.current).toBe(afterAdd);

    tracked.stop();
  });

  it("renders a project parent with zero active workspaces", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    useSessionStore.getState().setWorkspaces(SERVER_ID, new Map());
    const emptyProject: ProjectDescriptor = {
      projectId: "empty-project",
      projectKey: "empty-project",
      projectDisplayName: "Empty Project",
      projectCustomName: null,
      projectRootPath: "/repo/empty",
      projectKind: "git",
    };
    useSessionStore.getState().setProjects(SERVER_ID, [emptyProject]);

    const projects = selectWorkspaceStructureProjects(useSessionStore.getState(), [SERVER_ID]);
    expect(projects).toEqual([
      expect.objectContaining({
        projectKey: "empty-project",
        projectName: "Empty Project",
        workspaceKeys: [],
      }),
    ]);
  });

  it("changes when a project descriptor display field changes", () => {
    const workspace = createWorkspace({
      id: "workspace-a",
      projectDisplayName: "Project 1",
    });
    initializeWorkspaces([workspace]);

    const tracked = trackSelector(
      useSessionStore,
      (state) => selectWorkspaceStructureProjects(state, [SERVER_ID]),
      workspaceEqualityFns.deep,
    );
    const before = tracked.current;

    useSessionStore.getState().upsertProject(SERVER_ID, {
      ...projectDescriptorFromTestWorkspace(workspace),
      projectDisplayName: "Project Renamed",
    });
    expect(tracked.current).not.toBe(before);

    tracked.stop();
  });

  it("changes the composed structure when persisted sidebar project order changes", () => {
    const workspaceA = createWorkspace({
      id: "workspace-a",
      projectId: "project-a",
      projectDisplayName: "Project A",
    });
    const workspaceB = createWorkspace({
      id: "workspace-b",
      projectId: "project-b",
      projectDisplayName: "Project B",
    });
    initializeWorkspaces([workspaceA, workspaceB]);

    const before = snapshotStructure(SERVER_ID, emptySidebarOrder());
    const after = snapshotStructure(SERVER_ID, {
      ...emptySidebarOrder(),
      projectOrder: [equivalenceViewKey("project-b"), equivalenceViewKey("project-a")],
    });

    expect(after.projects.map((project) => project.viewKey)).toEqual([
      equivalenceViewKey("project-b"),
      equivalenceViewKey("project-a"),
    ]);
    expect(after).not.toEqual(before);
  });
});

describe("selectWorkspaceKeys", () => {
  it("changes for reorder updates but not content-only updates", () => {
    const workspaceA = createWorkspace({ id: "workspace-a", name: "A" });
    const workspaceB = createWorkspace({ id: "workspace-b", name: "B" });
    initializeWorkspaces([workspaceA, workspaceB]);

    const tracked = trackSelector(
      useSessionStore,
      (state) => selectWorkspaceKeys(state, SERVER_ID),
      workspaceEqualityFns.deep,
    );
    const before = tracked.current;
    expect(before).toEqual(["workspace-a", "workspace-b"]);

    useSessionStore.getState().setWorkspaces(
      SERVER_ID,
      new Map([
        [workspaceB.id, workspaceB],
        [workspaceA.id, workspaceA],
      ]),
    );
    const afterReorder = tracked.current;
    expect(afterReorder).not.toBe(before);
    expect(afterReorder).toEqual(["workspace-b", "workspace-a"]);

    useSessionStore.getState().mergeWorkspaces(SERVER_ID, [{ ...workspaceA, status: "running" }]);
    expect(tracked.current).toBe(afterReorder);

    tracked.stop();
  });
});

describe("selectRecommendedProjectPaths", () => {
  it("updates when an existing workspace project root changes", () => {
    const workspace = createWorkspace({ id: "workspace-a", projectRootPath: "/repo/a" });
    initializeWorkspaces([workspace]);

    useSessionStore
      .getState()
      .mergeWorkspaces(SERVER_ID, [{ ...workspace, projectRootPath: "/repo/b" }]);

    expect(selectRecommendedProjectPaths(useSessionStore.getState(), SERVER_ID)).toEqual([
      "/repo/b",
    ]);
  });

  it("keeps the path list reference under unrelated workspace updates", () => {
    const workspace = createWorkspace({ id: "workspace-a", projectRootPath: "/repo/a" });
    initializeWorkspaces([workspace]);

    const tracked = trackSelector(
      useSessionStore,
      (state) => selectRecommendedProjectPaths(state, SERVER_ID),
      workspaceEqualityFns.deep,
    );
    const before = tracked.current;

    useSessionStore.getState().mergeWorkspaces(SERVER_ID, [{ ...workspace, status: "running" }]);
    expect(tracked.current).toBe(before);

    tracked.stop();
  });
});

describe("selectHasWorkspaces", () => {
  it("stays stable when workspace membership changes without flipping the boolean", () => {
    const workspaceA = createWorkspace({ id: "workspace-a" });
    const workspaceB = createWorkspace({ id: "workspace-b" });
    initializeWorkspaces([workspaceA]);

    const tracked = trackSelector(
      useSessionStore,
      (state) => selectHasWorkspaces(state, SERVER_ID),
      workspaceEqualityFns.identity,
    );
    const before = tracked.current;

    useSessionStore.getState().mergeWorkspaces(SERVER_ID, [workspaceB]);
    expect(tracked.current).toBe(before);

    tracked.stop();
  });
});

it("a prompt changes only its project's structure and output preserves both project identities", () => {
  const a = { ...createWorkspace({ id: "a", projectId: "p" }), createdAt: new Date("2026-01-01") };
  const b = { ...createWorkspace({ id: "b", projectId: "p" }), createdAt: new Date("2026-02-01") };
  const c = { ...createWorkspace({ id: "c", projectId: "q" }), createdAt: new Date("2026-02-01") };
  const projects = new Map([a, c].map((w) => [w.projectId, projectDescriptorFromTestWorkspace(w)]));
  const selectStructure = createWorkspaceStructureSelector([SERVER_ID], "lastPrompt");
  const select = (state: Parameters<typeof selectStructure>[0]) => selectStructure(state).projects;
  const state = (workspaces: WorkspaceDescriptor[]) => ({
    sessions: { [SERVER_ID]: { projects, workspaces: new Map(workspaces.map((w) => [w.id, w])) } },
  });
  const before = select(state([a, b, c]));
  const prompted = { ...a, lastUserMessageAt: new Date("2026-03-01") };
  const after = select(state([prompted, b, c]));
  expect(after.find((p) => p.viewKey === "p")?.workspaceKeys).toEqual([
    `${SERVER_ID}:a`,
    `${SERVER_ID}:b`,
  ]);
  expect(after.find((p) => p.viewKey === "q")).toBe(before.find((p) => p.viewKey === "q"));
  const output = select(state([{ ...prompted, status: "running" }, b, c]));
  expect(output[0]).toBe(after[0]);
  expect(output[1]).toBe(after[1]);
});

it("applies manual order only when requested without mutating the automatic baseline", () => {
  const project = {
    viewKey: "p",
    projectKey: "p",
    projectName: "P",
    projectKind: "git" as const,
    iconWorkingDir: "/repo",
    hosts: [],
    workspaceKeys: ["h:new", "h:b", "h:a"],
  };
  const input = {
    structure: { projects: [project], unownedWorkspaceKeys: [] },
    projectOrder: ["p"],
  };
  expect(
    composeWorkspaceStructure({
      ...input,
      workspaceOrderByProject: { p: ["h:filtered", "h:a", "h:b"] },
    }).projects[0].workspaceKeys,
  ).toEqual(["h:new", "h:a", "h:b"]);
  expect(composeWorkspaceStructure(input).projects[0].workspaceKeys).toEqual([
    "h:new",
    "h:b",
    "h:a",
  ]);
  expect(composeWorkspaceStructure(input).projects).toBe(input.structure.projects);
});

it("applies stored project order while keeping workspace order automatic", () => {
  const projects = ["a", "b"].map((key) => ({
    viewKey: key,
    projectKey: key,
    projectName: key,
    projectKind: "git" as const,
    iconWorkingDir: `/${key}`,
    hosts: [],
    workspaceKeys: [`${key}:new`, `${key}:old`],
  }));
  const [a, b] = projects;
  const structure = { projects, unownedWorkspaceKeys: ["h:scratch"] };

  const result = composeWorkspaceStructure({ structure, projectOrder: ["b", "a"] });

  expect(result.projects).toEqual([b, a]);
  expect(result.unownedWorkspaceKeys).toEqual(["h:scratch"]);
  expect(projects).toEqual([a, b]);
});

describe("workspaces with no project", () => {
  it("lists them apart from projects, and never makes a project of them", () => {
    const owned = createWorkspace({ id: "owned" });
    const scratch = createUnownedWorkspace("scratch");
    const state = {
      sessions: {
        [SERVER_ID]: {
          projects: new Map([[owned.projectId, projectDescriptorFromTestWorkspace(owned)]]),
          workspaces: new Map([
            [owned.id, owned],
            [scratch.id, scratch],
          ]),
        },
        "host-without-projects": {
          projects: new Map<string, ProjectDescriptor>(),
          workspaces: new Map([["other", createUnownedWorkspace("other")]]),
        },
      },
    };

    const structure = selectWorkspaceStructure(state, [SERVER_ID, "host-without-projects"]);

    expect(structure.projects.map((project) => project.workspaceKeys)).toEqual([
      [`${SERVER_ID}:owned`],
    ]);
    expect(structure.unownedWorkspaceKeys).toEqual([
      "host-without-projects:other",
      `${SERVER_ID}:scratch`,
    ]);
  });

  it("keeps their keys when only a project changes, and sidebar order leaves them alone", () => {
    const owned = createWorkspace({ id: "owned" });
    const scratch = createUnownedWorkspace("scratch");
    const projects = new Map([[owned.projectId, projectDescriptorFromTestWorkspace(owned)]]);
    const select = createWorkspaceStructureSelector([SERVER_ID]);
    const state = (workspaces: WorkspaceDescriptor[]) => ({
      sessions: {
        [SERVER_ID]: { projects, workspaces: new Map(workspaces.map((w) => [w.id, w])) },
      },
    });

    const before = select(state([owned, scratch]));
    const after = select(state([{ ...owned, name: "renamed" }, scratch]));

    expect(after.unownedWorkspaceKeys).toBe(before.unownedWorkspaceKeys);
    expect(
      composeWorkspaceStructure({ structure: after, projectOrder: [] }).unownedWorkspaceKeys,
    ).toBe(after.unownedWorkspaceKeys);
  });
});
