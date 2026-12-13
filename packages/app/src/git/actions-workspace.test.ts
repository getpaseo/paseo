import { afterEach, describe, expect, it } from "vitest";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { selectGitActionsWorkspace } from "./actions-workspace";

const SERVER_ID = "git-actions-server";

function createWorkspace(id: string, workspaceDirectory: string): WorkspaceDescriptor {
  return {
    id,
    projectId: "project-1",
    projectDisplayName: "Project 1",
    projectRootPath: workspaceDirectory,
    workspaceDirectory,
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    status: "done",
    archivingAt: null,
    statusEnteredAt: null,
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
  };
}

function seed(workspaces: WorkspaceDescriptor[]): void {
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, null);
  store.mergeWorkspaces(SERVER_ID, workspaces);
}

afterEach(() => {
  useSessionStore.getState().clearSession(SERVER_ID);
});

describe("selectGitActionsWorkspace", () => {
  it("resolves the workspace the git actions belong to, not another one in the same directory", () => {
    seed([createWorkspace("ws-a", "/repo"), createWorkspace("ws-b", "/repo")]);

    const workspace = selectGitActionsWorkspace(useSessionStore.getState(), {
      serverId: SERVER_ID,
      workspaceId: "ws-b",
      workspaceDirectory: "/repo",
    });

    expect(workspace?.id).toBe("ws-b");
  });

  // Each retained workspace subscribes through this selector. Returning the same descriptor when
  // another workspace on the host changes keeps hidden workspaces from re-rendering their git
  // actions on every workspace switch.
  it("keeps the descriptor reference when another workspace on the host changes", () => {
    seed([createWorkspace("ws-a", "/repo-a"), createWorkspace("ws-b", "/repo-b")]);
    const input = { serverId: SERVER_ID, workspaceId: "ws-a", workspaceDirectory: "/repo-a" };
    const before = selectGitActionsWorkspace(useSessionStore.getState(), input);

    useSessionStore
      .getState()
      .mergeWorkspaces(SERVER_ID, [{ ...createWorkspace("ws-b", "/repo-b"), status: "running" }]);

    expect(useSessionStore.getState().sessions[SERVER_ID]?.workspaces.get("ws-b")?.status).toBe(
      "running",
    );
    expect(before?.id).toBe("ws-a");
    expect(selectGitActionsWorkspace(useSessionStore.getState(), input)).toBe(before);
  });

  it("falls back to the workspace in the checkout directory when the caller names no workspace", () => {
    seed([createWorkspace("ws-a", "/repo-a"), createWorkspace("ws-b", "/repo-b")]);

    const workspace = selectGitActionsWorkspace(useSessionStore.getState(), {
      serverId: SERVER_ID,
      workspaceId: null,
      workspaceDirectory: "/repo-b",
    });

    expect(workspace?.id).toBe("ws-b");
  });

  it("falls back to the workspace when Windows checkout paths differ in spelling", () => {
    seed([createWorkspace("ws-win", "F:/repo")]);

    const workspace = selectGitActionsWorkspace(useSessionStore.getState(), {
      serverId: SERVER_ID,
      workspaceId: null,
      workspaceDirectory: "f:\\repo\\",
    });

    expect(workspace?.id).toBe("ws-win");
  });
});
