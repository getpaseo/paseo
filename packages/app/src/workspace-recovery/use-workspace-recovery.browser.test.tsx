import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { HostProfile } from "@/types/host-connection";
import { useWorkspaceRecovery, type WorkspaceRecoveryController } from "./use-workspace-recovery";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-recovery";
const queryClient = new QueryClient();

let root: Root | null = null;
let recovery: WorkspaceRecoveryController | null = null;

/** A host where every workspace is archived, and unarchiving `ws-a` fails. */
const client = {
  isConnected: true,
  getLastServerInfoMessage: () => null,
  on: () => () => {},
  subscribeRawMessages: () => () => {},
  observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
  listLabels: async () => ({ labels: [] }),
  listProjects: async () => ({ projects: [] }),
  fetchWorkspaces: async () => ({ workspaces: [] }),
  fetchAgents: async () => ({ agents: [] }),
  inspectWorkspaceRecovery: async (workspaceId: string) => ({
    kind: "recoverable" as const,
    workspaceId,
    workspaceName: workspaceId,
    action: "unarchive" as const,
    branch: null,
  }),
  restoreWorkspace: async () => {
    throw new Error("could not unarchive ws-a");
  },
} as unknown as DaemonClient;

interface FakeRuntimeStore {
  setHostsAndSync: (hosts: HostProfile[]) => void;
  controllers: Map<string, { updateSnapshot: (patch: Record<string, unknown>) => void }>;
}

function connectHost() {
  const now = "2026-12-20T00:00:00.000Z";
  const runtime = getHostRuntimeStore() as unknown as FakeRuntimeStore;
  runtime.setHostsAndSync([
    {
      serverId: SERVER_ID,
      label: SERVER_ID,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  runtime.controllers.get(SERVER_ID)?.updateSnapshot({ connectionStatus: "online", client });
  useSessionStore.getState().initializeSession(SERVER_ID, client, 1);
  useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: SERVER_ID,
    version: "0.22.0",
    features: { workspaceRecovery: true },
  });
}

function Harness({ workspaceId }: { workspaceId: string }) {
  recovery = useWorkspaceRecovery({ serverId: SERVER_ID, workspaceId, enabled: true });
  return null;
}

function render(workspaceId: string) {
  root ??= createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <Harness workspaceId={workspaceId} />
      </QueryClientProvider>,
    ),
  );
}

async function untilPhase(phase: string) {
  await expect
    .poll(async () => {
      await act(async () => {});
      return recovery?.state.kind === "recoverable" ? recovery.state.phase : recovery?.state.kind;
    })
    .toBe(phase);
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  recovery = null;
  queryClient.clear();
  act(() => {
    (getHostRuntimeStore() as unknown as FakeRuntimeStore).setHostsAndSync([]);
    useSessionStore.getState().clearSession(SERVER_ID);
  });
});

describe("useWorkspaceRecovery rebound to another workspace", () => {
  it("shows one workspace's unarchive failure only on that workspace", async () => {
    act(() => connectHost());

    render("ws-a");
    await untilPhase("ready");
    act(() => recovery?.unarchive());
    await untilPhase("failed");

    render("ws-b");
    await untilPhase("ready");
    expect(recovery?.state).toMatchObject({ error: null });

    render("ws-a");
    await untilPhase("failed");
  });
});
