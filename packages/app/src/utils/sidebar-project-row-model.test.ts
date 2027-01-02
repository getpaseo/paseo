import { describe, expect, it } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  resolveCapableProjectHosts,
  resolveProjectCreateHost,
  resolveSidebarProjectIconTarget,
  resolveSidebarProjectIconTargets,
  resolveNoProjectNewWorkspaceServerId,
  resolveSidebarProjectLocalPath,
} from "./sidebar-project-row-model";

function workspace(overrides: Partial<SidebarWorkspaceEntry> = {}): SidebarWorkspaceEntry {
  return {
    workspaceKey: "srv:ws-root",
    serverId: "srv",
    workspaceId: "ws-root",
    projectViewKey: "project-1",
    projectName: "paseo",
    workspaceDirectory: "/repo",
    workspaceDirectoryLabel: "/repo",
    projectKind: "git",
    workspaceKind: "checkout",
    name: "paseo",
    title: null,
    currentBranch: null,
    statusBucket: "done",
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    statusEnteredAt: null,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    ...overrides,
    archivingAt: overrides.archivingAt ?? null,
  };
}

type ProjectOverrides = Omit<Partial<SidebarProjectEntry>, "hosts"> & {
  hosts?: Array<Omit<SidebarProjectEntry["hosts"][number], "projectId"> & { projectId?: string }>;
};

function project(overrides: ProjectOverrides = {}): SidebarProjectEntry {
  const projectKind = overrides.projectKind ?? "git";
  const hosts = Array.from(
    overrides.hosts ?? [
      {
        serverId: "srv",
        iconWorkingDir: "/repo",
        worktreeSupport: projectKind === "git" ? "supported" : "unsupported",
      },
    ],
    (host) => Object.assign({}, host, { projectId: host.projectId ?? `project-${host.serverId}` }),
  );
  return {
    viewKey: "project-1",
    projectKey: projectKind === "git" ? "project-1" : null,
    projectName: "paseo",
    projectKind,
    iconWorkingDir: "/repo",
    workspaces: [workspace()],
    ...overrides,
    hosts,
  };
}

