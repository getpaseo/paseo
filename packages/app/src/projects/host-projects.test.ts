import { describe, expect, test } from "vitest";
import type { HostProjectListItem } from "./host-project-model";
import {
  canCreateWorkspaceForHostProject,
  getHostProjectId,
  getHostProjectSourceDirectory,
  getWorktreeSupportForHostProject,
  hostProjectFromRoute,
  hostProjectFromWorkspace,
  resolveExactHostProjectCandidate,
  resolveEquivalentHostProjectCandidate,
  resolveInitialWorkspaceProject,
} from "./host-project-model";
import { normalizeWorkspaceDescriptor } from "@/stores/session-store";

function project(): HostProjectListItem {
  return {
    viewKey: "view:acme/app",
    projectKey: "remote:github.com/acme/app",
    projectName: "acme/app",
    projectKind: "git",
    iconWorkingDir: "/repo/a",
    hosts: [
      {
        serverId: "host-a",
        projectId: "prj_a",
        iconWorkingDir: "/repo/a",
        worktreeSupport: "supported" as const,
      },
      {
        serverId: "host-b",
        projectId: "prj_b",
        iconWorkingDir: "/repo/b",
        worktreeSupport: "supported" as const,
      },
    ],
    workspaceKeys: [],
  };
}

describe("host project lookups", () => {
  test("resolves equivalent projects without Array.prototype.toSorted", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
    Reflect.deleteProperty(Array.prototype, "toSorted");
    const first = project();
    first.viewKey = "view:first";
    first.projectName = "First";
    const second = project();
    second.viewKey = "view:second";
    second.projectName = "Second";
    const projects = [second, first];

    try {
      expect(
        resolveEquivalentHostProjectCandidate({
          candidate: first,
          projects,
          serverId: "host-a",
        }),
      ).toBe(first);
      expect(projects).toEqual([second, first]);
    } finally {
      if (descriptor) Reflect.defineProperty(Array.prototype, "toSorted", descriptor);
    }
  });

  test("resolves a remembered placement through a linked group on another host", () => {
    const linkedProject = project();
    linkedProject.viewKey = "local-project-link:app";
    linkedProject.projectKey = null;
    linkedProject.hosts.push({
      serverId: "host-c",
      projectId: "prj_c",
      iconWorkingDir: "/repo/c",
      worktreeSupport: "supported",
    });
    const rememberedProject: HostProjectListItem = {
      ...linkedProject,
      viewKey: JSON.stringify(["host-b", "prj_b"]),
      projectKey: "remote:github.com/acme/app",
      hosts: [linkedProject.hosts[1]!],
    };
    const unrelatedProject: HostProjectListItem = {
      ...project(),
      viewKey: "view:unrelated",
      projectKey: "remote:github.com/acme/other",
      projectName: "Other",
      hosts: [
        {
          serverId: "host-c",
          projectId: "prj_other",
          iconWorkingDir: "/repo/other",
          worktreeSupport: "supported",
        },
      ],
    };

    expect(
      resolveInitialWorkspaceProject({
        routeProject: null,
        lastActiveProject: rememberedProject,
        projects: [unrelatedProject, linkedProject],
        serverId: "host-c",
        allowAllProjects: false,
      }),
    ).toBe(linkedProject);
  });

  test("prefers an exact selected-host placement over a regrouped source placement", () => {
    const selected = project();
    selected.projectKey = null;
    const regrouped = {
      ...project(),
      viewKey: "local-project-link:a-b2",
      projectKey: null,
      hosts: [
        selected.hosts[0]!,
        {
          serverId: "host-b",
          projectId: "prj_b2",
          iconWorkingDir: "/repo/b2",
          worktreeSupport: "supported" as const,
        },
      ],
    };
    const exactPlacement = {
      ...project(),
      viewKey: "view:host-b:prj_b",
      projectKey: null,
      hosts: [selected.hosts[1]!],
    };

    expect(
      resolveExactHostProjectCandidate({
        candidate: selected,
        projects: [regrouped, exactPlacement],
        serverId: "host-b",
      }),
    ).toBe(exactPlacement);
  });

  test("returns host-local ids and roots without falling back to the grouping key", () => {
    expect(getHostProjectId(project(), "host-b")).toBe("prj_b");
    expect(getHostProjectSourceDirectory(project(), "host-b")).toBe("/repo/b");
    expect(getHostProjectId(project(), "missing")).toBeNull();
  });

  test("checks workspace creation against the selected host placement", () => {
    expect(
      canCreateWorkspaceForHostProject({
        project: project(),
        serverId: "host-b",
        allowAllProjects: false,
      }),
    ).toBe(true);
  });

  test("checks worktree capability against the selected host placement", () => {
    const groupedProject = project();
    groupedProject.hosts[1] = {
      ...groupedProject.hosts[1]!,
      worktreeSupport: "unsupported" as const,
    };

    expect(getWorktreeSupportForHostProject({ project: groupedProject, serverId: "host-a" })).toBe(
      "supported",
    );
    expect(getWorktreeSupportForHostProject({ project: groupedProject, serverId: "host-b" })).toBe(
      "unsupported",
    );
    expect(getWorktreeSupportForHostProject({ project: groupedProject, serverId: "missing" })).toBe(
      "unknown",
    );
  });

  test("marks route placeholder worktree support as unknown", () => {
    const routeProject = hostProjectFromRoute({
      serverId: "host-a",
      projectId: "prj_a",
      displayName: "App",
      sourceDirectory: "/repo/a",
    });
    expect(routeProject).not.toBeNull();
    expect(routeProject!.projectKind).toBe("unknown");
    expect(getWorktreeSupportForHostProject({ project: routeProject!, serverId: "host-a" })).toBe(
      "unknown",
    );
  });

  test("builds an unhydrated route project around the routed project id", () => {
    expect(
      hostProjectFromRoute({
        serverId: "host-a",
        projectId: "prj_a",
        displayName: "App",
        sourceDirectory: "/repo/a",
      }),
    ).toMatchObject({
      projectKey: null,
      hosts: [{ serverId: "host-a", projectId: "prj_a" }],
    });
  });

  test.each([
    { label: "an allocated ID", projectId: "prj_a", directory: "/repo/app" },
    {
      label: "a legacy ID with trailing whitespace",
      projectId: "remote:github.com/acme/app#subdir:web ",
      directory: "/repo/app/web ",
    },
  ])("preserves the remembered placement for $label", ({ projectId, directory }) => {
    const serverId = "host-a";
    const workspace = normalizeWorkspaceDescriptor({
      id: "workspace-a",
      projectId,
      projectDisplayName: "App",
      projectRootPath: directory,
      workspaceDirectory: directory,
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      archivingAt: null,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      diffStat: null,
      scripts: [],
      project: {
        projectKey: "remote:github.com/acme/app",
        projectName: "App",
        checkout: {
          cwd: directory,
          isGit: true,
          currentBranch: "main",
          remoteUrl: "https://github.com/acme/app.git",
          worktreeRoot: "/repo/app",
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
        },
      },
    });

    const projected = project();
    projected.hosts[0] = { ...projected.hosts[0]!, projectId, iconWorkingDir: directory };
    const projects = [projected];
    const lastActiveProject = hostProjectFromWorkspace({ serverId, workspace, projects });
    expect(lastActiveProject).toMatchObject({
      viewKey: projected.viewKey,
      projectKey: projected.projectKey,
      hosts: [projected.hosts[0]],
    });
    const selectedProject = resolveInitialWorkspaceProject({
      routeProject: null,
      lastActiveProject,
      projects,
      serverId,
      allowAllProjects: false,
    });
    expect(selectedProject).toBe(projected);
    expect(getHostProjectSourceDirectory(selectedProject!, serverId)).toBe(directory);

    expect(hostProjectFromWorkspace({ serverId, workspace, projects: [] })).toMatchObject({
      viewKey: JSON.stringify([serverId, projectId]),
      projectKey: null,
      hosts: [{ serverId, projectId, iconWorkingDir: directory }],
    });
  });
});
