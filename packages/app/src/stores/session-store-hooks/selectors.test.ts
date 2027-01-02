import { afterEach, describe, expect, it } from "vitest";
import { createProjectViewKey } from "@/projects/workspace-structure";
import {
  buildSidebarWorkspacePlacementModel,
  computeSidebarOrderUpdates,
} from "@/hooks/sidebar-workspaces-view-model";

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  composeWorkspaceStructure,
  createWorkspaceStructureSelector,
  getHostCatalogSelector,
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

function selectWorkspaceStructureProjects(
  state: Parameters<typeof selectWorkspaceStructure>[0],
  serverIds: readonly string[],
) {
  return selectWorkspaceStructure(state, serverIds).projects;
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
  it("reuses the host catalog across mounts and invalidates it when projects change", () => {
    const workspace = createWorkspace({ id: "workspace-a" });
    const workspaces = new Map([[workspace.id, workspace]]);
    const project = projectDescriptorFromTestWorkspace(workspace);
    const projects = new Map([[workspace.projectId, project]]);
    const before = getHostCatalogSelector([SERVER_ID])({
      sessions: { [SERVER_ID]: { workspaces, projects } },
    });

    const reopened = getHostCatalogSelector([SERVER_ID]);
    expect(reopened({ sessions: { [SERVER_ID]: { workspaces, projects } } })).toBe(before);
    const renamed = new Map([[workspace.projectId, { ...project, projectDisplayName: "Renamed" }]]);
    expect(
      reopened({ sessions: { [SERVER_ID]: { workspaces, projects: renamed } } }).projects[0]
        ?.projectName,
    ).toBe("Renamed");
    expect(
      getHostCatalogSelector(["other-server"])({
        sessions: { [SERVER_ID]: { workspaces, projects } },
      }),
    ).toEqual({ projects: [], unownedWorkspaceKeys: [] });
  });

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

it("keeps project position and manual workspace order when a project switches between shared and placement keys", () => {
  const sharedKey = "remote:github.com/acme/app";
  const appPlacementKey = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_app",
  });
  const worktreePlacementKey = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_worktree",
  });
  const splitStructure = {
    projects: [
      {
        viewKey: "remote:github.com/acme/docs",
        projectKey: "remote:github.com/acme/docs",
        projectName: "docs",
        projectKind: "git" as const,
        iconWorkingDir: "/work/docs",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_docs",
            iconWorkingDir: "/work/docs",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: ["host-a:docs-1"],
      },
      {
        viewKey: appPlacementKey,
        projectKey: sharedKey,
        projectName: "zeta-app",
        projectKind: "git" as const,
        iconWorkingDir: "/work/zeta-app",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_app",
            iconWorkingDir: "/work/zeta-app",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: ["host-a:ws-1", "host-a:ws-2"],
      },
      {
        viewKey: worktreePlacementKey,
        projectKey: sharedKey,
        projectName: "zeta-app-review",
        projectKind: "git" as const,
        iconWorkingDir: "/work/zeta-app-review",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_worktree",
            iconWorkingDir: "/work/zeta-app-review",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: ["host-a:ws-wt"],
      },
    ],
    unownedWorkspaceKeys: [],
  };

  const composed = composeWorkspaceStructure({
    structure: splitStructure,
    projectOrder: [sharedKey, "remote:github.com/acme/docs"],
    workspaceOrderByProject: { [sharedKey]: ["host-a:ws-2", "host-a:ws-1"] },
  });

  expect(composed.projects.map((project) => project.viewKey)).toEqual([
    appPlacementKey,
    worktreePlacementKey,
    "remote:github.com/acme/docs",
  ]);
  expect(composed.projects[0]?.workspaceKeys).toEqual(["host-a:ws-2", "host-a:ws-1"]);
  expect(composed.projects[1]?.workspaceKeys).toEqual(["host-a:ws-wt"]);

  const mergedStructure = {
    projects: [
      splitStructure.projects[0]!,
      {
        ...splitStructure.projects[1]!,
        viewKey: sharedKey,
        hosts: [
          ...splitStructure.projects[1]!.hosts,
          {
            serverId: "host-b",
            projectId: "prj_remote",
            iconWorkingDir: "/srv/zeta-app",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: ["host-a:ws-1", "host-a:ws-2", "host-b:ws-r1", "host-b:ws-r2"],
      },
    ],
    unownedWorkspaceKeys: [],
  };
  const recomposed = composeWorkspaceStructure({
    structure: mergedStructure,
    projectOrder: [appPlacementKey, "remote:github.com/acme/docs"],
    workspaceOrderByProject: {
      [sharedKey]: ["host-b:ws-r2", "host-b:ws-r1"],
      [appPlacementKey]: ["host-a:ws-2", "host-a:ws-1"],
    },
  });
  expect(recomposed.projects.map((project) => project.viewKey)).toEqual([
    sharedKey,
    "remote:github.com/acme/docs",
  ]);
  expect(recomposed.projects[0]?.workspaceKeys).toEqual([
    "host-b:ws-r2",
    "host-b:ws-r1",
    "host-a:ws-2",
    "host-a:ws-1",
  ]);
});

