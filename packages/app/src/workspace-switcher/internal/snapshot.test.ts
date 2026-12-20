import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { defaultHostAppearance } from "@/hosts/appearance";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { readWorkspaceSwitcherCandidates } from "./snapshot";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

const SERVER_ID = "srv-switcher";

function registerHosts(serverIds: readonly string[]): void {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
  };
  store.setHostsAndSync(
    serverIds.map((serverId) => ({
      serverId,
      label: serverId,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    })),
  );
}

function workspace(overrides: Partial<WorkspaceDescriptor> & { id: string }): WorkspaceDescriptor {
  return {
    projectId: "prj-1",
    projectDisplayName: "Paseo",
    projectRootPath: "/repo/paseo",
    workspaceDirectory: "/repo/paseo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: overrides.id,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    ...overrides,
  };
}

describe("readWorkspaceSwitcherCandidates", () => {
  beforeEach(() => {
    registerHosts([SERVER_ID]);
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  });

  afterEach(() => {
    useSessionStore.getState().clearSession(SERVER_ID);
    registerHosts([]);
  });

  it("offers a workspace with no project, with no project to show", () => {
    seedSessionWorkspaces(
      SERVER_ID,
      new Map([
        ["main", workspace({ id: "main" })],
        [
          "scratch",
          workspace({
            id: "scratch",
            projectId: null,
            projectDisplayName: null,
            projectRootPath: null,
            projectKind: null,
            workspaceKind: "directory",
            workspaceDirectory: "/home/me/.paseo/workspaces/scratch",
          }),
        ],
      ]),
    );

    const candidates = readWorkspaceSwitcherCandidates({
      mru: [],
      current: { serverId: SERVER_ID, workspaceId: "scratch" },
    });

    expect(
      candidates.map((candidate) =>
        candidate.kind === "workspace"
          ? [candidate.workspaceId, candidate.project?.name ?? null]
          : [candidate.screenId, null],
      ),
    ).toEqual([
      ["scratch", null],
      ["main", "Paseo"],
    ]);
  });
});