describe("resolveCapableProjectHosts & resolveProjectCreateHost", () => {
  it("prefers an online connected host matching the active server when resolving create target", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({
        hosts: [
          { serverId: "host-a", iconWorkingDir: "/repo/a", worktreeSupport: "supported" },
          { serverId: "host-b", iconWorkingDir: "/repo/b", worktreeSupport: "supported" },
        ],
      }),
    );

    expect(
      resolveProjectCreateHost(
        { fallbackHost: capableHosts[0]!, connectedHosts: capableHosts },
        "host-b",
      ),
    ).toEqual({
      serverId: "host-b",
      projectId: "project-host-b",
      iconWorkingDir: "/repo/b",
    });
  });

  it.each(["host-b", "another-host"])(
    "falls back to the first capable host when preferred host %s is unsupported or offline",
    (preferredServerId) => {
      const capableHosts = resolveCapableProjectHosts(
        project({
          hosts: [
            { serverId: "host-a", iconWorkingDir: "/repo/a", worktreeSupport: "supported" },
            { serverId: "host-b", iconWorkingDir: "/repo/b", worktreeSupport: "unsupported" },
          ],
        }),
      );

      expect(capableHosts).toEqual([
        { serverId: "host-a", projectId: "project-host-a", iconWorkingDir: "/repo/a" },
      ]);
      expect(
        resolveProjectCreateHost(
          { fallbackHost: capableHosts[0]!, connectedHosts: [] },
          preferredServerId,
        ),
      ).toEqual({
        serverId: "host-a",
        projectId: "project-host-a",
        iconWorkingDir: "/repo/a",
      });
    },
  );

  it("returns no capable hosts for a non-git project when multiplicity is unsupported", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({
        projectKind: "directory",
        workspaces: [workspace({ workspaceId: "ws-non-git", workspaceKind: "checkout" })],
      }),
    );

    expect(capableHosts).toEqual([]);
  });

  it("returns capable host for a single-workspace or multi-workspace git project", () => {
    const singleWorkspaceHosts = resolveCapableProjectHosts(
      project({
        projectKind: "git",
        workspaces: [workspace({ workspaceId: "ws-main", workspaceKind: "checkout" })],
      }),
    );
    const multiWorkspaceHosts = resolveCapableProjectHosts(
      project({
        projectKind: "git",
        workspaces: [
          workspace({ workspaceId: "ws-main", workspaceKind: "checkout" }),
          workspace({ workspaceId: "ws-feature", workspaceKind: "worktree" }),
        ],
      }),
    );

    expect(singleWorkspaceHosts).toEqual([
      { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
    ]);
    expect(multiWorkspaceHosts).toEqual([
      { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
    ]);
  });

  it("includes a non-git project host when the host supports workspace multiplicity", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({ projectKind: "directory", workspaces: [] }),
      new Map([["srv", true]]),
    );

    expect(capableHosts).toEqual([
      { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
    ]);
  });

  it("excludes a non-git project host when the host lacks workspace multiplicity", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({ projectKind: "directory", workspaces: [] }),
      new Map([["srv", false]]),
    );

    expect(capableHosts).toEqual([]);
  });

  it("still includes a git project host regardless of multiplicity", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({ projectKind: "git" }),
      new Map([["srv", false]]),
    );

    expect(capableHosts).toEqual([
      { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
    ]);
  });

  it("filters out unsupported hosts and selects the capable host for new workspace actions", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({
        hosts: [
          {
            serverId: "host-a",
            iconWorkingDir: "/repo/a",
            worktreeSupport: "unsupported" as const,
          },
          { serverId: "host-b", iconWorkingDir: "/repo/b", worktreeSupport: "supported" as const },
        ],
      }),
    );

    expect(capableHosts).toEqual([
      { serverId: "host-b", projectId: "project-host-b", iconWorkingDir: "/repo/b" },
    ]);
  });

  it("selects the multiplicity-capable host for a non-git project", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({
        projectKind: "directory",
        hosts: [
          {
            serverId: "host-a",
            iconWorkingDir: "/repo/a",
            worktreeSupport: "unsupported" as const,
          },
          {
            serverId: "host-b",
            iconWorkingDir: "/repo/b",
            worktreeSupport: "unsupported" as const,
          },
        ],
      }),
      new Map([["host-b", true]]),
    );

    expect(capableHosts).toEqual([
      { serverId: "host-b", projectId: "project-host-b", iconWorkingDir: "/repo/b" },
    ]);
  });

  it("trims iconWorkingDir and ignores hosts missing serverId or directory", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({
        hosts: [
          { serverId: "", iconWorkingDir: "/repo/missing-server", worktreeSupport: "supported" },
          { serverId: "host-blank", iconWorkingDir: "   ", worktreeSupport: "supported" },
          {
            serverId: "host-valid",
            iconWorkingDir: "  /repo/valid  ",
            worktreeSupport: "supported",
          },
        ],
      }),
    );

    expect(capableHosts).toEqual([
      { serverId: "host-valid", projectId: "project-host-valid", iconWorkingDir: "/repo/valid" },
    ]);
  });

  it("resolves project icons from the project host, not the focused host", () => {
    const iconTarget = resolveSidebarProjectIconTarget(
      project({
        hosts: [
          { serverId: "host-b", iconWorkingDir: "/repo/b", worktreeSupport: "supported" as const },
          { serverId: "host-a", iconWorkingDir: "/repo/a", worktreeSupport: "supported" as const },
        ],
      }),
    );

    expect(iconTarget).toEqual({
      serverId: "host-b",
      projectId: "project-host-b",
      iconWorkingDir: "/repo/b",
    });
  });

  it("keys project icon results by the rendered project view", () => {
    const [iconTarget] = resolveSidebarProjectIconTargets([
      project({
        viewKey: '["placement","host-b","project-b"]',
        hosts: [
          {
            serverId: "host-b",
            iconWorkingDir: "/repo/b",
            worktreeSupport: "supported" as const,
            iconRevision: "effective-revision",
          },
        ],
      }),
    ]);

    expect(iconTarget).toEqual({
      projectViewKey: '["placement","host-b","project-b"]',
      serverId: "host-b",
      projectId: "project-host-b",
      iconWorkingDir: "/repo/b",
      iconRevision: "effective-revision",
    });
  });

  it("resolves desktop file actions from the local project placement", () => {
    const groupedProject = project({
      iconWorkingDir: "/remote/repo",
      hosts: [
        {
          serverId: "remote",
          iconWorkingDir: "/remote/repo",
          worktreeSupport: "supported" as const,
        },
        { serverId: "local", iconWorkingDir: "/local/repo", worktreeSupport: "supported" as const },
      ],
    });

    expect(resolveSidebarProjectLocalPath(groupedProject, "local")).toBe("/local/repo");
    expect(resolveSidebarProjectLocalPath(groupedProject, "missing")).toBe("");
  });

  it("returns capable hosts for an empty git project", () => {
    const capableHosts = resolveCapableProjectHosts(
      project({ projectKind: "git", workspaces: [] }),
    );

    expect(capableHosts).toEqual([
      { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
    ]);
  });
});