it("matches composed manual workspace order before and after persistence when a new workspace appears during a split", () => {
  const sharedKey = "remote:github.com/acme/app";
  const appPlacementKey = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_app",
  });
  const worktreePlacementKey = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_worktree",
  });
  const structure = {
    projects: [
      {
        viewKey: appPlacementKey,
        projectKey: sharedKey,
        projectName: "app",
        projectKind: "git" as const,
        iconWorkingDir: "/work/app",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_app",
            iconWorkingDir: "/work/app",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: ["host-a:a", "host-a:b", "host-a:z"],
      },
      {
        viewKey: worktreePlacementKey,
        projectKey: sharedKey,
        projectName: "app-review",
        projectKind: "git" as const,
        iconWorkingDir: "/work/app-review",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_worktree",
            iconWorkingDir: "/work/app-review",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: ["host-a:wt"],
      },
    ],
    unownedWorkspaceKeys: [],
  };
  let projectOrder = [sharedKey];
  const workspaceOrderByProject: Record<string, string[]> = {
    [sharedKey]: ["host-a:b", "host-a:a"],
  };

  const beforePersist = composeWorkspaceStructure({
    structure,
    projectOrder,
    workspaceOrderByProject,
  });

  const { projects } = buildSidebarWorkspacePlacementModel({
    projects: structure.projects,
    unownedWorkspaceKeys: structure.unownedWorkspaceKeys,
    serverIds: ["host-a"],
  });
  const updates = computeSidebarOrderUpdates({
    projects,
    persistedProjectOrder: projectOrder,
    getWorkspaceOrder: (viewKey) => workspaceOrderByProject[viewKey] ?? [],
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
    workspaceOrderByProject,
  });

  expect(beforePersist.projects.map((project) => project.viewKey)).toEqual([
    appPlacementKey,
    worktreePlacementKey,
  ]);
  expect(afterPersist.projects.map((project) => project.viewKey)).toEqual(
    beforePersist.projects.map((project) => project.viewKey),
  );
  expect(beforePersist.projects[0]?.workspaceKeys).toEqual(["host-a:z", "host-a:b", "host-a:a"]);
  expect(afterPersist.projects[0]?.workspaceKeys).toEqual(beforePersist.projects[0]?.workspaceKeys);
});

it("matches composed project order on the first frame when an unseen project appears alongside a split", () => {
  const sharedKey = "remote:github.com/acme/app";
  const docsKey = "remote:github.com/acme/docs";
  const alphaKey = "remote:github.com/acme/alpha";
  const appPlacementKey = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_app",
  });
  const worktreePlacementKey = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_worktree",
  });
  const structure = {
    projects: [
      {
        viewKey: alphaKey,
        projectKey: alphaKey,
        projectName: "alpha",
        projectKind: "git" as const,
        iconWorkingDir: "/work/alpha",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_alpha",
            iconWorkingDir: "/work/alpha",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: [],
      },
      {
        viewKey: docsKey,
        projectKey: docsKey,
        projectName: "docs",
        projectKind: "git" as const,
        iconWorkingDir: "/work/docs",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_docs",
            iconWorkingDir: "/work/docs",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: [],
      },
      {
        viewKey: appPlacementKey,
        projectKey: sharedKey,
        projectName: "zeta-app",
        projectKind: "git" as const,
        iconWorkingDir: "/work/zeta-app",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_app",
            iconWorkingDir: "/work/zeta-app",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: [],
      },
      {
        viewKey: worktreePlacementKey,
        projectKey: sharedKey,
        projectName: "zeta-app-review",
        projectKind: "git" as const,
        iconWorkingDir: "/work/zeta-app-review",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_worktree",
            iconWorkingDir: "/work/zeta-app-review",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: [],
      },
    ],
    unownedWorkspaceKeys: [],
  };

  let projectOrder = [sharedKey, docsKey];
  const beforePersist = composeWorkspaceStructure({ structure, projectOrder });

  const { projects } = buildSidebarWorkspacePlacementModel({
    projects: structure.projects,
    unownedWorkspaceKeys: structure.unownedWorkspaceKeys,
    serverIds: ["host-a"],
  });
  const updates = computeSidebarOrderUpdates({
    projects,
    persistedProjectOrder: projectOrder,
  });
  if (updates.projectOrder) {
    projectOrder = updates.projectOrder;
  }

  const afterPersist = composeWorkspaceStructure({ structure, projectOrder });
  expect(beforePersist.projects.map((project) => project.viewKey)).toEqual([
    appPlacementKey,
    worktreePlacementKey,
    docsKey,
    alphaKey,
  ]);
  expect(afterPersist.projects.map((project) => project.viewKey)).toEqual(
    beforePersist.projects.map((project) => project.viewKey),
  );
});

