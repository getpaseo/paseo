import { ProjectRemoveBlockedError } from "@getpaseo/client/internal/daemon-client";
import { describe, expect, it } from "vitest";
import {
  getProjectRemoveReadiness,
  removeProjectFromHosts,
  type ProjectRemoveProject,
} from "./project-remove";

const project: ProjectRemoveProject = {
  hosts: [
    { serverId: "host-a", projectId: "prj_host_a" },
    { serverId: "host-b", projectId: "prj_host_b" },
  ],
};

function createProjectRemoveClient() {
  const removedProjectKeys: Array<{ projectKey: string; force?: boolean }> = [];
  return {
    removedProjectKeys,
    client: {
      async removeProject(
        projectKey: string,
        options?: string | { force?: boolean; requestId?: string },
      ): Promise<{ removedWorkspaceIds: string[] }> {
        const force = typeof options === "object" ? options.force : undefined;
        removedProjectKeys.push(force === undefined ? { projectKey } : { projectKey, force });
        return { removedWorkspaceIds: [] };
      },
    },
  };
}

describe("project remove policy", () => {
  it("requires every host to support project removal", () => {
    const readiness = getProjectRemoveReadiness({
      project,
      supportsProjectRemove: (serverId) => serverId === "host-a",
    });

    expect(readiness).toEqual({
      kind: "needs_host_update",
      serverIds: ["host-b"],
    });
  });

  it("removes the project from every participating host", async () => {
    const hostA = createProjectRemoveClient();
    const hostB = createProjectRemoveClient();
    const readiness = getProjectRemoveReadiness({
      project,
      supportsProjectRemove: () => true,
    });

    expect(readiness).toEqual({
      kind: "ready",
      targets: [
        { serverId: "host-a", projectId: "prj_host_a" },
        { serverId: "host-b", projectId: "prj_host_b" },
      ],
    });

    const outcome = await removeProjectFromHosts({
      targets: readiness.kind === "ready" ? readiness.targets : [],
      getClient: (serverId) => {
        if (serverId === "host-a") return hostA.client;
        if (serverId === "host-b") return hostB.client;
        return null;
      },
    });

    expect(outcome).toEqual({ kind: "removed", serverIds: ["host-a", "host-b"] });
    expect(hostA.removedProjectKeys).toEqual([{ projectKey: "prj_host_a" }]);
    expect(hostB.removedProjectKeys).toEqual([{ projectKey: "prj_host_b" }]);
  });

  it("reports disconnected hosts before sending any remove request", async () => {
    const hostA = createProjectRemoveClient();

    const outcome = await removeProjectFromHosts({
      targets: [
        { serverId: "host-a", projectId: "prj_host_a" },
        { serverId: "host-b", projectId: "prj_host_b" },
      ],
      getClient: (serverId) => (serverId === "host-a" ? hostA.client : null),
    });

    expect(outcome).toEqual({ kind: "host_disconnected", serverIds: ["host-b"] });
    expect(hostA.removedProjectKeys).toEqual([]);
  });

  it("forwards force per target and surfaces blocked hosts from ProjectRemoveBlockedError", async () => {
    const hostA = createProjectRemoveClient();
    const blocked = [
      {
        workspaceId: "ws-dirty",
        warnings: [
          {
            code: "worktree.uncommitted_changes",
            params: { files: 1, additions: 2, deletions: 0 },
            message: "1 file has uncommitted changes that will be deleted.",
          },
        ],
      },
    ];
    const hostBClient = {
      async removeProject(): Promise<{ removedWorkspaceIds: string[] }> {
        throw new ProjectRemoveBlockedError(
          "1 file has uncommitted changes that will be deleted.",
          {
            projectId: "prj_host_b",
            blocked,
            removedWorkspaceIds: [],
          },
        );
      },
    };

    const outcome = await removeProjectFromHosts({
      targets: [
        { serverId: "host-a", projectId: "prj_host_a", force: true },
        { serverId: "host-b", projectId: "prj_host_b", force: false },
      ],
      getClient: (serverId) => {
        if (serverId === "host-a") return hostA.client;
        if (serverId === "host-b") return hostBClient;
        return null;
      },
    });

    expect(hostA.removedProjectKeys).toEqual([{ projectKey: "prj_host_a", force: true }]);
    expect(outcome).toEqual({
      kind: "blocked",
      removedServerIds: ["host-a"],
      blockedHosts: [
        {
          serverId: "host-b",
          projectId: "prj_host_b",
          blocked,
        },
      ],
    });
  });
});
