import { DaemonClient, type ConnectionState } from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { expect, vi } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import { HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { releasable } from "@/test/releasable";

// For component tests that need a host runtime online with a fake client.

const noop = () => {};
const SYNC = { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] };
const PAGE = { hasMore: false, nextCursor: null, prevCursor: null };

function observe<T>(subscriptionId: string, snapshot: T) {
  return () => ({
    subscriptionId,
    ready: Promise.resolve({ subscriptionId, ...snapshot }),
    subscribe: () => noop,
    ...releasable(),
  });
}

/** The connection of a fake host. Every reader and listener of its client sees the same state. */
export function createHostConnection() {
  let state: ConnectionState = { status: "connected" };
  const listeners = new Set<(state: ConnectionState) => void>();
  return {
    getState: () => state,
    subscribe(listener: (state: ConnectionState) => void) {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    disconnect() {
      state = { status: "disconnected", reason: "offline" };
      for (const listener of listeners) listener(state);
    },
    connecting(attempt = 1) {
      state = { status: "connecting", attempt };
      for (const listener of listeners) listener(state);
    },
    reconnect() {
      state = { status: "connected" };
      for (const listener of listeners) listener(state);
    },
  };
}

/**
 * A client whose host has nothing and stays connected until `connection` is disconnected.
 * `answers` replaces any of its requests.
 */
export function createConnectedHostClient(input: {
  serverId: string;
  features?: ServerInfoStatusPayload["features"];
  connection?: ReturnType<typeof createHostConnection>;
  answers?: Partial<DaemonClient>;
}): DaemonClient {
  const connection = input.connection ?? createHostConnection();
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1/connected-host",
    clientId: "connected-host-test",
    reconnect: { enabled: false },
  });
  const workspaces = {
    requestId: "workspaces",
    entries: [],
    emptyProjects: [],
    pageInfo: PAGE,
    sync: SYNC,
  };
  const agents = { requestId: "agents", entries: [], pageInfo: PAGE, sync: SYNC };
  const emptyHost = {
    connect: async () => {},
    close: async () => {},
    setReconnectEnabled: noop,
    measureLatency: async () => 5,
    ping: async () => ({
      requestId: "ping",
      clientSentAt: 0,
      serverReceivedAt: 0,
      serverSentAt: 0,
      rttMs: 5,
    }),
    getConnectionState: connection.getState,
    subscribeConnectionStatus: connection.subscribe,
    getLastServerInfoMessage: () => ({
      status: "server_info" as const,
      serverId: input.serverId,
      hostname: "host",
      version: "0.23.0",
      features: input.features,
    }),
    listProjects: async () => ({ requestId: "projects", projects: [], sync: SYNC }),
    observeEvents: observe("events", { requestId: "events" }),
    observeWorkspaces: observe("workspaces", workspaces),
    observeAgents: observe("agents", agents),
  } satisfies Partial<DaemonClient>;
  Object.defineProperty(client, "isConnected", {
    get: () => connection.getState().status === "connected",
  });
  return Object.assign(client, emptyHost, input.answers);
}

/** An app host runtime of its own, online with `client`. Dispose it after the test. */
export async function connectHostRuntime(input: {
  serverId: string;
  client: DaemonClient;
}): Promise<HostRuntimeStore> {
  const { serverId, client } = input;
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
      getClientId: async () => "connected-host-test",
      createClient: () => client,
      connectToDaemon: async () => ({ client, serverId, hostname: "host" }),
      mountClientHandlers: () => noop,
    },
  });
  store.syncHosts([
    {
      serverId,
      label: "Local",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [
        { id: "conn-direct", type: "directTcp", endpoint: "127.0.0.1:1", useTls: false },
      ],
      preferredConnectionId: "conn-direct",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  ]);
  // Restoring the cached directory replaces every agent, so it must finish before a test adds its own.
  await vi.waitFor(() => {
    expect(store.getSnapshot(serverId)?.connectionStatus).toBe("online");
    expect(useSessionStore.getState().sessions[serverId]?.hasRestoredCachedDirectory).toBe(true);
  });
  return store;
}
