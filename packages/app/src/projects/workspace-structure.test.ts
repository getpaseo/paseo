import { describe, expect, test } from "vitest";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import {
  createProjectPlacementKey,
  buildWorkspaceStructure,
  createProjectViewKey,
  type WorkspaceSort,
} from "./workspace-structure";

function buildWorkspaceStructureProjects(input: {
  sessions: Parameters<typeof buildWorkspaceStructure>[0]["sessions"];
  workspaceSort?: WorkspaceSort;
}) {
  return buildWorkspaceStructure(input).projects;
}

function project(input: {
  id: string;
  key: string | null;
  root: string;
  name?: string;
}): ProjectDescriptor {
  return {
    projectId: input.id,
    projectKey: input.key,
    projectDisplayName: input.name ?? "acme/app",
    projectCustomName: null,
    projectRootPath: input.root,
    projectKind: "git",
  };
}

function workspace(id: string, projectId: string | null, root: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId,
    projectDisplayName: projectId === null ? null : "acme/app",
    projectCustomName: null,
    projectRootPath: projectId === null ? null : root,
    workspaceDirectory: root,
    projectKind: projectId === null ? null : "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

describe("buildWorkspaceStructureProjects", () => {
  test("groups the same project key across hosts and keeps host-local ids", () => {
    const key = "remote:github.com/acme/app";
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-a",
          projects: [project({ id: "prj_a", key, root: "/a/app" })],
          workspaces: [workspace("ws-a", "prj_a", "/a/app")],
        },
        {
          serverId: "host-b",
          projects: [project({ id: "prj_b", key, root: "/b/app" })],
          workspaces: [workspace("ws-b", "prj_b", "/b/app")],
        },
      ],
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      viewKey: key,
      projectKey: key,
      hosts: [
        { serverId: "host-a", projectId: "prj_a" },
        { serverId: "host-b", projectId: "prj_b" },
      ],
      workspaceKeys: ["host-a:ws-a", "host-b:ws-b"],
    });
  });

  test("keeps two clones with the same key on one host separate", () => {
    const key = "remote:github.com/acme/app";
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-a",
          projects: [
            project({ id: "prj_one", key, root: "/repos/one" }),
            project({ id: "prj_two", key, root: "/repos/two" }),
          ],
          workspaces: [
            workspace("ws-one", "prj_one", "/repos/one"),
            workspace("ws-two", "prj_two", "/repos/two"),
          ],
        },
      ],
    });

    expect(result).toHaveLength(2);
    expect(result.map((item) => item.projectKey)).toEqual([key, key]);
    expect(result.map((item) => item.hosts[0]?.projectId).sort()).toEqual(["prj_one", "prj_two"]);
    expect(result.map((item) => item.workspaceKeys[0]).sort()).toEqual([
      "host-a:ws-one",
      "host-a:ws-two",
    ]);
  });

  test("hides only the selected host's project and its workspaces", () => {
    const key = "remote:github.com/acme/app";
    const structure = buildWorkspaceStructure({
      sessions: [
        {
          serverId: "host-a",
          projects: [project({ id: "prj_same", key, root: "/a/app", name: "Hidden" })],
          workspaces: [
            workspace("ws-a", "prj_same", "/a/app"),
            workspace("scratch", null, "/a/scratch"),
          ],
        },
        {
          serverId: "host-b",
          projects: [project({ id: "prj_same", key, root: "/b/app", name: "Visible" })],
          workspaces: [workspace("ws-b", "prj_same", "/b/app")],
        },
      ],
      hiddenProjectKeys: new Set([createProjectPlacementKey("host-a", "prj_same")]),
    });

    expect(structure.hiddenProjectServerIds).toEqual(["host-a"]);
    expect(structure.projects).toHaveLength(1);
    expect(structure.projects[0]).toMatchObject({
      viewKey: key,
      projectName: "Visible",
      iconWorkingDir: "/b/app",
      hosts: [{ serverId: "host-b", projectId: "prj_same" }],
      workspaceKeys: ["host-b:ws-b"],
    });
    expect(structure.unownedWorkspaceKeys).toEqual(["host-a:scratch"]);
  });

  test("hiding one of two clones keeps the other clone's view key", () => {
    const key = "remote:github.com/acme/app";
    const projects = [
      project({ id: "prj_one", key, root: "/repos/one" }),
      project({ id: "prj_two", key, root: "/repos/two" }),
    ];
    const structure = buildWorkspaceStructure({
      sessions: [{ serverId: "host-a", projects, workspaces: [] }],
      hiddenProjectKeys: new Set([createProjectPlacementKey("host-a", "prj_one")]),
    });

    expect(structure.projects.map(({ viewKey }) => viewKey)).toEqual([
      createProjectPlacementKey("host-a", "prj_two"),
    ]);
  });

  test("does not let project order choose which same-host clone groups with another host", () => {
    const key = "remote:github.com/acme/app";
    const hostAProjects = [
      project({ id: "prj_one", key, root: "/repos/one" }),
      project({ id: "prj_two", key, root: "/repos/two" }),
    ];
    const build = (projects: ProjectDescriptor[]) =>
      buildWorkspaceStructureProjects({
        sessions: [
          { serverId: "host-a", projects, workspaces: [] },
          {
            serverId: "host-b",
            projects: [project({ id: "prj_remote", key, root: "/repos/remote" })],
            workspaces: [],
          },
        ],
      });
    const identitiesByProjectId = (projects: ReturnType<typeof build>) => {
      const identities: Record<string, string> = {};
      for (const group of projects) {
        for (const host of group.hosts) identities[host.projectId] = group.viewKey;
      }
      return identities;
    };

    const forward = build(hostAProjects);
    const reversed = build(hostAProjects.toReversed());

    expect(forward).toHaveLength(3);
    expect(identitiesByProjectId(forward)).toEqual(identitiesByProjectId(reversed));
    expect(new Set(Object.values(identitiesByProjectId(forward))).size).toBe(3);
  });

  test("keeps projects without persisted keys scoped to their host", () => {
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-a",
          projects: [project({ id: "/workspace/app", key: null, root: "/workspace/app" })],
          workspaces: [],
        },
        {
          serverId: "host-b",
          projects: [project({ id: "/workspace/app", key: null, root: "/workspace/app" })],
          workspaces: [],
        },
      ],
    });

    expect(result).toHaveLength(2);
    expect(result.map((item) => item.projectKey)).toEqual([null, null]);
    expect(new Set(result.map((item) => item.viewKey)).size).toBe(2);
  });

  test("keeps opaque project keys separate from placement view keys", () => {
    const placementShapedKey = createProjectViewKey({
      kind: "placement",
      serverId: "host-a",
      projectId: "prj_b",
    });
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-a",
          projects: [
            project({ id: "prj_a", key: placementShapedKey, root: "/repos/a" }),
            project({ id: "prj_b", key: null, root: "/repos/b" }),
          ],
          workspaces: [],
        },
      ],
    });

    expect(result).toHaveLength(2);
    expect(new Set(result.map((item) => item.viewKey)).size).toBe(2);
    expect(result.find((item) => item.projectKey === placementShapedKey)?.viewKey).toBe(
      placementShapedKey,
    );
  });
});

