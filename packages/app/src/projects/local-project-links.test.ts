import { describe, expect, test } from "vitest";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import {
  buildProjectLinkGroupingOverrides,
  buildProjectLinkPlacements,
  buildProjectLinkSuggestions,
  deriveProjectGitIdentity,
  projectLinkPlacementKey,
  resolveProjectGitIdentity,
  sameLocalProjectLinkIdentity,
} from "./local-project-links";
import { linkLocalProjects, unlinkLocalProject } from "./local-project-links-store";
import { buildWorkspaceStructure } from "./workspace-structure";

function project(input: {
  id: string;
  key?: string | null;
  root: string;
  name?: string;
}): ProjectDescriptor {
  return {
    projectId: input.id,
    projectKey: input.key ?? null,
    projectDisplayName: input.name ?? "acme/app",
    projectCustomName: null,
    projectRootPath: input.root,
    projectKind: "git",
  };
}

function workspace(input: {
  id: string;
  projectId: string;
  projectRoot: string;
  workspaceDirectory?: string;
  workspaceKind?: WorkspaceDescriptor["workspaceKind"];
  isPaseoOwnedWorktree?: boolean;
  worktreeRoot: string;
  mainRepoRoot?: string;
  remote: string;
}): WorkspaceDescriptor {
  const workspaceDirectory = input.workspaceDirectory ?? input.projectRoot;
  const isPaseoOwnedWorktree = input.isPaseoOwnedWorktree ?? Boolean(input.mainRepoRoot);
  const checkout =
    isPaseoOwnedWorktree && input.mainRepoRoot
      ? {
          cwd: workspaceDirectory,
          isGit: true as const,
          currentBranch: "main",
          remoteUrl: null,
          worktreeRoot: input.worktreeRoot,
          isPaseoOwnedWorktree: true as const,
          mainRepoRoot: input.mainRepoRoot,
        }
      : {
          cwd: workspaceDirectory,
          isGit: true as const,
          currentBranch: "main",
          remoteUrl: null,
          worktreeRoot: input.worktreeRoot,
          isPaseoOwnedWorktree: false as const,
          mainRepoRoot: input.mainRepoRoot ?? null,
        };

  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: "acme/app",
    projectCustomName: null,
    projectRootPath: input.projectRoot,
    workspaceDirectory,
    projectKind: "git",
    workspaceKind: input.workspaceKind ?? "local_checkout",
    name: "main",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    gitRuntime: { remoteUrl: input.remote },
    project: {
      projectKey: "legacy-key",
      projectName: "acme/app",
      checkout,
    },
  };
}

function hosts() {
  const projectA = project({ id: "prj-a", key: "legacy-a", root: "/repos/app/packages/web" });
  const projectB = project({ id: "prj-b", key: "legacy-b", root: "/work/app/packages/web" });
  return [
    {
      serverId: "host-a",
      serverName: "Desktop",
      projects: [projectA],
      workspaces: [
        workspace({
          id: "ws-a",
          projectId: projectA.projectId,
          projectRoot: projectA.projectRootPath,
          worktreeRoot: "/repos/app",
          remote: "ssh://git@ssh.github.com:443/Acme/App.git",
        }),
      ],
    },
    {
      serverId: "host-b",
      serverName: "Laptop",
      projects: [projectB],
      workspaces: [
        workspace({
          id: "ws-b",
          projectId: projectB.projectId,
          projectRoot: projectB.projectRootPath,
          worktreeRoot: "/work/app",
          remote: "https://github.com/acme/app.git",
        }),
      ],
    },
  ];
}

test("sorts placement names without numeric ordering and breaks ties by IDs", () => {
  const placements = buildProjectLinkPlacements({
    hosts: [
      {
        serverId: "host-0",
        serverName: "Host 2",
        projects: [project({ id: "other", root: "/other" })],
        workspaces: [],
      },
      {
        serverId: "host-2",
        serverName: "Host 10",
        projects: [project({ id: "alpha", name: "Alpha", root: "/alpha" })],
        workspaces: [],
      },
      {
        serverId: "host-10",
        serverName: "hóst 10",
        projects: [
          project({ id: "project-1", name: "Project 2", root: "/one" }),
          project({ id: "project-2", name: "Project 10", root: "/two" }),
          project({ id: "project-10", name: "próject 10", root: "/ten" }),
        ],
        workspaces: [],
      },
    ],
  });

  expect(placements.map(({ projectId }) => projectId)).toEqual([
    "project-10",
    "project-2",
    "project-1",
    "alpha",
    "other",
  ]);
});

