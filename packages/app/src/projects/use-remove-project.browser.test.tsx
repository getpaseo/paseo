import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProjectRemoveBlockedError,
  type DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { useRemoveProject, type RemoveProjectOutcome } from "@/projects/use-remove-project";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { TURN_LIVENESS_IDLE, type TurnLiveness } from "@/timeline/turn-liveness";
import type { HostProfile } from "@/types/host-connection";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_ID = "srv-remove-project";
const SECOND_SERVER_ID = "srv-remove-project-2";
const PROJECT_ID = "prj-1";
const SECOND_PROJECT_ID = "prj-2";

function makeHost(serverId: string): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
  return {
    serverId,
    label: serverId,
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWorkspace(input: {
  id: string;
  projectId: string;
  name?: string;
}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: "paseo",
    projectRootPath: "/repo/paseo",
    workspaceDirectory: `/repo/paseo/${input.id}`,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: input.name ?? input.id,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

function makeAgent(input: {
  serverId: string;
  id: string;
  workspaceId: string;
  status?: Agent["status"];
  turn?: TurnLiveness;
}): Agent {
  const now = new Date("2026-12-10T00:00:00.000Z");
  return {
    serverId: input.serverId,
    id: input.id,
    provider: "codex",
    status: input.status ?? "idle",
    turn:
      input.turn ??
      (input.status === "running"
        ? { phase: "open", turnId: "turn-1", startedAt: now, cancellationRequestId: null }
        : TURN_LIVENESS_IDLE),
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lastActivityAt: now,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    cwd: `/repo/paseo/${input.workspaceId}`,
    workspaceId: input.workspaceId,
    model: null,
    parentAgentId: null,
    labels: {},
  };
}

function createFakeClient(options?: {
  inspectWorkspaceArchiveImpl?: (workspaceIds: readonly string[]) => Promise<{
    requestId: string;
    results: Array<{
      workspaceId: string;
      warnings: WorkspaceArchiveWarning[];
      error: string | null;
    }>;
    error: string | null;
  }>;
  removeProjectImpl?: (
    projectId: string,
    options?: string | { force?: boolean; requestId?: string },
  ) => Promise<{ removedWorkspaceIds: string[] }>;
}) {
  const removeProject = vi.fn(
    options?.removeProjectImpl ?? (async () => ({ removedWorkspaceIds: [] })),
  );
  const inspectWorkspaceArchive = vi.fn(
    options?.inspectWorkspaceArchiveImpl ??
      (async (workspaceIds: readonly string[]) => ({
        requestId: "inspect-1",
        results: workspaceIds.map((workspaceId) => ({
          workspaceId,
          warnings: [],
          error: null,
        })),
        error: null,
      })),
  );
  const client = {
    isConnected: true,
    getLastServerInfoMessage: () => null,
    supportsBackgroundWorkspaces: () => false,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    listLabels: async () => ({ labels: [] }),
    listProjects: async () => ({ projects: [] }),
    listWorkspaces: async () => ({ workspaces: [] }),
    fetchWorkspaces: async () => ({ workspaces: [] }),
    fetchAgents: async () => ({ agents: [] }),
    inspectWorkspaceArchive,
    removeProject,
  } as unknown as DaemonClient;
  return { client, removeProject, inspectWorkspaceArchive };
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <ToastProvider>{children}</ToastProvider>
    </I18nextProvider>
  );
}

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  act(() => {
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    };
    runtime.setHostsAndSync([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().clearSession(SECOND_SERVER_ID);
  });
});

