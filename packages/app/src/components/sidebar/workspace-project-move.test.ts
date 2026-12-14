import { describe, expect, it } from "vitest";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import { NO_PROJECT_GROUP_KEY } from "./sidebar-projection";
import {
  resolveNoProjectMoveTarget,
  resolveProjectMoveTarget,
  resolveWorkspaceMoveTargets,
  type MovableSidebarWorkspace,
} from "./workspace-project-move";

function makeProject(
  viewKey: string,
  name: string,
  hosts: Array<{ serverId: string; projectId: string }>,
): SidebarProjectEntry {
  return {
    viewKey,
    projectName: name,
    projectKind: "git",
    iconWorkingDir: `/repo/${viewKey}`,
    hosts: hosts.map((host) => ({
      ...host,
      iconWorkingDir: `/repo/${viewKey}`,
      worktreeSupport: "supported",
    })),
    workspaces: [],
  };
}

function makeWorkspace(overrides: Partial<MovableSidebarWorkspace> = {}): MovableSidebarWorkspace {
  return {
    serverId: "host-a",
    workspaceId: "ws-1",
    workspaceKey: "host-a:ws-1",
    projectViewKey: "proj-scratch",
    name: "Task 1",
    ...overrides,
  };
}

describe("workspace-project-move", () => {
  const scratch = makeProject("proj-scratch", "chat-scratch", [
    { serverId: "host-a", projectId: "prj_scratch_a" },
  ]);
  const work = makeProject("proj-work", "Work", [
    { serverId: "host-b", projectId: "prj_work_b" },
    { serverId: "host-a", projectId: "prj_work_a" },
  ]);
  const remoteOnly = makeProject("proj-remote", "Remote Only", [
    { serverId: "host-b", projectId: "prj_remote_b" },
  ]);

  it("returns same-host projects other than the workspace's own, resolving host-local projectId", () => {
    const targets = resolveWorkspaceMoveTargets({
      workspace: makeWorkspace(),
      projects: [scratch, work, remoteOnly],
      supportsMove: true,
      supportsProjectless: false,
    });

    expect(targets).toEqual([
      {
        key: "proj-work",
        projectId: "prj_work_a",
        projectName: "Work",
        projectViewKey: "proj-work",
        projectKind: "git",
      },
    ]);
  });

  it("includes No project only when the host supports projectless workspaces and the workspace has a project", () => {
    const fromProject = resolveWorkspaceMoveTargets({
      workspace: makeWorkspace(),
      projects: [scratch, work],
      supportsMove: true,
      supportsProjectless: true,
    });
    expect(fromProject.map((target) => target.key)).toEqual(["proj-work", NO_PROJECT_GROUP_KEY]);
    expect(fromProject[1]?.projectId).toBeNull();

    const alreadyUnowned = resolveWorkspaceMoveTargets({
      workspace: makeWorkspace({ projectViewKey: null }),
      projects: [scratch, work],
      supportsMove: true,
      supportsProjectless: true,
    });
    expect(alreadyUnowned.map((target) => target.key)).toEqual(["proj-scratch", "proj-work"]);
  });

  it("returns no targets when the host does not advertise workspaceProjectMove", () => {
    expect(
      resolveWorkspaceMoveTargets({
        workspace: makeWorkspace(),
        projects: [scratch, work],
        supportsMove: false,
        supportsProjectless: true,
      }),
    ).toEqual([]);
  });

  it("rejects dropping onto the current project or a different host's project", () => {
    const workspace = makeWorkspace();
    expect(resolveProjectMoveTarget({ workspace, project: scratch })).toBeNull();
    expect(resolveProjectMoveTarget({ workspace, project: remoteOnly })).toBeNull();
    expect(
      resolveNoProjectMoveTarget({
        workspace: makeWorkspace({ projectViewKey: null }),
        supportsProjectless: true,
      }),
    ).toBeNull();
  });
});
