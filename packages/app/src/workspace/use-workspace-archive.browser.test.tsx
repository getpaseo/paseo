import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { clearWorkspaceArchivePending } from "@/contexts/session-workspace-upserts";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { TURN_LIVENESS_IDLE, type TurnLiveness } from "@/timeline/turn-liveness";
import type { HostProfile } from "@/types/host-connection";
import { useWorkspaceArchive } from "@/workspace/use-workspace-archive";
import { useWorkspaceArchiveAction } from "@/workspace/use-workspace-archive-action";
import { workspaceRef } from "@/workspace/ref";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_ID = "srv-archive-hook";
const WORKSPACE_ID = "ws-archive-1";

function makeHost(): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
  return {
    serverId: SERVER_ID,
    label: "Local",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWorkspace(input: {
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  diffStat?: WorkspaceDescriptor["diffStat"];
}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: WORKSPACE_ID,
    projectId: "prj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/repo/paseo",
    workspaceDirectory: "/repo/paseo/ws-1",
    projectKind: "git",
    workspaceKind: input.workspaceKind,
    name: "feature-branch",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: input.diffStat ?? null,
    scripts: [],
  };
}

function makeAgent(input: { id: string; status?: Agent["status"]; turn?: TurnLiveness }): Agent {
  const now = new Date("2026-12-10T00:00:00.000Z");
  return {
    serverId: SERVER_ID,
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
    cwd: "/repo/paseo/ws-1",
    workspaceId: WORKSPACE_ID,
    model: null,
    parentAgentId: null,
    labels: {},
  };
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <CoreRegistriesProvider>
        <ToastProvider>{children}</ToastProvider>
      </CoreRegistriesProvider>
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
  clearWorkspaceArchivePending({ serverId: SERVER_ID, workspaceId: WORKSPACE_ID });
  act(() => {
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    };
    runtime.setHostsAndSync([]);
    useSessionStore.getState().clearSession(SERVER_ID);
  });
});

async function mountArchiveHook(input: {
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  diffStat?: WorkspaceDescriptor["diffStat"];
  isDirty?: boolean;
  aheadOfOrigin?: number;
  agents?: Agent[];
}) {
  const archiveWorkspace = vi.fn(async () => ({
    requestId: "req-1",
    workspaceId: WORKSPACE_ID,
    archivedAt: "2026-12-10T00:00:00.000Z",
    error: null,
  }));
  const getCheckoutStatus = vi.fn(async () => ({
    cwd: "/repo/paseo/ws-1",
    requestId: "git-1",
    isGit: true,
    isPaseoOwnedWorktree: input.workspaceKind === "worktree",
    repoRoot: "/repo/paseo/ws-1",
    currentBranch: "feature-branch",
    isDirty: input.isDirty ?? false,
    baseRef: "main",
    aheadBehind: { ahead: input.aheadOfOrigin ?? 0, behind: 0 },
    aheadOfOrigin: input.aheadOfOrigin ?? 0,
    behindOfOrigin: 0,
    hasRemote: true,
    remoteUrl: "git@example.com:me/paseo.git",
    error: null,
  }));
  const client = {
    isConnected: true,
    getLastServerInfoMessage: () => null,
    supportsBackgroundWorkspaces: () => false,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    archiveWorkspace,
    undoWorkspaceArchive: vi.fn(async () => {}),
    getCheckoutStatus,
  } as unknown as DaemonClient;

  const workspace = makeWorkspace({
    workspaceKind: input.workspaceKind,
    diffStat: input.diffStat,
  });

  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    controllers: Map<string, HostRuntimeController>;
  };

  act(() => {
    runtime.setHostsAndSync([makeHost()]);
    const controller = runtime.controllers.get(SERVER_ID) as unknown as {
      updateSnapshot: (patch: Record<string, unknown>) => void;
    };
    controller?.updateSnapshot({ connectionStatus: "online", client });
    useSessionStore.getState().initializeSession(SERVER_ID, client, 1);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "localhost",
      version: "0.21.0",
      features: { workspaceArchiveUndo: true },
    });
    seedSessionWorkspaces(SERVER_ID, new Map([[workspace.id, workspace]]));
    useSessionStore
      .getState()
      .setAgents(SERVER_ID, new Map((input.agents ?? []).map((agent) => [agent.id, agent])));
  });

  const onArchiveStarted = vi.fn();
  let trigger!: () => void;

  function Harness() {
    const controller = useWorkspaceArchive({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      workspaceKind: input.workspaceKind,
      workspaceDirectory: workspace.workspaceDirectory,
      name: workspace.name,
      diffStat: workspace.diffStat,
      onArchiveStarted,
    });
    trigger = controller.archive;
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
    archiveWorkspace,
    onArchiveStarted,
  };
}