async function mountRemoveProjectHook(input: {
  hosts: Array<{
    serverId: string;
    projectId: string;
    workspaces?: WorkspaceDescriptor[];
    agents?: Agent[];
    workspaceArchiveWarnings?: boolean;
    inspectWorkspaceArchiveImpl?: Parameters<typeof createFakeClient>[0] extends infer O
      ? O extends { inspectWorkspaceArchiveImpl?: infer F }
        ? F
        : never
      : never;
    removeProjectImpl?: Parameters<typeof createFakeClient>[0] extends infer O
      ? O extends { removeProjectImpl?: infer F }
        ? F
        : never
      : never;
  }>;
}) {
  const removeProjectByServer = new Map<string, ReturnType<typeof vi.fn>>();
  const inspectByServer = new Map<string, ReturnType<typeof vi.fn>>();
  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    controllers: Map<string, HostRuntimeController>;
  };

  act(() => {
    runtime.setHostsAndSync(input.hosts.map((host) => makeHost(host.serverId)));
    for (const host of input.hosts) {
      const { client, removeProject, inspectWorkspaceArchive } = createFakeClient({
        inspectWorkspaceArchiveImpl: host.inspectWorkspaceArchiveImpl,
        removeProjectImpl: host.removeProjectImpl,
      });
      removeProjectByServer.set(host.serverId, removeProject);
      inspectByServer.set(host.serverId, inspectWorkspaceArchive);
      const controller = runtime.controllers.get(host.serverId) as unknown as {
        updateSnapshot: (patch: Record<string, unknown>) => void;
      };
      controller?.updateSnapshot({ connectionStatus: "online", client });
      useSessionStore.getState().initializeSession(host.serverId, client, 1);
      useSessionStore.getState().updateSessionServerInfo(host.serverId, {
        serverId: host.serverId,
        hostname: host.serverId,
        version: host.workspaceArchiveWarnings ? "0.22.0" : "0.21.0",
        features: {
          projectRemove: true,
          ...(host.workspaceArchiveWarnings ? { workspaceArchiveWarnings: true } : {}),
        },
      });
      const workspacesMap = new Map(
        (host.workspaces ?? []).map((workspace) => [workspace.id, workspace]),
      );
      seedSessionWorkspaces(host.serverId, workspacesMap, [
        {
          projectId: host.projectId,
          projectKey: host.projectId,
          projectDisplayName: "paseo",
          projectCustomName: null,
          projectRootPath: "/repo/paseo",
          projectKind: "git",
        },
      ]);
      if (host.agents) {
        useSessionStore
          .getState()
          .setAgents(host.serverId, new Map(host.agents.map((agent) => [agent.id, agent])));
      }
    }
  });

  const onRemoved = vi.fn();
  let trigger!: () => Promise<RemoveProjectOutcome>;

  function Harness() {
    const { removeProject } = useRemoveProject({
      displayName: "paseo",
      hosts: input.hosts.map(({ serverId, projectId }) => ({ serverId, projectId })),
      onRemoved,
    });
    trigger = removeProject;
    return null;
  }

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <Providers>
        <Harness />
      </Providers>,
    );
  });
  mounted.push({ root, container });

  return {
    trigger: () => trigger(),
    onRemoved,
    removeProjectByServer,
    inspectByServer,
  };
}

