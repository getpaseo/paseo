import { expect, test, vi } from "vitest";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import { readWorkspaceSwitcherCandidates } from "./snapshot";

const runtime = vi.hoisted(() => ({
  sessions: {} as Record<
    string,
    { workspaces: Map<string, WorkspaceDescriptor>; projects: Map<string, ProjectDescriptor> }
  >,
}));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getHosts: () => [{ serverId: "host", label: "Local" }],
    getSnapshot: () => ({ connectionStatus: "online" }),
  }),
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: { getState: () => ({ sessions: runtime.sessions }) },
}));

test("reuses candidates until a workspace or project map changes", () => {
  const project: ProjectDescriptor = {
    projectId: "project",
    projectKey: "project",
    projectDisplayName: "Project",
    projectCustomName: null,
    projectRootPath: "/project",
    projectKind: "git",
  };
  const workspace: WorkspaceDescriptor = {
    id: "workspace",
    projectId: "project",
    projectDisplayName: "Project",
    projectCustomName: null,
    projectRootPath: "/project",
    workspaceDirectory: "/project",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "Workspace",
    status: "done",
    createdAt: null,
    statusEnteredAt: null,
    lastUserMessageAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
  const workspaces = new Map([[workspace.id, workspace]]);
  runtime.sessions = {
    host: { workspaces, projects: new Map([[project.projectId, project]]) },
  };
  const read = () => readWorkspaceSwitcherCandidates({ mru: [], currentWorkspace: null });
  const [initial] = read();
  expect(initial?.projectName).toBe("Project");
  expect(read()[0]).toBe(initial);

  runtime.sessions.host!.projects = new Map([
    [project.projectId, { ...project, projectDisplayName: "Renamed" }],
  ]);
  expect(read()[0]?.projectName).toBe("Renamed");

  runtime.sessions.host!.workspaces = new Map([[workspace.id, { ...workspace, background: true }]]);
  expect(read()).toEqual([]);
});