test("sorts by creation or human prompt without changing picker name order", () => {
  const old = {
    ...workspace("old", "p", "/p"),
    name: "A",
    createdAt: new Date("2026-01-01"),
    lastUserMessageAt: new Date("2026-03-01"),
  };
  const fresh = {
    ...workspace("fresh", "p", "/p"),
    name: "B",
    createdAt: new Date("2026-02-01"),
    lastUserMessageAt: null,
  };
  const sessions = [
    {
      serverId: "host",
      projects: [project({ id: "p", key: "p", root: "/p" })],
      workspaces: [old, fresh],
    },
  ];
  expect(
    buildWorkspaceStructureProjects({ sessions, workspaceSort: "created" })[0].workspaceKeys,
  ).toEqual(["host:fresh", "host:old"]);
  expect(
    buildWorkspaceStructureProjects({ sessions, workspaceSort: "lastPrompt" })[0].workspaceKeys,
  ).toEqual(["host:old", "host:fresh"]);
  expect(buildWorkspaceStructureProjects({ sessions })[0].workspaceKeys).toEqual([
    "host:old",
    "host:fresh",
  ]);
});

test("time ties use workspace identity so renaming cannot move Created rows", () => {
  const a = { ...workspace("a", "p", "/p"), name: "Z", createdAt: new Date("2026-01-01") };
  const b = { ...workspace("b", "p", "/p"), name: "A", createdAt: a.createdAt };
  const sessions = [
    { serverId: "h", projects: [project({ id: "p", key: "p", root: "/p" })], workspaces: [b, a] },
  ];
  expect(
    buildWorkspaceStructureProjects({ sessions, workspaceSort: "created" })[0].workspaceKeys,
  ).toEqual(["h:a", "h:b"]);
  a.name = "A";
  b.name = "Z";
  expect(
    buildWorkspaceStructureProjects({ sessions, workspaceSort: "created" })[0].workspaceKeys,
  ).toEqual(["h:a", "h:b"]);
});

describe("workspaces with no project", () => {
  test("collect into one list across hosts and never become a project", () => {
    const sessions = [
      {
        serverId: "host-a",
        projects: [project({ id: "p", key: "p", root: "/p" })],
        workspaces: [
          { ...workspace("owned", "p", "/p"), name: "owned" },
          { ...workspace("scratch-b", null, "/home/a/.paseo/workspaces/b"), name: "beta" },
        ],
      },
      {
        serverId: "host-b",
        projects: [],
        workspaces: [
          { ...workspace("scratch-a", null, "/home/b/.paseo/workspaces/a"), name: "alpha" },
        ],
      },
    ];

    const structure = buildWorkspaceStructure({ sessions });

    expect(structure.projects.map((item) => item.workspaceKeys)).toEqual([["host-a:owned"]]);
    expect(structure.unownedWorkspaceKeys).toEqual(["host-b:scratch-a", "host-a:scratch-b"]);
  });

  test("follow the active workspace sort", () => {
    const older = {
      ...workspace("older", null, "/w/older"),
      name: "A",
      createdAt: new Date("2026-01-01"),
    };
    const newer = {
      ...workspace("newer", null, "/w/newer"),
      name: "B",
      createdAt: new Date("2026-02-01"),
    };
    const sessions = [{ serverId: "h", projects: [], workspaces: [older, newer] }];

    expect(buildWorkspaceStructure({ sessions }).unownedWorkspaceKeys).toEqual([
      "h:older",
      "h:newer",
    ]);
    expect(
      buildWorkspaceStructure({ sessions, workspaceSort: "created" }).unownedWorkspaceKeys,
    ).toEqual(["h:newer", "h:older"]);
  });
});
