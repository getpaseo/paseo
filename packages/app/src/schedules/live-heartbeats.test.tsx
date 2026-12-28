/**
 * @vitest-environment jsdom
 */
import { formatSyncPartitionKey, LiveHeartbeatCollection } from "@getpaseo/client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { IDBKeyRange as FakeIDBKeyRange, indexedDB as fakeIndexedDb } from "fake-indexeddb";
import { useEffect, type PropsWithChildren } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { queryClient } from "@/data/query-client";
import { useScheduleMutations } from "@/hooks/use-schedule-mutations";
import {
  HostRuntimeStore,
  HostRuntimeStoreProvider,
  useHostRuntimeStore,
} from "@/runtime/host-runtime";
import { ReplicaCache } from "@/runtime/replica-cache";
import { REPLICA_ROW_STORE_SCHEMA_VERSION } from "@/runtime/replica-cache/row-store";
import { createIndexedDbReplicaRowStore } from "@/runtime/replica-cache/row-store.web";
import { subscriptionFixture } from "@/runtime/subscription-fixture";
import { toDaemonServerInfo, useSessionStore } from "@/stores/session-store";
import { hostRuntimeSyncHost, type HostRuntimeSyncSource } from "@/sync";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import {
  connectDaemonClient,
  createMemoryCollectionBackend,
  createSyncTestHost,
  settle,
  syncRequests,
  syncRoute,
  type SyncTestRoute,
} from "@/test/sync-host";
import { summarizeAgentHeartbeats } from "./agent-heartbeats";
import {
  createLiveHeartbeatsStore,
  liveHeartbeatsStoreOf,
  LiveHeartbeatsHost,
  useAgentHeartbeats,
} from "./live-heartbeats";

const AGENT_A = "11111111-1111-4111-8111-111111111111";
const AGENT_B = "22222222-2222-4222-8222-222222222222";

function heartbeatIds(list: readonly ScheduleSummary[] | undefined): string[] | undefined {
  return list?.map((h) => h.id);
}

function useAgentHeartbeatsWithDirectory(serverId: string, agentId: string) {
  const runtime = useHostRuntimeStore();
  useEffect(() => runtime.acquireDirectoryDemand(serverId), [runtime, serverId]);
  return useAgentHeartbeats(serverId, agentId);
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  cleanup();
  for (const step of cleanups.splice(0).toReversed()) await step();
  queryClient.clear();
});

function makeHeartbeat(
  id: string,
  agentId: string,
  overrides: Partial<ScheduleSummary> = {},
): ScheduleSummary {
  return {
    id,
    name: `Heartbeat ${id}`,
    prompt: "Check upstream",
    cadence: { type: "cron", expression: "0 8 * * *" },
    target: { type: "agent", agentId },
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    nextRunAt: "2026-12-30T08:00:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    ...overrides,
  };
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: async (key: string) => map.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: async (key: string) => {
      map.delete(key);
    },
  };
}

async function createRuntimeWithLiveHeartbeats(options: {
  serverId: string;
  initialHeartbeats: ScheduleSummary[];
  features?: Record<string, boolean>;
  extraRoutes?: SyncTestRoute<undefined>[];
}) {
  let heartbeats = [...options.initialHeartbeats];
  const backend = createMemoryCollectionBackend({
    resource: LiveHeartbeatCollection,
    read: async () => ({ items: heartbeats, meta: null }),
  });
  const host = createSyncTestHost({
    routes: [
      syncRoute({ resource: LiveHeartbeatCollection, backend }),
      ...(options.extraRoutes ?? []),
    ],
    features: { liveHeartbeats: true, ...options.features },
  });
  const client = await connectDaemonClient(host, undefined);
  const store = new HostRuntimeStore({
    storage: createMemoryStorage(),
    deps: {
      getClientId: async () => "live-hb-test-client",
      createClient: () => client,
      connectToDaemon: async () => ({ client, serverId: options.serverId, hostname: "host" }),
      mountClientHandlers: () => () => {},
    },
  });
  cleanups.push(async () => {
    store.dispose();
    await client.close();
    await host.close();
    backend.close();
    useSessionStore.getState().clearSession(options.serverId);
  });

  await store.upsertDirectConnection({
    serverId: options.serverId,
    endpoint: "127.0.0.1:1",
    existingClient: client,
  });
  await waitFor(() => expect(store.getSnapshot(options.serverId)?.connectionStatus).toBe("online"));
  // Publish serverInfo into session store as the runtime does on handshake.
  const info = client.getLastServerInfoMessage();
  if (info) {
    useSessionStore.getState().updateSessionServerInfo(options.serverId, toDaemonServerInfo(info));
  }

  function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={store}>
          <LiveHeartbeatsHost />
          {children}
        </HostRuntimeStoreProvider>
      </QueryClientProvider>
    );
  }

  return {
    store,
    client,
    host,
    backend,
    Wrapper,
    async setHeartbeats(next: ScheduleSummary[]) {
      heartbeats = [...next];
      await backend.notifyChanged({});
      await backend.flush({});
    },
  };
}

function setDocumentVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("LiveHeartbeatCollection app integration", () => {
  it("hydrates cached live heartbeats from ReplicaCache before handshake via the production host adapter", async () => {
    const previousIndexedDb = globalThis.indexedDB;
    const previousIdbKeyRange = globalThis.IDBKeyRange;
    globalThis.indexedDB = fakeIndexedDb;
    globalThis.IDBKeyRange = FakeIDBKeyRange;
    cleanups.push(() => {
      globalThis.indexedDB = previousIndexedDb;
      globalThis.IDBKeyRange = previousIdbKeyRange;
    });

    const serverId = "srv-cold-hb";
    const rowStore = createIndexedDbReplicaRowStore({
      databaseName: `live-heartbeats-cold-${crypto.randomUUID()}`,
      schemaVersion: REPLICA_ROW_STORE_SCHEMA_VERSION,
    });
    const cache = new ReplicaCache(rowStore, {
      appVersion: "0.23.0",
      clearLegacyCache: async () => undefined,
    });
    cache.setHosts([serverId]);
    const cached = makeHeartbeat("hb-cached", AGENT_A);
    const key = formatSyncPartitionKey(LiveHeartbeatCollection, {});
    cache.commitSyncRow(serverId, key, {
      accountId: null,
      cursor: { epoch: "ep-1", afterSeq: 1 },
      hasOlder: false,
      state: { items: [{ seq: 1, value: cached }], meta: null },
    });
    await cache.flush();

    // Fresh cache & runtime source with NO client connected (pre-handshake),
    // routed through production `hostRuntimeSyncHost` -> `createLiveHeartbeatsStore`.
    const coldCache = new ReplicaCache(rowStore, {
      appVersion: "0.23.0",
      clearLegacyCache: async () => undefined,
    });
    coldCache.setHosts([serverId]);
    const runtimeSource: HostRuntimeSyncSource = {
      getClient: () => null,
      subscribe: () => () => {},
      readCachedSyncRowSync: (id, partitionKey) => coldCache.readSyncRowSync(id, partitionKey),
      readCachedSyncRow: (id, partitionKey) => coldCache.readSyncRow(id, partitionKey),
    };
    const store = createLiveHeartbeatsStore(hostRuntimeSyncHost(serverId, runtimeSource));

    const release = store.subscribe(() => {});
    cleanups.push(release);
    await waitFor(() => expect(store.getSnapshot().status).toBe("stale"));
    expect(store.getSnapshot().data?.items).toEqual([cached]);
  });

  it("evicts removed hosts from the registry while keeping snapshots when the app hides", async () => {
    const serverId = "srv-evict-hb";
    const env = await createRuntimeWithLiveHeartbeats({
      serverId,
      initialHeartbeats: [makeHeartbeat("hb-evict", AGENT_A)],
    });
    cleanups.push(() => setDocumentVisibility("visible"));

    const view = render(null, { wrapper: env.Wrapper });
    const heldStore = liveHeartbeatsStoreOf(serverId, env.store);
    await waitFor(() =>
      expect(heartbeatIds(heldStore.getSnapshot().data?.items)).toEqual(["hb-evict"]),
    );

    // Temporarily hiding the app unsubscribes LiveHeartbeatsHost, keeping the store and stale data.
    act(() => setDocumentVisibility("hidden"));
    expect(liveHeartbeatsStoreOf(serverId, env.store)).toBe(heldStore);
    expect(heldStore.getSnapshot().status).toBe("stale");
    expect(heartbeatIds(heldStore.getSnapshot().data?.items)).toEqual(["hb-evict"]);
    act(() => setDocumentVisibility("visible"));
    await waitFor(() => expect(heldStore.getSnapshot().status).toBe("ready"));

    // Removing the host evicts its store from the registry so a later host with the same ID
    // starts fresh with no retained pre-handshake snapshot.
    await act(async () => {
      await env.store.removeHost(serverId);
    });
    const freshStore = liveHeartbeatsStoreOf(serverId, env.store);
    expect(freshStore).not.toBe(heldStore);
    expect(freshStore.getSnapshot().data).toBeNull();
    view.unmount();
  });

  it("holds one host subscription across agent unmounts and switches with 0 extra sync requests", async () => {
    const serverId = "srv-switch-hb";
    const env = await createRuntimeWithLiveHeartbeats({
      serverId,
      initialHeartbeats: [
        makeHeartbeat("hb-a", AGENT_A),
        makeHeartbeat("hb-b", AGENT_B, { status: "paused", nextRunAt: null }),
      ],
    });

    const latest: { current: ReturnType<typeof useAgentHeartbeats> | null } = { current: null };
    function PillConsumer({ agentId }: { agentId: string }) {
      latest.current = useAgentHeartbeats(serverId, agentId);
      return null;
    }

    const view = render(<PillConsumer key={AGENT_A} agentId={AGENT_A} />, {
      wrapper: env.Wrapper,
    });
    await waitFor(() => expect(heartbeatIds(latest.current?.heartbeats)).toEqual(["hb-a"]));
    expect(syncRequests(env.host, LiveHeartbeatCollection.prefix)).toHaveLength(1);

    // Unmount Agent A's pill completely (no pill mounted) while LiveHeartbeatsHost stays mounted,
    // then mount Agent B's pill with a paused heartbeat -> still 1 sync request total!
    view.rerender(null);
    await act(settle);
    view.rerender(<PillConsumer key={AGENT_B} agentId={AGENT_B} />);
    await act(settle);
    expect(heartbeatIds(latest.current?.heartbeats)).toEqual(["hb-b"]);
    expect(latest.current?.heartbeats[0]?.status).toBe("paused");
    expect(summarizeAgentHeartbeats(latest.current?.heartbeats ?? [])).toEqual({
      count: 1,
      paused: true,
      nextRunAt: null,
    });

    // Switch back to Agent A -> still 1 total sync request (0 extra requests on switch!).
    view.rerender(<PillConsumer key={AGENT_A} agentId={AGENT_A} />);
    await act(settle);
    expect(heartbeatIds(latest.current?.heartbeats)).toEqual(["hb-a"]);
    expect(syncRequests(env.host, LiveHeartbeatCollection.prefix)).toHaveLength(1);
  });

  it("hides past next-run timestamps while offline/stale and restores when ready", async () => {
    const serverId = "srv-past-hb";
    const pastTime = "2020-01-01T08:00:00.000Z";
    const env = await createRuntimeWithLiveHeartbeats({
      serverId,
      initialHeartbeats: [makeHeartbeat("hb-past", AGENT_A, { nextRunAt: pastTime })],
    });

    const view = renderHook(() => useAgentHeartbeats(serverId, AGENT_A), {
      wrapper: env.Wrapper,
    });
    await waitFor(() => expect(view.result.current.heartbeats).toHaveLength(1));
    expect(view.result.current.isStale).toBe(false);
    expect(
      summarizeAgentHeartbeats(view.result.current.heartbeats, {
        hidePastNextRun: view.result.current.isStale,
      }).nextRunAt,
    ).toBe(pastTime);

    // Drop host connection -> snapshot turns stale -> past nextRunAt is hidden.
    await act(async () => {
      await env.host.connections[0]!.drop();
      await settle();
    });
    await waitFor(() => expect(view.result.current.isStale).toBe(true));
    expect(
      summarizeAgentHeartbeats(view.result.current.heartbeats, {
        hidePastNextRun: view.result.current.isStale,
      }).nextRunAt,
    ).toBeNull();
  });

  it("applies optimistic pause, resume, and delete overlays, releases settled overlays, and rolls back on failure", async () => {
    const serverId = "srv-optimistic-hb";
    let pendingReply: ((message: SessionOutboundMessage) => void) | null = null;
    let pendingRequestId = "";
    const holdRoute = (
      requestType: "schedule/pause" | "schedule/resume" | "schedule/delete",
    ): SyncTestRoute<undefined> => ({
      requestType,
      handle: ({ request, respond }) =>
        new Promise<void>((resolve) => {
          pendingRequestId = (request as { requestId: string }).requestId;
          pendingReply = (message) => {
            respond(message);
            resolve();
          };
        }),
    });

    const env = await createRuntimeWithLiveHeartbeats({
      serverId,
      initialHeartbeats: [makeHeartbeat("hb-1", AGENT_A, { status: "active" })],
      extraRoutes: [
        holdRoute("schedule/pause"),
        holdRoute("schedule/resume"),
        holdRoute("schedule/delete"),
      ],
    });

    const view = renderHook(
      () => ({
        state: useAgentHeartbeats(serverId, AGENT_A),
        mutations: useScheduleMutations({ serverId }),
      }),
      { wrapper: env.Wrapper },
    );
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("active"));

    // Optimistic pause -> immediately shows paused, rolls back when refused via transport.
    const failedPause = expect(view.result.current.mutations.pauseSchedule("hb-1")).rejects.toThrow(
      "denied",
    );
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("paused"));
    await waitFor(() => expect(pendingReply).not.toBeNull());
    pendingReply!({
      type: "schedule/pause/response",
      payload: { requestId: pendingRequestId, schedule: null, error: "denied" },
    });
    pendingReply = null;
    await failedPause;
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("active"));

    // Optimistic pause -> succeeds & settles; verify an independent daemon-side resume updates
    // the pill (proving the pause overlay was genuinely dropped and did not stay stuck).
    const pausedSchedule = makeHeartbeat("hb-1", AGENT_A, { status: "paused", nextRunAt: null });
    const okPause = view.result.current.mutations.pauseSchedule("hb-1");
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("paused"));
    await waitFor(() => expect(pendingReply).not.toBeNull());
    await env.setHeartbeats([pausedSchedule]);
    pendingReply!({
      type: "schedule/pause/response",
      payload: { requestId: pendingRequestId, schedule: pausedSchedule, error: null },
    });
    pendingReply = null;
    await okPause;
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("paused"));

    // Independent daemon-side resume with NO local mutation -> pill follows authoritative active state.
    const activeSchedule = makeHeartbeat("hb-1", AGENT_A, { status: "active" });
    await env.setHeartbeats([activeSchedule]);
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("active"));

    // Independent daemon-side pause -> local optimistic resume settles cleanly.
    await env.setHeartbeats([pausedSchedule]);
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("paused"));
    const okResume = view.result.current.mutations.resumeSchedule("hb-1");
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("active"));
    await waitFor(() => expect(pendingReply).not.toBeNull());
    await env.setHeartbeats([activeSchedule]);
    pendingReply!({
      type: "schedule/resume/response",
      payload: { requestId: pendingRequestId, schedule: activeSchedule, error: null },
    });
    pendingReply = null;
    await okResume;
    await waitFor(() => expect(view.result.current.state.heartbeats[0]?.status).toBe("active"));

    // Optimistic delete -> immediately clears, rolls back on refusal.
    const failedDelete = expect(
      view.result.current.mutations.deleteSchedule("hb-1"),
    ).rejects.toThrow("busy");
    await waitFor(() => expect(view.result.current.state.heartbeats).toHaveLength(0));
    await waitFor(() => expect(pendingReply).not.toBeNull());
    pendingReply!({
      type: "schedule/delete/response",
      payload: { requestId: pendingRequestId, scheduleId: "hb-1", error: "busy" },
    });
    pendingReply = null;
    await failedDelete;
    await waitFor(() => expect(view.result.current.state.heartbeats).toHaveLength(1));
  });

  it("falls back to schedule/list on old daemons and refreshes an open composer on external heartbeat changes and recurring runs", async () => {
    const serverId = "srv-old-daemon-hb";
    let scheduleListReads = 0;
    let hostSchedules: ScheduleSummary[] = [];
    const agentListeners = new Set<(message: SessionOutboundMessage) => void>();
    type AgentUpsertPayload = Extract<
      Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"],
      { kind: "upsert" }
    >;
    const emitAgentUpdate = (overrides: Partial<AgentUpsertPayload["agent"]>) => {
      const message: Extract<SessionOutboundMessage, { type: "agent_update" }> = {
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: {
            id: AGENT_A,
            provider: "codex",
            cwd: "/tmp",
            model: null,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            lastUserMessageAt: null,
            status: "idle",
            capabilities: {
              supportsStreaming: true,
              supportsSessionPersistence: true,
              supportsDynamicModes: true,
              supportsMcpServers: true,
              supportsReasoningStream: true,
              supportsToolInvocations: true,
            },
            currentModeId: null,
            availableModes: [],
            pendingPermissions: [],
            persistence: null,
            title: "Agent A",
            labels: {},
            ...overrides,
          },
        },
      };
      act(() => {
        for (const listener of agentListeners) listener(message);
      });
    };

    const connection = await connectReconnectingHost({
      serverId,
      features: { ownedSubscriptions: true },
      answers: {
        observeAgents: () =>
          subscriptionFixture(
            Promise.resolve({
              requestId: "agents",
              entries: [],
              pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
              sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
            }),
            (receive) => {
              agentListeners.add(receive);
              return () => {
                agentListeners.delete(receive);
              };
            },
          ),
        scheduleList: async () => {
          scheduleListReads += 1;
          return {
            requestId: `list-${scheduleListReads}`,
            schedules: hostSchedules,
            error: null,
          };
        },
      },
    });
    // Ensure session store records old daemon serverInfo (without liveHeartbeats).
    useSessionStore.getState().updateSessionServerInfo(
      serverId,
      toDaemonServerInfo({
        status: "server_info",
        serverId,
        hostname: "old-host",
        version: "0.21.0",
        features: { ownedSubscriptions: true },
      }),
    );

    let activeAgentId = AGENT_A;
    const view = connection.render(() => useAgentHeartbeatsWithDirectory(serverId, activeAgentId));
    const { result } = view;
    await waitFor(() => expect(scheduleListReads).toBe(1));
    await waitFor(() => expect(agentListeners.size).toBeGreaterThan(0));
    expect(result.current.heartbeats).toEqual([]);
    expect(result.current.isStale).toBe(false);

    // Another client creates a heartbeat while the composer stays mounted -> daemon pushes typed
    // agent_update with updated backgroundWork -> fallback refreshes schedule/list and pill appears.
    hostSchedules = [
      makeHeartbeat("hb-legacy", AGENT_A, { nextRunAt: "2026-12-30T08:00:00.000Z" }),
    ];
    emitAgentUpdate({ backgroundWork: { count: 1, runningCount: 0 } });
    await waitFor(() => expect(heartbeatIds(result.current.heartbeats)).toEqual(["hb-legacy"]));
    expect(scheduleListReads).toBe(2);

    // Turn start and turn completion each independently refresh schedule/list while waiting
    // backgroundWork stays constant, so recurring nextRunAt advances at either boundary.
    hostSchedules = [
      makeHeartbeat("hb-legacy", AGENT_A, { nextRunAt: "2026-12-31T08:00:00.000Z" }),
    ];
    emitAgentUpdate({ status: "running", backgroundWork: { count: 1, runningCount: 0 } });
    await waitFor(() =>
      expect(result.current.heartbeats[0]?.nextRunAt).toBe("2026-12-31T08:00:00.000Z"),
    );

    hostSchedules = [
      makeHeartbeat("hb-legacy", AGENT_A, { nextRunAt: "2027-01-01T08:00:00.000Z" }),
    ];
    emitAgentUpdate({ status: "idle", backgroundWork: { count: 1, runningCount: 0 } });
    await waitFor(() =>
      expect(result.current.heartbeats[0]?.nextRunAt).toBe("2027-01-01T08:00:00.000Z"),
    );

    // Another client creates a heartbeat for Agent B while Agent B is closed; switching to Agent B
    // within the 60s stale window refreshes the cached host list and shows B's heartbeat.
    hostSchedules = [
      makeHeartbeat("hb-legacy", AGENT_A, { nextRunAt: "2027-01-01T08:00:00.000Z" }),
      makeHeartbeat("hb-legacy-b", AGENT_B, { nextRunAt: "2027-01-02T08:00:00.000Z" }),
    ];
    emitAgentUpdate({ id: AGENT_B, backgroundWork: { count: 1, runningCount: 0 } });
    activeAgentId = AGENT_B;
    view.rerender();
    await waitFor(() => expect(heartbeatIds(result.current.heartbeats)).toEqual(["hb-legacy-b"]));

    // Remote deletion of Agent B's heartbeat while Agent A is open clears B when switching back.
    activeAgentId = AGENT_A;
    view.rerender();
    await waitFor(() => expect(heartbeatIds(result.current.heartbeats)).toEqual(["hb-legacy"]));
    hostSchedules = [
      makeHeartbeat("hb-legacy", AGENT_A, { nextRunAt: "2027-01-01T08:00:00.000Z" }),
    ];
    activeAgentId = AGENT_B;
    view.rerender();
    await waitFor(() => expect(result.current.heartbeats).toEqual([]));

    // Switch back to Agent A and verify it stays visible while offline with stale flag set.
    activeAgentId = AGENT_A;
    view.rerender();
    await waitFor(() => expect(heartbeatIds(result.current.heartbeats)).toEqual(["hb-legacy"]));
    await connection.disconnect();
    expect(heartbeatIds(result.current.heartbeats)).toEqual(["hb-legacy"]);
    expect(result.current.isStale).toBe(true);
  });
});