test("verifies only saved placements when rebuilding the sidebar structure", () => {
  const [desktop, laptop] = hosts();
  const unrelated = Array.from({ length: 40 }, (_, index) => {
    const root = `/repos/unrelated-${index}`;
    return project({ id: `prj-unrelated-${index}`, root });
  });
  const unrelatedProject = unrelated[0]!;
  let ownershipReads = 0;
  const unrelatedWorkspace = workspace({
    id: "ws-unrelated",
    projectId: unrelatedProject.projectId,
    projectRoot: unrelatedProject.projectRootPath,
    worktreeRoot: unrelatedProject.projectRootPath,
    remote: "https://github.com/acme/unrelated.git",
  });
  Object.defineProperties(unrelatedWorkspace, {
    projectId: {
      get() {
        ownershipReads++;
        return unrelatedProject.projectId;
      },
    },
    gitRuntime: {
      get() {
        throw new Error("Unrelated Git facts should not be read by sidebar grouping");
      },
    },
  });

  const { projects } = buildWorkspaceStructure({
    sessions: [
      {
        serverId: desktop!.serverId,
        projects: [...desktop!.projects, ...unrelated],
        workspaces: [...desktop!.workspaces, unrelatedWorkspace],
      },
      laptop!,
    ],
    localProjectLinks: [
      {
        id: "saved-link",
        members: [
          { serverId: desktop!.serverId, projectId: "prj-a" },
          { serverId: laptop!.serverId, projectId: "prj-b" },
        ],
        identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
      },
    ],
  });

  expect(projects).toHaveLength(41);
  expect(projects.find((entry) => entry.hosts.length === 2)?.workspaceKeys).toEqual([
    "host-a:ws-a",
    "host-b:ws-b",
  ]);
  expect(ownershipReads).toBeLessThanOrEqual(3);
});

function suggestionIncludesExistingLinkMembers(suggestion: {
  placements: Array<{ serverId: string }>;
}): boolean {
  const serverIds = new Set<string>();
  for (const placement of suggestion.placements) serverIds.add(placement.serverId);
  return serverIds.has("host-a") && serverIds.has("host-b");
}