describe("useWorkspaceArchive running-agent confirmations", () => {
  it("archives an idle local-directory workspace without prompting", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const { trigger, archiveWorkspace, onArchiveStarted } = await mountArchiveHook({
      workspaceKind: "local_checkout",
      agents: [makeAgent({ id: "a-idle", status: "idle" })],
    });

    await act(async () => {
      trigger();
    });

    expect(confirmSpy).not.toHaveBeenCalled();
    await expect.poll(() => archiveWorkspace.mock.calls.length).toBe(1);
    expect(onArchiveStarted).toHaveBeenCalledTimes(1);
  });

  it("prompts for a local-directory workspace with a running agent and aborts when canceled", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { trigger, archiveWorkspace, onArchiveStarted } = await mountArchiveHook({
      workspaceKind: "local_checkout",
      agents: [makeAgent({ id: "a-run", status: "running" })],
    });

    await act(async () => {
      trigger();
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('Archive "feature-branch"?');
    expect(confirmSpy.mock.calls[0]?.[0]).toContain("1 running agent will be stopped");
    expect(archiveWorkspace).not.toHaveBeenCalled();
    expect(onArchiveStarted).not.toHaveBeenCalled();
  });

  it("archives a local-directory workspace with a running agent when confirmed", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { trigger, archiveWorkspace, onArchiveStarted } = await mountArchiveHook({
      workspaceKind: "local_checkout",
      agents: [makeAgent({ id: "a-run", status: "running" })],
    });

    await act(async () => {
      trigger();
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    await expect.poll(() => archiveWorkspace.mock.calls.length).toBe(1);
    expect(onArchiveStarted).toHaveBeenCalledTimes(1);
  });

  it("prompts for a clean worktree when an agent is running", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { trigger, archiveWorkspace } = await mountArchiveHook({
      workspaceKind: "worktree",
      isDirty: false,
      aheadOfOrigin: 0,
      agents: [makeAgent({ id: "a-run", status: "running" })],
    });

    await act(async () => {
      trigger();
    });

    await expect.poll(() => confirmSpy.mock.calls.length).toBe(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain("1 running agent will be stopped");
    expect(archiveWorkspace).not.toHaveBeenCalled();
  });

  it("combines git risk and running-agent warnings into a single dialog for a dirty worktree", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { trigger, archiveWorkspace } = await mountArchiveHook({
      workspaceKind: "worktree",
      isDirty: true,
      aheadOfOrigin: 2,
      diffStat: { additions: 5, deletions: 1 },
      agents: [
        makeAgent({ id: "a-1", status: "running" }),
        makeAgent({ id: "a-2", status: "running" }),
      ],
    });

    await act(async () => {
      trigger();
    });

    await expect.poll(() => archiveWorkspace.mock.calls.length).toBe(1);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const message = confirmSpy.mock.calls[0]?.[0] ?? "";
    expect(message).toContain("Uncommitted changes (5 added lines, 1 deleted line)");
    expect(message).toContain("2 unpushed commits");
    expect(message).toContain("2 running agents will be stopped");
  });

  it("archives the explicitly targeted workspace ref rather than the route selection", async () => {
    const archiveWorkspace = vi.fn(async () => ({
      requestId: "req-explicit",
      workspaceId: WORKSPACE_ID,
      archivedAt: "2026-12-10T00:00:00.000Z",
      error: null,
    }));
    const client = {
      isConnected: true,
      getLastServerInfoMessage: () => null,
      supportsBackgroundWorkspaces: () => false,
      on: () => () => {},
      subscribeRawMessages: () => () => {},
      observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
      archiveWorkspace,
      undoWorkspaceArchive: vi.fn(async () => {}),
    } as unknown as DaemonClient;

    const target = makeWorkspace({ workspaceKind: "local_checkout" });
    const other: WorkspaceDescriptor = {
      ...target,
      id: "ws-other",
      workspaceDirectory: "/repo/paseo/ws-other",
      name: "other-branch",
    };

    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
      controllers: Map<string, HostRuntimeController>;
    };
    act(() => {
      runtime.setHostsAndSync([makeHost()]);
      const controller = runtime.controllers.get(SERVER_ID) as unknown as {
        updateSnapshot: (patch: Record<string, unknown>) => void;
      };
      controller?.updateSnapshot({ connectionStatus: "online", client });
      useSessionStore.getState().initializeSession(SERVER_ID, client, 1);
      useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
        serverId: SERVER_ID,
        hostname: "localhost",
        version: "0.21.0",
        features: { workspaceArchiveUndo: true },
      });
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [target.id, target],
          [other.id, other],
        ]),
      );
      useSessionStore.getState().setAgents(SERVER_ID, new Map());
    });

    const actionRef: { current: ReturnType<typeof useWorkspaceArchiveAction> | null } = {
      current: null,
    };
    function Harness() {
      actionRef.current = useWorkspaceArchiveAction(workspaceRef(SERVER_ID, WORKSPACE_ID));
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <Providers>
          <Harness />
        </Providers>,
      );
    });

    expect(actionRef.current?.canArchive).toBe(true);
    let started = false;
    await act(async () => {
      started = actionRef.current?.archive() ?? false;
    });
    expect(started).toBe(true);
    await expect.poll(() => archiveWorkspace.mock.calls.length).toBe(1);
    expect(archiveWorkspace).toHaveBeenCalledWith(WORKSPACE_ID);
  });
});
