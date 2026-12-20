import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import { HostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { useWorkspaceRecovery, type WorkspaceRecoveryController } from "./use-workspace-recovery";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-recovery";
const WORKSPACE_A = workspaceRef(SERVER_ID, "ws-a");
const WORKSPACE_B = workspaceRef(SERVER_ID, "ws-b");
const queryClient = new QueryClient();
const noop = () => {};

let root: Root | null = null;
let runtimeStore: HostRuntimeStore | null = null;
let recovery: WorkspaceRecoveryController | null = null;

const EMPTY_SYNC = { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] };
const EMPTY_PAGE = { hasMore: false, nextCursor: null, prevCursor: null };

/** An observation of an empty directory. */
function emptyObservation<T>(subscriptionId: string, directory: T) {
  return () => ({
    subscriptionId,
    ready: Promise.resolve({ subscriptionId, ...directory }),
    subscribe: () => noop,
    release: async () => {},
  });
}

/** A host where every workspace is archived, and unarchiving one fails. */
function archivedWorkspacesClient(): DaemonClient {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1/workspace-recovery",
    clientId: "workspace-recovery-test",
    reconnect: { enabled: false },
  });
  const workspaces = { entries: [], emptyProjects: [], pageInfo: EMPTY_PAGE, sync: EMPTY_SYNC };
  const agents = { entries: [], pageInfo: EMPTY_PAGE, sync: EMPTY_SYNC };
  Object.assign(client, {
    connect: async () => {},
    close: async () => {},
    setReconnectEnabled: noop,
    measureLatency: async () => 5,
    ping: async () => ({ rttMs: 5 }),
    getConnectionState: () => ({ status: "connected" as const }),
    subscribeConnectionStatus: (listener: (state: { status: "connected" }) => void) => {
      listener({ status: "connected" });
      return noop;
    },
    getLastServerInfoMessage: () => null,
    listProjects: async () => ({ requestId: "projects", projects: [], sync: EMPTY_SYNC }),
    observeEvents: emptyObservation("events", {}),
    fetchWorkspaces: async () => ({ requestId: "workspaces", ...workspaces }),
    observeWorkspaces: emptyObservation("workspaces", workspaces),
    fetchAgents: async () => ({ requestId: "agents", ...agents }),
    observeAgents: emptyObservation("agents", agents),
    inspectWorkspaceRecovery: async (workspaceId: string) => ({
      kind: "recoverable" as const,
      workspaceId,
      workspaceName: workspaceId,
      action: "unarchive" as const,
      branch: null,
    }),
    restoreWorkspace: async () => {
      throw new Error("could not unarchive");
    },
  });
  return client;
}

/** An app host runtime of its own, connected to the daemon through `client`. */
async function connectRuntime(client: DaemonClient): Promise<HostRuntimeStore> {
  const data = new Map<string, string>();
  const store = new HostRuntimeStore({
    storage: {
      getItem: async (key) => data.get(key) ?? null,
      setItem: async (key, value) => {
        data.set(key, value);
      },
      removeItem: async (key) => {
        data.delete(key);
      },
    },
    deps: {
      getClientId: async () => "workspace-recovery-test",
      createClient: () => client,
      connectToDaemon: async () => ({ client, serverId: SERVER_ID, hostname: "host" }),
      mountClientHandlers: () => noop,
    },
  });
  store.syncHosts([
    {
      serverId: SERVER_ID,
      label: "host",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [
        { id: "conn-direct", type: "directTcp", endpoint: "127.0.0.1:1", useTls: false },
      ],
      preferredConnectionId: "conn-direct",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
  ]);
  await expect.poll(() => store.getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
  useSessionStore.getState().initializeSession(SERVER_ID, client, 1);
  useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "host",
    version: "0.22.0",
    features: { workspaceRecovery: true },
  });
  return store;
}

function Harness({ workspace }: { workspace: WorkspaceRef }) {
  recovery = useWorkspaceRecovery({ workspace, enabled: true });
  return null;
}

function render(store: HostRuntimeStore, workspace: WorkspaceRef) {
  root ??= createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <HostRuntimeStoreProvider store={store}>
        <QueryClientProvider client={queryClient}>
          <Harness workspace={workspace} />
        </QueryClientProvider>
      </HostRuntimeStoreProvider>,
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
  runtimeStore?.dispose();
  useSessionStore.getState().clearSession(SERVER_ID);
  queryClient.clear();
  root = null;
  runtimeStore = null;
  recovery = null;
});

describe("useWorkspaceRecovery rebound to another workspace", () => {
  it("shows one workspace's unarchive failure only on that workspace", async () => {
    const store = await connectRuntime(archivedWorkspacesClient());
    runtimeStore = store;

    render(store, WORKSPACE_A);
    await untilPhase("ready");
    act(() => recovery?.unarchive());
    await untilPhase("failed");

    render(store, WORKSPACE_B);
    await untilPhase("ready");
    expect(recovery?.state).toMatchObject({ error: null });

    render(store, WORKSPACE_A);
    await untilPhase("failed");
  });
});
