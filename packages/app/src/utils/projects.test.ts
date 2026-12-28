import { describe, expect, test } from "vitest";
import { buildWorkspaceStructure, createProjectViewKey } from "@/projects/workspace-structure";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import { buildProjects, getProjectSummaryForHostProject } from "./projects";

function descriptor(
  id: string,
  key: string,
  root: string,
  iconRevision?: string,
): ProjectDescriptor {
  return {
    projectId: id,
    projectKey: key,
    projectDisplayName: "acme/app",
    projectCustomName: null,
    projectIconRevision: iconRevision,
    projectRootPath: root,
    projectKind: "git",
  };
}

function workspace(id: string, projectId: string, root: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId,
    projectDisplayName: "acme/app",
    projectCustomName: null,
    projectRootPath: root,
    workspaceDirectory: root,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

describe("buildProjects", () => {
  test("uses the same verified cross-host link as the sidebar on hydrated hosts", () => {
    const members = ["a", "b"].map((serverId) => ({ serverId, projectId: `prj-${serverId}` }));
    const hosts = members.map(({ serverId, projectId }) => {
      const root = `/${serverId}/app`;
      const projectKey = `host:${serverId}`;
      const checkout = workspace(`ws-${serverId}`, projectId, root);
      checkout.gitRuntime = { remoteUrl: "https://github.com/acme/app.git" };
      checkout.project = {
        projectKey,
        projectName: "acme/app",
        checkout: {
          cwd: root,
          isGit: true,
          currentBranch: "main",
          remoteUrl: null,
          worktreeRoot: root,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
        },
      };
      return {
        serverId,
        serverName: serverId,
        isOnline: true,
        projects: [descriptor(projectId, projectKey, root)],
        workspaces: [checkout],
      };
    });
    const links = {
      localProjectLinks: [
        { id: "saved", members, identity: { repository: "github.com/acme/app", subdirectory: "" } },
      ],
      hydratedProjectLinkServerIds: ["a", "b"],
    };
    const sidebar = buildWorkspaceStructure({ sessions: hosts, ...links });
    expect(sidebar.projects).toHaveLength(1);
    expect(buildProjects({ hosts, ...links }).projects).toMatchObject([
      { viewKey: sidebar.projects[0]?.viewKey, hosts: members, totalWorkspaceCount: 2 },
    ]);
  });

  test("keeps workspaces in input order per host when project IDs repeat across hosts", () => {
    const { projects } = buildProjects({
      hosts: ["a", "b"].map((serverId) => ({
        serverId,
        serverName: serverId,
        isOnline: true,
        projects: [descriptor("shared", "remote:github.com/acme/app", `/${serverId}`)],
        workspaces: [
          workspace(`${serverId}-z`, "shared", `/${serverId}`),
          workspace(`${serverId}-a`, "shared", `/${serverId}`),
        ],
      })),
    });

    expect(projects).toMatchObject([
      {
        hosts: [
          { serverId: "a", workspaces: [{ id: "a-z" }, { id: "a-a" }] },
          { serverId: "b", workspaces: [{ id: "b-z" }, { id: "b-a" }] },
        ],
      },
    ]);
  });

  test("uses the grouped project list while retaining each host project id", () => {
    const key = "remote:github.com/acme/app";
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", key, "/a/app", "revision-a")],
          workspaces: [workspace("ws-a", "prj_a", "/a/app")],
        },
        {
          serverId: "host-b",
          serverName: "Host B",
          isOnline: false,
          projects: [descriptor("prj_b", key, "/b/app", "revision-b")],
          workspaces: [workspace("ws-b", "prj_b", "/b/app")],
        },
      ],
    });

    expect(result.projects).toEqual([
      expect.objectContaining({
        viewKey: createProjectViewKey({ kind: "equivalence", projectKey: key }),
        hostCount: 2,
        onlineHostCount: 1,
        totalWorkspaceCount: 2,
        hosts: [
          expect.objectContaining({
            serverId: "host-a",
            projectId: "prj_a",
            iconRevision: "revision-a",
          }),
          expect.objectContaining({
            serverId: "host-b",
            projectId: "prj_b",
            iconRevision: "revision-b",
          }),
        ],
      }),
    ]);
  });

  test("includes a project with no workspaces", () => {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "local-a", "/a/app")],
          workspaces: [],
        },
      ],
    });

    expect(result.projects[0]).toMatchObject({
      totalWorkspaceCount: 0,
      hosts: [{ projectId: "prj_a", repoRoot: "/a/app" }],
    });
  });

  test("keeps a new project's own root when it has not created a workspace", () => {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "local-a", "/a/new-project")],
          workspaces: [],
        },
      ],
    });

    expect(result.projects[0]?.hosts[0]?.repoRoot).toBe("/a/new-project");
  });

  test("looks up a grouped project by host-local identity", () => {
    const project = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "shared", "/a/app")],
          workspaces: [],
        },
      ],
    }).projects[0];

    expect(getProjectSummaryForHostProject(project ? [project] : [], "host-a", "prj_a")).toBe(
      project,
    );
  });

  test("lists workspaces with no project on their host, apart from every project", () => {
    const scratch: WorkspaceDescriptor = {
      ...workspace("ws-scratch", "prj_a", "/home/me/.paseo/workspaces/ws-scratch"),
      projectId: null,
      projectDisplayName: null,
      projectCustomName: null,
      projectRootPath: null,
      projectKind: null,
      workspaceKind: "directory",
      name: "scratch",
    };
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "local-a", "/a/app")],
          workspaces: [workspace("ws-a", "prj_a", "/a/app"), scratch],
        },
      ],
    });

    expect(result.projects.map((project) => project.totalWorkspaceCount)).toEqual([1]);
    expect(result.unownedWorkspaces).toEqual([
      {
        serverId: "host-a",
        serverName: "Host A",
        workspace: expect.objectContaining({ id: "ws-scratch", name: "scratch" }),
      },
    ]);
  });
});