describe("resolveNoProjectNewWorkspaceServerId", () => {
  const capable = (...serverIds: string[]) =>
    new Map(serverIds.map((serverId) => [serverId, true] as const));

  it("prefers a connected host in the group over one listed first that is offline", () => {
    expect(
      resolveNoProjectNewWorkspaceServerId({
        activeServerId: null,
        groupServerIds: ["laptop", "devbox"],
        serverIds: ["laptop", "devbox"],
        connectionStatusByServerId: new Map([
          ["laptop", "offline"],
          ["devbox", "online"],
        ]),
        supportsNoProjectByServerId: capable("laptop", "devbox"),
      }),
    ).toBe("devbox");
  });

  it("opens on the host you are on when it is connected and can create one", () => {
    expect(
      resolveNoProjectNewWorkspaceServerId({
        activeServerId: "studio",
        groupServerIds: ["devbox"],
        serverIds: ["devbox", "studio"],
        connectionStatusByServerId: new Map([
          ["devbox", "online"],
          ["studio", "online"],
        ]),
        supportsNoProjectByServerId: capable("devbox", "studio"),
      }),
    ).toBe("studio");
  });

  it("uses another connected host that can create one when no host in the group is connected", () => {
    expect(
      resolveNoProjectNewWorkspaceServerId({
        activeServerId: null,
        groupServerIds: ["laptop"],
        serverIds: ["laptop", "old", "studio"],
        connectionStatusByServerId: new Map([
          ["laptop", "offline"],
          ["old", "online"],
          ["studio", "online"],
        ]),
        supportsNoProjectByServerId: capable("laptop", "studio"),
      }),
    ).toBe("studio");
  });

  it("falls back to a host in the group that can create one when no capable host is connected", () => {
    expect(
      resolveNoProjectNewWorkspaceServerId({
        activeServerId: "old",
        groupServerIds: ["old", "laptop"],
        serverIds: ["old", "laptop"],
        connectionStatusByServerId: new Map([
          ["old", "online"],
          ["laptop", "connecting"],
        ]),
        supportsNoProjectByServerId: capable("laptop"),
      }),
    ).toBe("laptop");
  });

  it("offers no '+' when no host can create a workspace with no project", () => {
    expect(
      resolveNoProjectNewWorkspaceServerId({
        activeServerId: "old",
        groupServerIds: ["old"],
        serverIds: ["old"],
        connectionStatusByServerId: new Map([["old", "online"]]),
        supportsNoProjectByServerId: new Map(),
      }),
    ).toBeNull();
  });
});
