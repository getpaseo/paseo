import { AgentQueueCollection, ArchivedWorkspaceHead } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRoutedProbeClientConfig,
  buildRuntimeClientConfig,
  HostRuntimeStore,
} from "@/runtime/host-runtime";
import { ReplicaCache } from "@/runtime/replica-cache";
import {
  REPLICA_ROW_STORE_SCHEMA_VERSION,
  type ReplicaRowStore,
} from "@/runtime/replica-cache/row-store";
import { createSqliteReplicaRowStore } from "@/runtime/replica-cache/row-store-sqlite";
import {
  createNodeSqliteDriver,
  createWalNodeSqliteDriver,
} from "@/runtime/replica-cache/row-store-sqlite.test-driver";
import { queueOf, startAgentQueueDaemon } from "@/test/agent-queue-daemon";
import {
  createHostSyncStore,
  type HostSyncConnection,
  type HydratedSyncSnapshot,
} from "./host-store";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const SERVER_ID = "srv-cold-start";
const queueKey = (agentId: string) => JSON.stringify([AgentQueueCollection.prefix, agentId]);
const archiveKey = () => JSON.stringify([ArchivedWorkspaceHead.prefix, "head"]);

function idsOf(data: { items: readonly { id: string }[] } | null): string[] | null {
  return data ? data.items.map((item) => item.id) : null;
}

function makeQueueSnapshot(ids: string[], held = false) {
  return {
    items: ids.map((id, i) => ({
      seq: i + 1,
      value: {
        id,
        seq: i + 1,
        enqueuedAt: "2026-12-26T10:00:00.000Z",
        text: `message ${id}`,
        sender: { kind: "user" as const },
        held,
        state: "queued" as const,
      },
    })),
    meta: { held },
  };
}

function makeArchiveSnapshot(ids: string[]) {
  return {
    items: ids.map((workspaceId, i) => ({
      seq: i + 1,
      value: {
        workspaceId,
        projectId: null,
        projectName: null,
        name: `Workspace ${workspaceId}`,
        branch: "main",
        archivedAt: `2026-12-26T10:0${i}:00.000Z`,
        background: false,
        agents: [],
      },
    })),
    meta: { hasOlder: false, complete: true },
  };
}

function createWalStore(): ReplicaRowStore {
  const wal = createWalNodeSqliteDriver();
  const rowStore = createSqliteReplicaRowStore(wal, REPLICA_ROW_STORE_SCHEMA_VERSION);
  cleanups.push(async () => {
    await rowStore.close?.();
    wal.dispose();
  });
  return rowStore;
}

function createCache(rowStore: ReplicaRowStore, serverId = SERVER_ID): ReplicaCache {
  const cache = new ReplicaCache(rowStore, {
    appVersion: "0.23.0",
    clearLegacyCache: async () => undefined,
  });
  cache.setHosts([serverId]);
  return cache;
}