describe("local project links", () => {
  test("normalizes a Git remote and derives the selected project subdirectory", () => {
    expect(
      deriveProjectGitIdentity({
        projectRootPath: "/repos/app/packages/web",
        worktreeRoot: "/repos/app",
        remoteUrl: "git@github.com:Acme/App.git",
      }),
    ).toEqual({
      repository: "github.com/acme/app",
      remoteDisplay: "github.com/acme/app",
      subdirectory: "packages/web",
    });
  });

  test("canonicalizes GitHub's SSH alias and transport port to the HTTPS repository", () => {
    expect(
      deriveProjectGitIdentity({
        projectRootPath: "/repos/app",
        worktreeRoot: "/repos/app",
        remoteUrl: "ssh://git@ssh.github.com:443/Acme/App.git",
      }),
    ).toEqual({
      repository: "github.com/acme/app",
      remoteDisplay: "ssh.github.com:443/acme/app",
      subdirectory: "",
    });
  });

  test("does not verify a home-relative SSH path as an absolute repository", () => {
    const identity = (remoteUrl: string) =>
      deriveProjectGitIdentity({
        projectRootPath: "/repos/app",
        worktreeRoot: "/repos/app",
        remoteUrl,
      });
    const absolute = identity("ssh://git@git.example.test/repos/app.git");
    expect(absolute?.repository).toBe("git.example.test/repos/app");
    expect(identity("git@git.example.test:/repos/app.git")).toEqual(absolute);
    expect(identity("git@git.example.test:repos/app.git")).toBeNull();
  });

  test("preserves distinct self-hosted SSH and HTTPS origin ports", () => {
    const sshPort2222 = deriveProjectGitIdentity({
      projectRootPath: "/repos/app",
      worktreeRoot: "/repos/app",
      remoteUrl: "ssh://git@git.example.test:2222/team/app.git",
    });
    const sshPort3333 = deriveProjectGitIdentity({
      projectRootPath: "/repos/app",
      worktreeRoot: "/repos/app",
      remoteUrl: "ssh://git@git.example.test:3333/team/app.git",
    });
    expect(sshPort2222).toMatchObject({
      repository: "git.example.test:2222/team/app",
      remoteDisplay: "git.example.test:2222/team/app",
    });
    expect(sshPort3333).toMatchObject({
      repository: "git.example.test:3333/team/app",
      remoteDisplay: "git.example.test:3333/team/app",
    });
    expect(sameLocalProjectLinkIdentity(sshPort2222!, sshPort3333!)).toBe(false);
    expect(
      deriveProjectGitIdentity({
        projectRootPath: "/repos/app",
        worktreeRoot: "/repos/app",
        remoteUrl: "https://git.example.test:60443/team/app.git",
      }),
    ).toMatchObject({
      repository: "git.example.test:60443/team/app",
      remoteDisplay: "git.example.test:60443/team/app",
    });
  });

  test("uses case-insensitive Windows ancestry checks while preserving subdirectory casing", () => {
    expect(
      deriveProjectGitIdentity({
        projectRootPath: "C:\\Repos\\App\\Packages\\Web",
        worktreeRoot: "c:/repos/app",
        remoteUrl: "https://git.example.test/team/app.git",
      }),
    ).toMatchObject({
      repository: "git.example.test/team/app",
      subdirectory: "Packages/Web",
    });
  });

  test("keeps literal backslashes distinct from separators in POSIX subdirectories", () => {
    const literalBackslash = deriveProjectGitIdentity({
      projectRootPath: "/repos/app/foo\\bar",
      worktreeRoot: "/repos/app",
      remoteUrl: "https://git.example.test/team/app.git",
    });
    const directorySeparator = deriveProjectGitIdentity({
      projectRootPath: "/repos/app/foo/bar",
      worktreeRoot: "/repos/app",
      remoteUrl: "https://git.example.test/team/app.git",
    });

    expect(literalBackslash).toMatchObject({ subdirectory: "foo\\bar" });
    expect(directorySeparator).toMatchObject({ subdirectory: "foo/bar" });
    expect(sameLocalProjectLinkIdentity(literalBackslash!, directorySeparator!)).toBe(false);
  });

  test("keeps significant whitespace in POSIX subdirectories", () => {
    const trailingWhitespace = deriveProjectGitIdentity({
      projectRootPath: "/repos/app/web ",
      worktreeRoot: "/repos/app",
      remoteUrl: "https://git.example.test/team/app.git",
    });
    const withoutWhitespace = deriveProjectGitIdentity({
      projectRootPath: "/repos/app/web",
      worktreeRoot: "/repos/app",
      remoteUrl: "https://git.example.test/team/app.git",
    });

    expect(trailingWhitespace).toMatchObject({ subdirectory: "web " });
    expect(withoutWhitespace).toMatchObject({ subdirectory: "web" });
    expect(sameLocalProjectLinkIdentity(trailingWhitespace!, withoutWhitespace!)).toBe(false);
  });

  test("does not infer the selected main checkout subdirectory from a managed worktree", () => {
    const descriptor = project({ id: "prj-managed", root: "/repos/app/packages/web" });
    expect(
      resolveProjectGitIdentity({
        project: descriptor,
        workspaces: [
          workspace({
            id: "ws-managed",
            projectId: descriptor.projectId,
            projectRoot: descriptor.projectRootPath,
            workspaceDirectory: "/repos/.paseo/worktrees/feature/packages/web",
            worktreeRoot: "/repos/.paseo/worktrees/feature",
            mainRepoRoot: "/repos/app",
            remote: "https://github.com/acme/app.git",
          }),
        ],
      }),
    ).toBeNull();
  });

  test("uses the managed worktree when it contains the selected project", () => {
    const descriptor = project({
      id: "prj-managed-worktree",
      root: "/repos/.paseo/worktrees/feature/packages/web",
    });
    expect(
      resolveProjectGitIdentity({
        project: descriptor,
        workspaces: [
          workspace({
            id: "ws-managed-worktree",
            projectId: descriptor.projectId,
            projectRoot: descriptor.projectRootPath,
            worktreeRoot: "/repos/.paseo/worktrees/feature",
            mainRepoRoot: "/repos/app",
            remote: "https://github.com/acme/app.git",
          }),
        ],
      }),
    ).toEqual({
      repository: "github.com/acme/app",
      remoteDisplay: "github.com/acme/app",
      subdirectory: "packages/web",
    });
  });

  test.each([true, false])(
    "verifies the selected main checkout independently of a worktree origin override (managed: %s)",
    (isPaseoOwnedWorktree) => {
      const descriptor = project({
        id: "prj-main",
        key: "remote:github.com/fork/app",
        root: "/repos/app",
      });
      const overriddenWorktree = workspace({
        id: "ws-feature",
        projectId: descriptor.projectId,
        projectRoot: descriptor.projectRootPath,
        workspaceDirectory: "/repos/worktrees/feature",
        workspaceKind: "worktree",
        isPaseoOwnedWorktree,
        worktreeRoot: "/repos/worktrees/feature",
        mainRepoRoot: "/repos/app",
        remote: "https://github.com/fork/app.git",
      });
      const mainCheckout = workspace({
        id: "ws-main",
        projectId: descriptor.projectId,
        projectRoot: descriptor.projectRootPath,
        worktreeRoot: "/repos/app",
        remote: "https://github.com/upstream/app.git",
      });

      expect(
        resolveProjectGitIdentity({ project: descriptor, workspaces: [overriddenWorktree] }),
      ).toBeNull();
      expect(
        resolveProjectGitIdentity({
          project: descriptor,
          workspaces: [overriddenWorktree, mainCheckout],
        }),
      ).toMatchObject({ repository: "github.com/upstream/app", subdirectory: "" });
    },
  );

  test("does not use an ancestor workspace checkout as selected-root evidence", () => {
    const descriptor = project({ id: "prj-inner", root: "/repo/outer/inner" });
    expect(
      resolveProjectGitIdentity({
        project: descriptor,
        workspaces: [
          workspace({
            id: "ws-outer",
            projectId: descriptor.projectId,
            projectRoot: descriptor.projectRootPath,
            workspaceDirectory: "/repo/outer",
            worktreeRoot: "/repo/outer",
            remote: "https://github.com/acme/outer.git",
          }),
        ],
      }),
    ).toBeNull();
  });

  test("does not verify links from synthetic legacy checkout roots", () => {
    const projectA = project({ id: "prj-a", root: "/repo/packages/web" });
    const projectB = project({ id: "prj-b", root: "/clone/packages/api" });
    const placements = buildProjectLinkPlacements({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Desktop",
          projects: [projectA],
          workspaces: [
            workspace({
              id: "ws-a",
              projectId: projectA.projectId,
              projectRoot: projectA.projectRootPath,
              worktreeRoot: projectA.projectRootPath,
              workspaceKind: "checkout",
              remote: "https://github.com/acme/app.git",
            }),
          ],
        },
        {
          serverId: "host-b",
          serverName: "Laptop",
          projects: [projectB],
          workspaces: [
            workspace({
              id: "ws-b",
              projectId: projectB.projectId,
              projectRoot: projectB.projectRootPath,
              worktreeRoot: projectB.projectRootPath,
              workspaceKind: "checkout",
              remote: "https://github.com/acme/app.git",
            }),
          ],
        },
      ],
    });

    expect(placements.map((placement) => placement.identity)).toEqual([null, null]);
    expect(buildProjectLinkSuggestions({ placements, links: [] })).toEqual([]);
  });

  test("does not infer an identity when a project is outside its Git worktree", () => {
    expect(
      deriveProjectGitIdentity({
        projectRootPath: "/other/project",
        worktreeRoot: "/repos/app",
        remoteUrl: "https://github.com/acme/app.git",
      }),
    ).toBeNull();
  });

  test("rejects contradictory workspace Git facts for one project", () => {
    const descriptor = project({ id: "prj", root: "/repo/app" });
    expect(
      resolveProjectGitIdentity({
        project: descriptor,
        workspaces: [
          workspace({
            id: "one",
            projectId: descriptor.projectId,
            projectRoot: descriptor.projectRootPath,
            worktreeRoot: "/repo/app",
            remote: "https://github.com/acme/one.git",
          }),
          workspace({
            id: "two",
            projectId: descriptor.projectId,
            projectRoot: descriptor.projectRootPath,
            worktreeRoot: "/repo/app",
            remote: "https://github.com/acme/two.git",
          }),
        ],
      }),
    ).toBeNull();
  });

  test("rejects stale checkout facts after the selected project root becomes non-Git", () => {
    const snapshots = hosts();
    const originalPlacements = buildProjectLinkPlacements({ hosts: snapshots });
    expect(buildProjectLinkSuggestions({ placements: originalPlacements, links: [] })).toHaveLength(
      1,
    );
    const link = {
      id: "previously-linked",
      members: originalPlacements.map(({ serverId, projectId }) => ({ serverId, projectId })),
      identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
    };
    const host = snapshots[0]!;
    // The project update changes the root kind while the workspace still carries its old checkout.
    host.projects[0] = { ...host.projects[0]!, projectKind: "non_git" };
    host.workspaces[0] = { ...host.workspaces[0]!, projectKind: "non_git" };

    const placements = buildProjectLinkPlacements({ hosts: snapshots });

    expect(placements[0]?.identity).toBeNull();
    expect(buildProjectLinkSuggestions({ placements, links: [] })).toEqual([]);
    expect(buildProjectLinkGroupingOverrides({ placements, links: [link] })).toEqual(
      new Map(
        placements.map((placement) => [projectLinkPlacementKey(placement), { kind: "blocked" }]),
      ),
    );
  });

  test.each([null, "file:///repos/mirror/app.git"])(
    "blocks project links when the selected checkout reports origin %s alongside a stale URL",
    (remoteUrl) => {
      const snapshots = hosts();
      const selectedHost = snapshots[0]!;
      const stale = selectedHost.workspaces[0]!;
      const originalPlacements = buildProjectLinkPlacements({ hosts: snapshots });
      const link = {
        id: "link-1",
        members: originalPlacements.map(({ serverId, projectId }) => ({ serverId, projectId })),
        identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
      };
      selectedHost.workspaces.push({ ...stale, id: "updated", gitRuntime: { remoteUrl } });

      const placements = buildProjectLinkPlacements({ hosts: snapshots });

      expect(placements[0]?.identity).toBeNull();
      expect(buildProjectLinkSuggestions({ placements, links: [] })).toEqual([]);
      expect(buildProjectLinkGroupingOverrides({ placements, links: [link] })).toEqual(
        new Map(
          placements.map((placement) => [projectLinkPlacementKey(placement), { kind: "blocked" }]),
        ),
      );
    },
  );

  test("ignores unreported remotes and negative observations from another checkout", () => {
    const selectedHost = hosts()[0]!;
    const descriptor = selectedHost.projects[0]!;
    const selected = selectedHost.workspaces[0]!;
    const otherCheckout = workspace({
      id: "other-checkout",
      projectId: descriptor.projectId,
      projectRoot: descriptor.projectRootPath,
      workspaceDirectory: "/repos/other-worktree/packages/web",
      worktreeRoot: "/repos/other-worktree",
      mainRepoRoot: "/repos/app",
      remote: "file:///repos/mirror/app.git",
    });

    expect(
      resolveProjectGitIdentity({
        project: descriptor,
        workspaces: [selected, { ...selected, id: "unreported", gitRuntime: {} }, otherCheckout],
      }),
    ).toMatchObject({ repository: "github.com/acme/app", subdirectory: "packages/web" });
  });

  test.each(["/repo/app", "/repo/other"])(
    "checks non-Git observations at %s against the selected root",
    (observedRoot) => {
      const descriptor = project({ id: "prj", root: "/repo/app" });
      const staleChild = workspace({
        id: "stale-child",
        projectId: descriptor.projectId,
        projectRoot: descriptor.projectRootPath,
        workspaceDirectory: "/repo/app/child",
        worktreeRoot: "/repo/app",
        remote: "https://github.com/acme/app.git",
      });
      const nonGit: WorkspaceDescriptor = {
        ...staleChild,
        id: "updated",
        workspaceDirectory: observedRoot,
        gitRuntime: undefined,
        project: {
          projectKey: "legacy-key",
          projectName: "acme/app",
          checkout: {
            cwd: observedRoot,
            isGit: false,
            currentBranch: null,
            remoteUrl: null,
            worktreeRoot: null,
            isPaseoOwnedWorktree: false,
            mainRepoRoot: null,
          },
        },
      };

      const resolved = resolveProjectGitIdentity({
        project: descriptor,
        workspaces: [staleChild, nonGit],
      });
      expect(resolved?.repository ?? null).toBe(
        observedRoot === "/repo/app" ? null : "github.com/acme/app",
      );
    },
  );

  test("suggests only exact cross-host matches that automatic grouping missed", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    expect(buildProjectLinkSuggestions({ placements, links: [] })).toEqual([
      expect.objectContaining({
        identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
        placements: [
          expect.objectContaining({ serverId: "host-a", projectId: "prj-a" }),
          expect.objectContaining({ serverId: "host-b", projectId: "prj-b" }),
        ],
      }),
    ]);

    const automaticallyGrouped = placements.map((placement) =>
      Object.assign({}, placement, {
        projectKey: "remote:github.com/acme/app#subdir:packages/web",
      }),
    );
    expect(buildProjectLinkSuggestions({ placements: automaticallyGrouped, links: [] })).toEqual(
      [],
    );

    const sameKeyDifferentProject = Object.assign({}, automaticallyGrouped[0]!, {
      projectId: "prj-a-other",
      identity: {
        repository: "github.com/acme/other",
        remoteDisplay: "github.com/acme/other",
        subdirectory: "packages/web",
      },
    });
    expect(
      buildProjectLinkSuggestions({
        placements: [...automaticallyGrouped, sameKeyDifferentProject],
        links: [],
      }),
    ).toEqual([
      expect.objectContaining({
        placements: [
          expect.objectContaining({ serverId: "host-a", projectId: "prj-a" }),
          expect.objectContaining({ serverId: "host-b", projectId: "prj-b" }),
        ],
      }),
    ]);

    const sameHostClone = {
      ...automaticallyGrouped[0]!,
      projectId: "prj-a-clone",
      projectName: "acme/app clone",
      projectRootPath: "/repos/clone/packages/web",
    };
    const manualPairs = buildProjectLinkSuggestions({
      placements: [...automaticallyGrouped, sameHostClone],
      links: [],
    });
    expect(manualPairs).toHaveLength(2);
    expect(manualPairs.every((suggestion) => suggestion.placements.length === 2)).toBe(true);
  });

  test("blocks automatic grouping when a saved link no longer verifies", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const link = {
      id: "link-1",
      members: placements.map(({ serverId, projectId }) => ({ serverId, projectId })),
      identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
    };
    const active = buildProjectLinkGroupingOverrides({ placements, links: [link] });
    expect(active.get(projectLinkPlacementKey(placements[0]!))).toEqual({
      kind: "linked",
      linkId: "link-1",
    });

    const drifted = placements.map((placement) => {
      if (placement.serverId !== "host-b") return placement;
      return Object.assign({}, placement, {
        identity: {
          repository: "github.com/acme/other",
          remoteDisplay: "github.com/acme/other",
          subdirectory: "packages/web",
        },
      });
    });
    const blocked = buildProjectLinkGroupingOverrides({ placements: drifted, links: [link] });
    expect(blocked.get(projectLinkPlacementKey(drifted[0]!))).toEqual({ kind: "blocked" });
    expect(blocked.get(projectLinkPlacementKey(drifted[1]!))).toEqual({ kind: "blocked" });
  });

  test("does not block grouping when a linked host is omitted from the projection", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const link = {
      id: "link-1",
      members: placements.map(({ serverId, projectId }) => ({ serverId, projectId })),
      identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
    };

    const overrides = buildProjectLinkGroupingOverrides({
      placements: [placements[0]!],
      links: [link],
    });

    expect(overrides).toEqual(new Map());
  });

  test("blocks surviving members when a linked project is absent from a hydrated host", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const link = {
      id: "link-1",
      members: placements.map(({ serverId, projectId }) => ({ serverId, projectId })),
      identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
    };

    const overrides = buildProjectLinkGroupingOverrides({
      placements: [placements[0]!],
      links: [link],
      hydratedServerIds: ["host-a", "host-b"],
    });

    expect(overrides).toEqual(
      new Map([[projectLinkPlacementKey(placements[0]!), { kind: "blocked" }]]),
    );
  });

  test("keeps a saved cloud SSH-alias link valid after remote canonicalization", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const link = {
      id: "link-1",
      members: placements.map(({ serverId, projectId }) => ({ serverId, projectId })),
      identity: {
        repository: "ssh.github.com:443/acme/app",
        subdirectory: "packages/web",
      },
    };

    const overrides = buildProjectLinkGroupingOverrides({ placements, links: [link] });
    for (const placement of placements) {
      expect(overrides.get(projectLinkPlacementKey(placement))).toEqual({
        kind: "linked",
        linkId: "link-1",
      });
    }
  });

  test("offers a verified new host as an addition to an existing local link", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const existingLink = {
      id: "link-1",
      members: placements.map(({ serverId, projectId }) => ({ serverId, projectId })),
      identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
    };
    const newHost = {
      ...placements[1]!,
      serverId: "host-c",
      serverName: "Server",
      projectId: "prj-c",
      projectKey: "legacy-c",
      projectRootPath: "/srv/app/packages/web",
    };

    expect(
      buildProjectLinkSuggestions({
        placements: [...placements, newHost],
        links: [existingLink],
      }),
    ).toEqual([
      expect.objectContaining({
        placements: [
          expect.objectContaining({ serverId: "host-a" }),
          expect.objectContaining({ serverId: "host-b" }),
          expect.objectContaining({ serverId: "host-c" }),
        ],
      }),
    ]);
  });

  test("offers later matching hosts as additions instead of a competing second link", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const existingLink = {
      id: "link-1",
      members: placements.map(({ serverId, projectId }) => ({ serverId, projectId })),
      identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
    };
    const hostC = Object.assign({}, placements[1]!, {
      serverId: "host-c",
      serverName: "Server",
      projectId: "prj-c",
      projectKey: "legacy-c",
      projectRootPath: "/srv/app/packages/web",
    });
    const hostD = Object.assign({}, placements[1]!, {
      serverId: "host-d",
      serverName: "Tablet",
      projectId: "prj-d",
      projectKey: "legacy-d",
      projectRootPath: "/tablet/app/packages/web",
    });

    const suggestions = buildProjectLinkSuggestions({
      placements: [...placements, hostC, hostD],
      links: [existingLink],
    });

    expect(suggestions).toHaveLength(2);
    expect(suggestions.every(suggestionIncludesExistingLinkMembers)).toBe(true);
  });

  test("continues suggesting unmatched clone pairs after another pair is linked", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const hostAClone = {
      ...placements[0]!,
      projectId: "prj-a-clone",
      projectName: "acme/app clone",
      projectRootPath: "/repos/clone/packages/web",
    };
    const hostBClone = {
      ...placements[1]!,
      projectId: "prj-b-clone",
      projectName: "acme/app clone",
      projectRootPath: "/work/clone/packages/web",
    };
    const links = [
      {
        id: "link-1",
        members: placements.map(({ serverId, projectId }) => ({ serverId, projectId })),
        identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
      },
    ];

    expect(
      buildProjectLinkSuggestions({ placements: [...placements, hostAClone, hostBClone], links }),
    ).toEqual([
      expect.objectContaining({
        placements: [
          expect.objectContaining({ serverId: "host-a", projectId: "prj-a-clone" }),
          expect.objectContaining({ serverId: "host-b", projectId: "prj-b-clone" }),
        ],
      }),
    ]);
  });

  test("offers separate verified links for the same identity as one merge", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const hostC = Object.assign({}, placements[1]!, {
      serverId: "host-c",
      serverName: "Server",
      projectId: "prj-c",
      projectKey: "legacy-c",
      projectRootPath: "/srv/app/packages/web",
    });
    const hostD = Object.assign({}, placements[1]!, {
      serverId: "host-d",
      serverName: "Tablet",
      projectId: "prj-d",
      projectKey: "legacy-d",
      projectRootPath: "/tablet/app/packages/web",
    });
    const allPlacements = [...placements, hostC, hostD];

    const suggestions = buildProjectLinkSuggestions({
      placements: allPlacements,
      links: [
        {
          id: "link-1",
          members: [
            { serverId: "host-a", projectId: "prj-a" },
            { serverId: "host-b", projectId: "prj-b" },
          ],
          identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
        },
        {
          id: "link-2",
          members: [
            { serverId: "host-c", projectId: "prj-c" },
            { serverId: "host-d", projectId: "prj-d" },
          ],
          identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
        },
      ],
    });

    expect(suggestions).toEqual([
      expect.objectContaining({
        placements: expect.arrayContaining([
          expect.objectContaining({ serverId: "host-a" }),
          expect.objectContaining({ serverId: "host-b" }),
          expect.objectContaining({ serverId: "host-c" }),
          expect.objectContaining({ serverId: "host-d" }),
        ]),
      }),
    ]);
  });

  test("offers compatible link merges despite a conflicting clone link", () => {
    const placements = buildProjectLinkPlacements({ hosts: hosts() });
    const hostC = {
      ...placements[1]!,
      serverId: "host-c",
      serverName: "Server",
      projectId: "prj-c",
      projectKey: "legacy-c",
      projectRootPath: "/srv/app/packages/web",
    };
    const hostD = {
      ...placements[1]!,
      serverId: "host-d",
      serverName: "Tablet",
      projectId: "prj-d",
      projectKey: "legacy-d",
      projectRootPath: "/tablet/app/packages/web",
    };
    const hostAClone = {
      ...placements[0]!,
      projectId: "prj-a-clone",
      projectName: "acme/app clone",
      projectRootPath: "/repos/clone/packages/web",
    };
    const hostE = {
      ...placements[1]!,
      serverId: "host-e",
      serverName: "Phone",
      projectId: "prj-e",
      projectKey: "legacy-e",
      projectRootPath: "/phone/app/packages/web",
    };
    const suggestions = buildProjectLinkSuggestions({
      placements: [...placements, hostC, hostD, hostAClone, hostE],
      links: [
        {
          id: "link-ab",
          members: [
            { serverId: "host-a", projectId: "prj-a" },
            { serverId: "host-b", projectId: "prj-b" },
          ],
          identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
        },
        {
          id: "link-cd",
          members: [
            { serverId: "host-c", projectId: "prj-c" },
            { serverId: "host-d", projectId: "prj-d" },
          ],
          identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
        },
        {
          id: "link-ae",
          members: [
            { serverId: "host-a", projectId: "prj-a-clone" },
            { serverId: "host-e", projectId: "prj-e" },
          ],
          identity: { repository: "github.com/acme/app", subdirectory: "packages/web" },
        },
      ],
    });

    expect(
      suggestions.map((suggestion) => suggestion.placements.map(projectLinkPlacementKey)),
    ).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([
          projectLinkPlacementKey({ serverId: "host-a", projectId: "prj-a" }),
          projectLinkPlacementKey({ serverId: "host-b", projectId: "prj-b" }),
          projectLinkPlacementKey({ serverId: "host-c", projectId: "prj-c" }),
          projectLinkPlacementKey({ serverId: "host-d", projectId: "prj-d" }),
        ]),
        expect.arrayContaining([
          projectLinkPlacementKey({ serverId: "host-a", projectId: "prj-a-clone" }),
          projectLinkPlacementKey({ serverId: "host-e", projectId: "prj-e" }),
          projectLinkPlacementKey({ serverId: "host-c", projectId: "prj-c" }),
          projectLinkPlacementKey({ serverId: "host-d", projectId: "prj-d" }),
        ]),
      ]),
    );
    expect(suggestions).toHaveLength(2);
  });

  test("merges matching local links and drops a link when a member is unlinked", () => {
    const identity = { repository: "github.com/acme/app", subdirectory: "" };
    const initial = linkLocalProjects({
      links: [],
      members: [
        { serverId: "host-a", projectId: "prj-a" },
        { serverId: "host-b", projectId: "prj-b" },
      ],
      identity,
      id: "link-1",
    });
    const expanded = linkLocalProjects({
      links: initial,
      members: [
        { serverId: "host-b", projectId: "prj-b" },
        { serverId: "host-c", projectId: "prj-c" },
      ],
      identity,
    });
    expect(expanded).toEqual([
      expect.objectContaining({
        id: "link-1",
        members: [
          { serverId: "host-b", projectId: "prj-b" },
          { serverId: "host-c", projectId: "prj-c" },
          { serverId: "host-a", projectId: "prj-a" },
        ],
      }),
    ]);
    expect(
      unlinkLocalProject({
        links: expanded,
        placement: { serverId: "host-a", projectId: "prj-a" },
      }),
    ).toEqual([
      expect.objectContaining({
        members: [
          { serverId: "host-b", projectId: "prj-b" },
          { serverId: "host-c", projectId: "prj-c" },
        ],
      }),
    ]);
  });
});