describe("workspace change request number", () => {
  function summarize(overrides: Partial<WorkspaceDescriptor>) {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "shared", "/a/app")],
          workspaces: [{ ...workspace("ws-a", "prj_a", "/a/app"), ...overrides }],
        },
      ],
    });
    return result.projects[0]?.hosts[0]?.workspaces[0]?.changeRequestNumber;
  }

  const pullRequest = {
    url: "https://github.com/acme/app/pull/42",
    title: "Refactor payments",
    state: "open",
    baseRefName: "main",
    headRefName: "feature/checkout",
    isMerged: false,
  };

  test("prefers the number the daemon sent over parsing the url", () => {
    expect(
      summarize({
        // The url says 999, the authoritative field says 42 — the field wins.
        githubRuntime: {
          pullRequest: { ...pullRequest, number: 42, url: "https://example.test/pull/999" },
        },
        forge: "github",
      }),
    ).toBe(42);
  });

  test("falls back to the url when the daemon omits the number", () => {
    expect(summarize({ githubRuntime: { pullRequest }, forge: "github" })).toBe(42);
  });

  test("parses a gitlab merge request url", () => {
    expect(
      summarize({
        githubRuntime: {
          pullRequest: { ...pullRequest, url: "https://gitlab.com/acme/app/-/merge_requests/7" },
        },
        forge: "gitlab",
      }),
    ).toBe(7);
  });

  test("resolves the number when an old daemon omits the forge", () => {
    expect(summarize({ githubRuntime: { pullRequest: { ...pullRequest, number: 42 } } })).toBe(42);
  });

  test("is null when the workspace has no pull request", () => {
    expect(summarize({})).toBeNull();
    expect(summarize({ githubRuntime: { pullRequest: null } })).toBeNull();
  });

  test("is null when the number is absent and the url is unparseable", () => {
    expect(
      summarize({
        githubRuntime: { pullRequest: { ...pullRequest, url: "not-a-url" } },
        forge: "github",
      }),
    ).toBeNull();
  });
});

describe("workspace branch summary", () => {
  function summarizeBranch(overrides: Partial<WorkspaceDescriptor>) {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "shared", "/a/app")],
          workspaces: [{ ...workspace("ws-a", "prj_a", "/a/app"), ...overrides }],
        },
      ],
    });
    return result.projects[0]?.hosts[0]?.workspaces[0]?.currentBranch;
  }

  test("falls back to persisted workspace.branch when live gitRuntime is absent", () => {
    expect(summarizeBranch({ branch: " feat/cold-start ", gitRuntime: undefined })).toBe(
      "feat/cold-start",
    );
  });

  test("prefers live gitRuntime.currentBranch and respects detached HEAD", () => {
    expect(
      summarizeBranch({
        branch: "feat/old",
        gitRuntime: { currentBranch: "feat/live" },
      }),
    ).toBe("feat/live");
    expect(
      summarizeBranch({
        branch: "feat/old",
        gitRuntime: { currentBranch: null },
      }),
    ).toBeNull();
    expect(
      summarizeBranch({
        branch: "feat/old",
        gitRuntime: { currentBranch: "HEAD" },
      }),
    ).toBeNull();
  });
});