it("does not inherit saved order for a null-projectKey project whose placement key collides", () => {
  const collidingKey = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_b",
  });
  const collisionViewKey = JSON.stringify(["placement", "host-a", "prj_b", 0]);
  const structure = {
    projects: [
      {
        viewKey: "remote:github.com/acme/docs",
        projectKey: "remote:github.com/acme/docs",
        projectName: "docs",
        projectKind: "git" as const,
        iconWorkingDir: "/work/docs",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_docs",
            iconWorkingDir: "/work/docs",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: [],
      },
      {
        viewKey: collidingKey,
        projectKey: collidingKey,
        projectName: "zeta-a",
        projectKind: "git" as const,
        iconWorkingDir: "/work/zeta-a",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_a",
            iconWorkingDir: "/work/zeta-a",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaceKeys: ["host-a:ws-a1", "host-a:ws-a2"],
      },
      {
        viewKey: collisionViewKey,
        projectKey: null,
        projectName: "zeta-b",
        projectKind: "non_git" as const,
        iconWorkingDir: "/work/zeta-b",
        hosts: [
          {
            serverId: "host-a",
            projectId: "prj_b",
            iconWorkingDir: "/work/zeta-b",
            worktreeSupport: "unsupported" as const,
          },
        ],
        workspaceKeys: ["host-a:ws-b1"],
      },
    ],
    unownedWorkspaceKeys: [],
  };

  const composed = composeWorkspaceStructure({
    structure,
    projectOrder: [collidingKey, "remote:github.com/acme/docs"],
    workspaceOrderByProject: { [collidingKey]: ["host-a:ws-a2", "host-a:ws-a1"] },
  });

  expect(composed.projects.map((project) => project.viewKey)).toEqual([
    collidingKey,
    "remote:github.com/acme/docs",
    collisionViewKey,
  ]);
  expect(composed.projects[0]?.workspaceKeys).toEqual(["host-a:ws-a2", "host-a:ws-a1"]);
  expect(composed.projects[2]?.workspaceKeys).toEqual(["host-a:ws-b1"]);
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
it.skipIf(process.env.PASEO_BENCH_HOST_CATALOG !== "1")(
  "measures reopening the same 100,000-project host catalog",
  () => {
    const workspaces = new Map<string, WorkspaceDescriptor>();
    const projects = new Map<string, ProjectDescriptor>();
    for (let index = 0; index < 100_000; index++) {
      const id = `project-${index}`;
      const workspace = createWorkspace({ id, projectId: id, projectDisplayName: id });
      workspaces.set(id, workspace);
      projects.set(id, projectDescriptorFromTestWorkspace(workspace));
    }
    const state = { sessions: { [SERVER_ID]: { workspaces, projects } } };
    const warmed = getHostCatalogSelector([SERVER_ID])(state);
    const rebuild: number[] = [];
    const reuse: number[] = [];
    for (let sample = 0; sample < 12; sample++) {
      let start = performance.now();
      const fresh = createWorkspaceStructureSelector([SERVER_ID])(state);
      rebuild.push(performance.now() - start);
      start = performance.now();
      const reopened = getHostCatalogSelector([SERVER_ID])(state);
      reuse.push(performance.now() - start);
      expect(fresh.projects.length).toBe(warmed.projects.length);
      expect(reopened).toBe(warmed);
    }
    for (const [path, samples] of Object.entries({ rebuild, reuse })) {
      samples.sort((a, b) => a - b);
      const medianMs = (samples[5] + samples[6]) / 2;
      process.stdout.write(JSON.stringify({ path, medianMs }) + "\n");
    }
  },
  30_000,
);