describe("useRemoveProject confirmation impact", () => {
  it("explains removal without claiming sidebar-only removal for an empty project", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { trigger, removeProjectByServer, onRemoved } = await mountRemoveProjectHook({
      hosts: [{ serverId: SERVER_ID, projectId: PROJECT_ID }],
    });

    let outcome!: RemoveProjectOutcome;
    await act(async () => {
      outcome = await trigger();
    });

    expect(outcome).toBe("canceled");
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const message = confirmSpy.mock.calls[0]?.[0] ?? "";
    expect(message).toContain('Remove "paseo"?');
    expect(message).not.toContain("from the sidebar");
    expect(message).toContain("Files on disk will not be changed.");
    expect(removeProjectByServer.get(SERVER_ID)).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it("reports workspace and idle agent counts when active workspaces have idle agents", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { trigger, removeProjectByServer, onRemoved } = await mountRemoveProjectHook({
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: PROJECT_ID,
          workspaces: [makeWorkspace({ id: "ws-1", projectId: PROJECT_ID })],
          agents: [
            makeAgent({ serverId: SERVER_ID, id: "a-1", workspaceId: "ws-1", status: "idle" }),
            makeAgent({ serverId: SERVER_ID, id: "a-2", workspaceId: "ws-1", status: "closed" }),
          ],
        },
      ],
    });

    let outcome!: RemoveProjectOutcome;
    await act(async () => {
      outcome = await trigger();
    });

    expect(outcome).toBe("removed");
    const message = confirmSpy.mock.calls[0]?.[0] ?? "";
    expect(message).toContain("1 workspace");
    expect(message).toContain("2 agents");
    expect(message).toContain("close terminals");
    expect(message).toContain("Files on disk will not be changed.");
    expect(removeProjectByServer.get(SERVER_ID)).toHaveBeenCalledWith(PROJECT_ID);
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it("reports running agent counts across hosts and aborts when canceled", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { trigger, removeProjectByServer, onRemoved } = await mountRemoveProjectHook({
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: PROJECT_ID,
          workspaces: [makeWorkspace({ id: "ws-1", projectId: PROJECT_ID })],
          agents: [
            makeAgent({ serverId: SERVER_ID, id: "a-1", workspaceId: "ws-1", status: "running" }),
            makeAgent({ serverId: SERVER_ID, id: "a-2", workspaceId: "ws-1", status: "idle" }),
          ],
        },
        {
          serverId: SECOND_SERVER_ID,
          projectId: SECOND_PROJECT_ID,
          workspaces: [makeWorkspace({ id: "ws-2", projectId: SECOND_PROJECT_ID })],
          agents: [
            makeAgent({
              serverId: SECOND_SERVER_ID,
              id: "b-1",
              workspaceId: "ws-2",
              status: "running",
            }),
          ],
        },
      ],
    });

    let outcome!: RemoveProjectOutcome;
    await act(async () => {
      outcome = await trigger();
    });

    expect(outcome).toBe("canceled");
    const message = confirmSpy.mock.calls[0]?.[0] ?? "";
    expect(message).toContain("2 workspaces");
    expect(message).toContain("stop 2 running agents");
    expect(message).toContain("archiving 3 agents");
    expect(message).toContain("closing terminals");
    expect(removeProjectByServer.get(SERVER_ID)).not.toHaveBeenCalled();
    expect(removeProjectByServer.get(SECOND_SERVER_ID)).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it("inspects active project workspaces as one set, renders localized/plugin/fallback warnings, cancels cleanly, and forces on confirm", async () => {
    const confirmSpy = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const warningsById: Record<string, WorkspaceArchiveWarning[]> = {
      "ws-dirty": [
        {
          code: "worktree.uncommitted_changes",
          params: { files: 2, additions: 4, deletions: 1 },
          message: "2 files have uncommitted changes that will be deleted.",
        },
        {
          message: "Preview is live.",
          plugin: { id: "preview-guard", name: "Preview Guard" },
        },
      ],
      "ws-other": [
        {
          code: "custom.unknown",
          message: "Volume pgdata will be erased.",
        },
      ],
    };

    const { trigger, removeProjectByServer, inspectByServer, onRemoved } =
      await mountRemoveProjectHook({
        hosts: [
          {
            serverId: SERVER_ID,
            projectId: PROJECT_ID,
            workspaceArchiveWarnings: true,
            workspaces: [
              makeWorkspace({ id: "ws-dirty", projectId: PROJECT_ID, name: "fix-auth" }),
              makeWorkspace({ id: "ws-other", projectId: PROJECT_ID, name: "db-branch" }),
            ],
            inspectWorkspaceArchiveImpl: async (workspaceIds) => ({
              requestId: "inspect-proj",
              results: workspaceIds.map((workspaceId) => ({
                workspaceId,
                warnings: warningsById[workspaceId] ?? [],
                error: null,
              })),
              error: null,
            }),
          },
        ],
      });

    let canceledOutcome!: RemoveProjectOutcome;
    await act(async () => {
      canceledOutcome = await trigger();
    });

    expect(canceledOutcome).toBe("canceled");
    expect(inspectByServer.get(SERVER_ID)).toHaveBeenCalledWith(["ws-dirty", "ws-other"]);
    const message = confirmSpy.mock.calls[0]?.[0] ?? "";
    expect(message).toContain(
      "fix-auth: 2 uncommitted files will be permanently deleted (4 added lines, 1 deleted line), Preview Guard: Preview is live.",
    );
    expect(message).toContain("db-branch: Volume pgdata will be erased.");
    expect(message).not.toContain("Files on disk will not be changed.");
    expect(removeProjectByServer.get(SERVER_ID)).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();

    let confirmedOutcome!: RemoveProjectOutcome;
    await act(async () => {
      confirmedOutcome = await trigger();
    });

    expect(confirmedOutcome).toBe("removed");
    expect(removeProjectByServer.get(SERVER_ID)).toHaveBeenCalledWith(PROJECT_ID, { force: true });
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it("reopens the confirm dialog with new warnings and retries forced on a mid-flight block", async () => {
    const confirmSpy = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);
    let attempts = 0;

    const { trigger, removeProjectByServer, onRemoved } = await mountRemoveProjectHook({
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: PROJECT_ID,
          workspaceArchiveWarnings: true,
          workspaces: [makeWorkspace({ id: "ws-race", projectId: PROJECT_ID, name: "race-wt" })],
          removeProjectImpl: async (_projectId, options) => {
            attempts += 1;
            const force = typeof options === "object" ? options.force : false;
            if (!force) {
              throw new ProjectRemoveBlockedError(
                "1 file has uncommitted changes that will be deleted.",
                {
                  projectId: PROJECT_ID,
                  removedWorkspaceIds: [],
                  blocked: [
                    {
                      workspaceId: "ws-race",
                      warnings: [
                        {
                          code: "worktree.uncommitted_changes",
                          params: { files: 1, additions: 1, deletions: 0 },
                          message: "1 file has uncommitted changes that will be deleted.",
                        },
                      ],
                    },
                  ],
                },
              );
            }
            return { removedWorkspaceIds: ["ws-race"] };
          },
        },
      ],
    });

    let outcome!: RemoveProjectOutcome;
    await act(async () => {
      outcome = await trigger();
    });

    expect(outcome).toBe("removed");
    expect(attempts).toBe(2);
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(confirmSpy.mock.calls[0]?.[0]).not.toContain("uncommitted file");
    expect(confirmSpy.mock.calls[1]?.[0]).toContain(
      "race-wt: 1 uncommitted file will be permanently deleted (1 added line)",
    );
    expect(removeProjectByServer.get(SERVER_ID)).toHaveBeenNthCalledWith(1, PROJECT_ID, {
      force: false,
    });
    expect(removeProjectByServer.get(SERVER_ID)).toHaveBeenNthCalledWith(2, PROJECT_ID, {
      force: true,
    });
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it("cancels cleanly without forcing when the reopened mid-flight confirm dialog is dismissed", async () => {
    const confirmSpy = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);

    const { trigger, removeProjectByServer, onRemoved } = await mountRemoveProjectHook({
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: PROJECT_ID,
          workspaceArchiveWarnings: true,
          workspaces: [makeWorkspace({ id: "ws-race", projectId: PROJECT_ID, name: "race-wt" })],
          removeProjectImpl: async () => {
            throw new ProjectRemoveBlockedError(
              "1 file has uncommitted changes that will be deleted.",
              {
                projectId: PROJECT_ID,
                removedWorkspaceIds: [],
                blocked: [
                  {
                    workspaceId: "ws-race",
                    warnings: [
                      {
                        code: "worktree.uncommitted_changes",
                        params: { files: 1, additions: 1, deletions: 0 },
                        message: "1 file has uncommitted changes that will be deleted.",
                      },
                    ],
                  },
                ],
              },
            );
          },
        },
      ],
    });

    let outcome!: RemoveProjectOutcome;
    await act(async () => {
      outcome = await trigger();
    });

    expect(outcome).toBe("canceled");
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(removeProjectByServer.get(SERVER_ID)).toHaveBeenCalledTimes(1);
    expect(removeProjectByServer.get(SERVER_ID)).toHaveBeenCalledWith(PROJECT_ID, { force: false });
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it("surfaces an inspect failure toast without opening the dialog or removing the project", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const { trigger, removeProjectByServer, onRemoved } = await mountRemoveProjectHook({
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: PROJECT_ID,
          workspaceArchiveWarnings: true,
          workspaces: [makeWorkspace({ id: "ws-1", projectId: PROJECT_ID, name: "main" })],
          inspectWorkspaceArchiveImpl: async () => ({
            requestId: "inspect-fail",
            results: [],
            error: "archive check failed",
          }),
        },
      ],
    });

    let outcome!: RemoveProjectOutcome;
    await act(async () => {
      outcome = await trigger();
    });

    expect(outcome).toBe("failed");
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(removeProjectByServer.get(SERVER_ID)).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();
    await expect.poll(() => document.body.textContent).toContain("archive check failed");
  });

  it("uses the warning-only confirmation message when a mid-flight block returns for a project with zero cached workspaces", async () => {
    const confirmSpy = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);

    const { trigger, removeProjectByServer, onRemoved } = await mountRemoveProjectHook({
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: PROJECT_ID,
          workspaceArchiveWarnings: true,
          workspaces: [],
          removeProjectImpl: async (_projectId, options) => {
            const force = typeof options === "object" ? options.force : false;
            if (!force) {
              throw new ProjectRemoveBlockedError(
                "1 file has uncommitted changes that will be deleted.",
                {
                  projectId: PROJECT_ID,
                  removedWorkspaceIds: [],
                  blocked: [
                    {
                      workspaceId: "ws-unseen",
                      warnings: [
                        {
                          code: "worktree.uncommitted_changes",
                          params: { files: 1, additions: 3, deletions: 0 },
                          message: "1 file has uncommitted changes that will be deleted.",
                        },
                      ],
                    },
                  ],
                },
              );
            }
            return { removedWorkspaceIds: ["ws-unseen"] };
          },
        },
      ],
    });

    let outcome!: RemoveProjectOutcome;
    await act(async () => {
      outcome = await trigger();
    });

    expect(outcome).toBe("removed");
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    const retryMessage = confirmSpy.mock.calls[1]?.[0] ?? "";
    expect(retryMessage).toContain('Remove "paseo"?');
    expect(retryMessage).toContain(
      "ws-unseen: 1 uncommitted file will be permanently deleted (3 added lines)",
    );
    expect(retryMessage).not.toContain("Files on disk will not be changed.");
    expect(removeProjectByServer.get(SERVER_ID)).toHaveBeenNthCalledWith(2, PROJECT_ID, {
      force: true,
    });
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it("shows the host error message in a toast when project removal keeps the project after failed disposal", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const hostError = "Couldn't delete /tmp/wt-stuck: teardown failed. The project was kept.";

    const { trigger, onRemoved } = await mountRemoveProjectHook({
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: PROJECT_ID,
          workspaceArchiveWarnings: true,
          workspaces: [makeWorkspace({ id: "ws-stuck", projectId: PROJECT_ID, name: "wt-stuck" })],
          removeProjectImpl: async () => {
            throw new Error(hostError);
          },
        },
      ],
    });

    let outcome!: RemoveProjectOutcome;
    await act(async () => {
      outcome = await trigger();
    });

    expect(outcome).toBe("failed");
    expect(onRemoved).not.toHaveBeenCalled();
    await expect.poll(() => document.body.textContent).toContain(hostError);
  });
});