function createManualHost(
  replicaCache: ReplicaCache,
  serverId: string,
  options: { syncReads?: boolean } = {},
): HostSyncConnection & { setClient(client: DaemonClient | null): void } {
  let currentClient: DaemonClient | null = null;
  const listeners = new Set<() => void>();
  const toHydrated = (
    entry: Awaited<ReturnType<ReplicaCache["readSyncRow"]>>,
  ): HydratedSyncSnapshot | null =>
    entry ? { snapshot: entry.state, hasOlder: entry.hasOlder, accountId: entry.accountId } : null;
  return {
    getClient: () => currentClient,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ...(options.syncReads !== false
      ? {
          readCachedSyncSync: (key) => {
            const entry = replicaCache.readSyncRowSync(serverId, key);
            return entry === undefined ? undefined : toHydrated(entry);
          },
        }
      : {}),
    readCachedSync: async (key) => toHydrated(await replicaCache.readSyncRow(serverId, key)),
    setClient(client) {
      currentClient = client;
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

describe("createHostSyncStore pre-handshake cold-start hydration", () => {
  it("paints cached agent.queue and workspace.archive on frame 1 from SQLite WAL before connect, then transitions to ready", async () => {
    const rowStore = createWalStore();
    const firstCache = createCache(rowStore);
    firstCache.commitSyncRow(SERVER_ID, queueKey("agent-1"), {
      accountId: null,
      cursor: { epoch: "old-epoch", afterSeq: 2 },
      hasOlder: false,
      state: makeQueueSnapshot(["m1", "m2"]),
    });
    firstCache.commitSyncRow(SERVER_ID, archiveKey(), {
      accountId: null,
      cursor: { epoch: "old-epoch", afterSeq: 1 },
      hasOlder: false,
      state: makeArchiveSnapshot(["ws-1"]),
    });
    await firstCache.flush();

    const secondCache = createCache(rowStore);
    await secondCache.readAccounts(SERVER_ID);
    const host = createManualHost(secondCache, SERVER_ID);

    const queueStore = createHostSyncStore({
      host,
      resource: AgentQueueCollection,
      args: { agentId: "agent-1" },
      feature: "agentMessageQueue",
    });
    const archiveStore = createHostSyncStore({
      host,
      resource: ArchivedWorkspaceHead,
      args: {},
      feature: "archiveHeads",
    });

    expect(queueStore.getSnapshot().status).toBe("stale");
    expect(idsOf(queueStore.getSnapshot().data)).toEqual(["m1", "m2"]);
    expect(archiveStore.getSnapshot().status).toBe("stale");
    expect(archiveStore.getSnapshot().data?.items.map((item) => item.workspaceId)).toEqual([
      "ws-1",
    ]);

    const seenStatuses: string[] = [queueStore.getSnapshot().status];
    cleanups.push(
      queueStore.subscribe(() => {
        const status = queueStore.getSnapshot().status;
        if (seenStatuses.at(-1) !== status) seenStatuses.push(status);
      }),
    );

    const daemon = await startAgentQueueDaemon();
    cleanups.push(() => daemon.close());
    await daemon.publish("agent-1", queueOf("m2", "m3"));
    host.setClient(daemon.client);

    await expect.poll(() => queueStore.getSnapshot().status).toBe("ready");
    expect(idsOf(queueStore.getSnapshot().data)).toEqual(["m2", "m3"]);
    expect(seenStatuses).toEqual(["stale", "ready"]);
  });

  it("hydrates asynchronously before handshake when readSync is unavailable without flashing loading on connect", async () => {
    const rowStore = createSqliteReplicaRowStore(
      createNodeSqliteDriver(),
      REPLICA_ROW_STORE_SCHEMA_VERSION,
    );
    const cache = createCache(rowStore);
    cache.commitSyncRow(SERVER_ID, queueKey("agent-async"), {
      accountId: null,
      cursor: { epoch: "e1", afterSeq: 1 },
      hasOlder: false,
      state: makeQueueSnapshot(["cached-1"]),
    });
    await cache.flush();

    const host = createManualHost(cache, SERVER_ID, { syncReads: false });
    const store = createHostSyncStore({
      host,
      resource: AgentQueueCollection,
      args: { agentId: "agent-async" },
      feature: "agentMessageQueue",
    });

    expect(store.getSnapshot().status).toBe("loading");
    const seen: string[] = [];
    cleanups.push(
      store.subscribe(() => {
        const snap = store.getSnapshot();
        const ids = idsOf(snap.data);
        const line = `${snap.status}:${ids ? ids.join(",") : "null"}`;
        if (seen.at(-1) !== line) seen.push(line);
      }),
    );

    await expect.poll(() => store.getSnapshot().status).toBe("stale");
    expect(idsOf(store.getSnapshot().data)).toEqual(["cached-1"]);

    const daemon = await startAgentQueueDaemon();
    cleanups.push(() => daemon.close());
    await daemon.publish("agent-async", queueOf("live-1"));
    host.setClient(daemon.client);

    await expect.poll(() => store.getSnapshot().status).toBe("ready");
    expect(idsOf(store.getSnapshot().data)).toEqual(["live-1"]);
    expect(seen).toEqual(["stale:cached-1", "ready:live-1"]);
  });

  it("drops pre-handshake stale data immediately when the connected host authenticates as a different account", async () => {
    const rowStore = createWalStore();
    const cache = createCache(rowStore);
    cache.commitSyncRow(SERVER_ID, queueKey("agent-1"), {
      accountId: "acc_alice",
      cursor: { epoch: "e1", afterSeq: 1 },
      hasOlder: false,
      state: makeQueueSnapshot(["alice-secret"]),
    });
    await cache.flush();

    const host = createManualHost(cache, SERVER_ID);
    const store = createHostSyncStore({
      host,
      resource: AgentQueueCollection,
      args: { agentId: "agent-1" },
      feature: "agentMessageQueue",
    });
    expect(idsOf(store.getSnapshot().data)).toEqual(["alice-secret"]);

    const snapshots: Array<{ status: string; ids: string[] | null }> = [];
    cleanups.push(
      store.subscribe(() => {
        const snap = store.getSnapshot();
        snapshots.push({ status: snap.status, ids: idsOf(snap.data) });
      }),
    );

    const bobServerInfo = {
      serverId: SERVER_ID,
      hostname: "test",
      version: "0.23.0",
      features: { agentMessageQueue: true },
      currentAccount: { id: "acc_bob", service: false, label: "Bob", avatarRevision: null },
    } as unknown as ServerInfoStatusPayload;
    host.setClient({
      getLastServerInfoMessage: () => bobServerInfo,
      sync: () => ({
        getSnapshot: () => ({
          status: "loading" as const,
          data: null,
          hasOlder: false,
          loadingOlder: false,
          error: null,
          pending: new Set<string>(),
        }),
        subscribe: () => () => {},
        retry: () => {},
        loadOlder: async () => {},
        read: async () => {
          throw new Error("unused");
        },
        optimistic: () => ({ commit: () => {}, rollback: () => {} }),
      }),
    } as unknown as DaemonClient);

    expect(store.getSnapshot()).toMatchObject({ status: "loading", data: null });
    expect(snapshots[0]).toEqual({ status: "loading", ids: null });
  });

  it("HostRuntimeStore wires syncPersistence into client configs, wipes mismatched account rows & partitions on handshake, and deletes on host removal", async () => {
    const stubPersistence = { load: () => null, save: () => {}, delete: () => {} };
    const runtimeConfig = buildRuntimeClientConfig({
      host: {
        serverId: SERVER_ID,
        label: "Test",
        appearance: { color: "blue", icon: "server", badgeDisplay: "color" },
        lifecycle: {},
        connections: [{ id: "direct:localhost:1", type: "directTcp", endpoint: "localhost:1" }],
        preferredConnectionId: "direct:localhost:1",
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
      },
      connection: { id: "direct:localhost:1", type: "directTcp", endpoint: "localhost:1" },
      clientId: "cid-1",
      runtimeGeneration: 1,
      syncPersistence: stubPersistence,
      getConnectedOrigin: () => {
        throw new Error("unused");
      },
    });
    const routedConfig = await buildRoutedProbeClientConfig({
      getOrigin: () => {
        throw new Error("unused");
      },
      serverId: SERVER_ID,
      syncPersistence: stubPersistence,
      getClientId: async () => "cid-1",
    });
    expect(runtimeConfig.syncPersistence).toBe(stubPersistence);
    expect(routedConfig.syncPersistence).toBe(stubPersistence);

    const rowStore = createSqliteReplicaRowStore(
      createNodeSqliteDriver(),
      REPLICA_ROW_STORE_SCHEMA_VERSION,
    );
    await rowStore.open();
    const daemon = await startAgentQueueDaemon();
    cleanups.push(() => daemon.close());
    const daemonServerId = daemon.client.getLastServerInfoMessage()!.serverId;
    const key = queueKey("agent-1");

    await rowStore.apply({
      upserts: [
        {
          serverId: daemonServerId,
          kind: "sync",
          id: key,
          payload: JSON.stringify({
            build: "0.23.0",
            accountId: "acc_alice",
            cursor: { epoch: "e1", afterSeq: 1 },
            hasOlder: false,
            ...makeQueueSnapshot(["alice-item"]),
          }),
        },
      ],
      deletes: [],
    });

    const droppedKeys: string[] = [];
    const originalDrop = daemon.client.dropSyncPartition.bind(daemon.client);
    Object.defineProperty(daemon.client, "dropSyncPartition", {
      value: (k: string) => {
        droppedKeys.push(k);
        originalDrop(k);
      },
    });

    const runtime = new HostRuntimeStore({ replicaRowStore: rowStore });
    cleanups.push(() => runtime.dispose());
    await runtime.upsertDirectConnection({
      serverId: daemonServerId,
      endpoint: "localhost:1",
      existingClient: daemon.client,
    });

    await expect.poll(() => droppedKeys).toEqual([key]);
    expect(await rowStore.read(daemonServerId, ["sync"])).toEqual([]);

    await rowStore.apply({
      upserts: [
        {
          serverId: daemonServerId,
          kind: "sync",
          id: key,
          payload: JSON.stringify({
            build: "0.23.0",
            accountId: null,
            cursor: { epoch: "e1", afterSeq: 1 },
            hasOlder: false,
            ...makeQueueSnapshot(["live-item"]),
          }),
        },
      ],
      deletes: [],
    });
    await runtime.removeHost(daemonServerId);
    await expect.poll(async () => rowStore.read(daemonServerId, ["sync"])).toEqual([]);
  });
});
