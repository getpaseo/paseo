import {
  AgentQueueCollection,
  ArchivedWorkspaceHead,
  formatSyncPartitionKey,
  type SyncSnapshot,
  type SyncStore,
} from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { IDBKeyRange as FakeIDBKeyRange, indexedDB as fakeIndexedDb } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { createAppDeviceKeyStore } from "@/devices/device-key-store";
import { type HostRuntimeStorage, HostRuntimeStore } from "@/runtime/host-runtime";
import {
  REPLICA_ROW_STORE_SCHEMA_VERSION,
  type ReplicaRowStore,
} from "@/runtime/replica-cache/row-store";
import { createSqliteReplicaRowStore } from "@/runtime/replica-cache/row-store-sqlite";
import { createWalNodeSqliteDriver } from "@/runtime/replica-cache/row-store-sqlite.test-driver";
import { createIndexedDbReplicaRowStore } from "@/runtime/replica-cache/row-store.web";
import { createDeferred } from "@/test-utils/deferred";
import {
  createHostSyncStore,
  type HostSyncConnection,
  type HydratedSyncSnapshot,
  type SyncClient,
} from "./host-store";

globalThis.indexedDB = fakeIndexedDb;
globalThis.IDBKeyRange = FakeIDBKeyRange;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const SERVER_ID = "srv-sync-e2e";
const queueKey = (agentId: string) => formatSyncPartitionKey(AgentQueueCollection, { agentId });
const archiveKey = () => formatSyncPartitionKey(ArchivedWorkspaceHead, {});

function idsOf(data: { items: readonly { id: string }[] } | null): string[] | null {
  return data ? data.items.map((item) => item.id) : null;
}

async function readStoredSyncKeys(rowStore: ReplicaRowStore, serverId: string): Promise<string[]> {
  const rows = await rowStore.read(serverId, ["sync"]);
  return rows.map((row) => row.id).sort();
}

function makeQueueItems(ids: string[]) {
  return ids.map((id, i) => ({
    seq: i + 1,
    value: {
      id,
      seq: i + 1,
      enqueuedAt: "2026-12-26T10:00:00.000Z",
      text: `message ${id}`,
      sender: { kind: "user" as const },
      held: false,
      state: "queued" as const,
    },
  }));
}

function makeArchiveItems(ids: string[]) {
  return ids.map((workspaceId, i) => ({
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
  }));
}

function createMemoryStorage(): HostRuntimeStorage {
  const entries = new Map<string, string>([["@paseo:e2e", "1"]]);
  return {
    getItem: async (key) => entries.get(key) ?? null,
    setItem: async (key, value) => {
      entries.set(key, value);
    },
    removeItem: async (key) => {
      entries.delete(key);
    },
  };
}

/** Real WebSocket daemon stub speaking hello/server_info + queue & archive sync over loopback TCP. */
async function startLoopbackSyncServer(options: { port?: number; accountId: string }) {
  const sockets = new Set<WebSocket>();
  const syncRequests: Array<{ type: string; sync?: { epoch?: string; afterSeq?: number } }> = [];
  let accountId = options.accountId;
  let queueIds = ["m1", "m2"];
  let archiveIds = ["ws-1"];
  let epoch = "epoch-1";
  let holdSyncReplies: ReturnType<typeof createDeferred<void>> | null = null;
  const server = new WebSocketServer({ host: "127.0.0.1", port: options.port ?? 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const endpoint = `127.0.0.1:${address.port}`;

  const send = (ws: WebSocket, message: object) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "session", message }));
  };

  server.on("connection", (ws) => {
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", async (raw) => {
      const frame = JSON.parse(String(raw)) as {
        type: string;
        message?: {
          type: string;
          requestId?: string;
          args?: Record<string, string>;
          sync?: { epoch?: string; afterSeq?: number };
        };
      };
      if (frame.type === "hello") {
        send(ws, {
          type: "status",
          payload: {
            status: "server_info",
            serverId: SERVER_ID,
            hostname: "loopback",
            version: "0.23.0",
            features: {
              ownedSubscriptions: true,
              syncErrorCodes: true,
              agentMessageQueue: true,
              archiveHeads: true,
            },
            currentAccount: {
              id: accountId,
              service: false,
              label: accountId,
              avatarRevision: null,
            },
          },
        });
        return;
      }
      const msg = frame.message;
      if (!msg) return;
      if (msg.type === "subscription.release.request") {
        send(ws, {
          type: "subscription.release.response",
          payload: { requestId: msg.requestId, subscriptionId: "sub" },
        });
        return;
      }
      if (msg.type === "agent.queue.sync.request") {
        syncRequests.push({ type: msg.type, sync: msg.sync });
        if (holdSyncReplies) await holdSyncReplies.promise;
        send(ws, {
          type: "agent.queue.sync.response",
          payload: {
            requestId: msg.requestId,
            subscriptionId: `sub-q-${msg.requestId}`,
            sync: { mode: "snapshot", epoch, headSeq: queueIds.length },
            snapshot: { items: makeQueueItems(queueIds), meta: { held: false } },
            error: null,
          },
        });
        return;
      }
      if (msg.type === "workspace.archive.sync.request") {
        syncRequests.push({ type: msg.type, sync: msg.sync });
        if (holdSyncReplies) await holdSyncReplies.promise;
        send(ws, {
          type: "workspace.archive.sync.response",
          payload: {
            requestId: msg.requestId,
            subscriptionId: `sub-a-${msg.requestId}`,
            sync: { mode: "snapshot", epoch, headSeq: archiveIds.length },
            snapshot: {
              items: makeArchiveItems(archiveIds),
              meta: { hasOlder: false, complete: true },
            },
            error: null,
          },
        });
      }
    });
  });

  const close = () =>
    new Promise<void>((resolve) => {
      for (const ws of sockets) ws.close();
      server.close(() => resolve());
    });

  return {
    port: address.port,
    endpoint,
    syncRequests,
    setState(next: {
      accountId?: string;
      queueIds?: string[];
      archiveIds?: string[];
      epoch?: string;
    }) {
      if (next.accountId !== undefined) accountId = next.accountId;
      if (next.queueIds !== undefined) queueIds = next.queueIds;
      if (next.archiveIds !== undefined) archiveIds = next.archiveIds;
      if (next.epoch !== undefined) epoch = next.epoch;
    },
    holdSync() {
      holdSyncReplies = createDeferred<void>();
      return () => {
        holdSyncReplies?.resolve(undefined);
        holdSyncReplies = null;
      };
    },
    dropAllSockets() {
      for (const ws of sockets) ws.close();
    },
    close,
  };
}

function syncHostForRuntime(
  runtime: HostRuntimeStore,
  serverId: string,
): HostSyncConnection<DaemonClient> {
  const toHydrated = (
    entry: Awaited<ReturnType<HostRuntimeStore["readCachedSyncRow"]>>,
  ): HydratedSyncSnapshot | null =>
    entry
      ? {
          persisted: { cursor: entry.cursor, state: entry.state, hasOlder: entry.hasOlder },
          accountId: entry.accountId,
        }
      : null;
  return {
    getClient: () => runtime.getClient(serverId),
    subscribe: (listener) => runtime.subscribe(serverId, listener),
    readCachedSyncSync: (key) => {
      const entry = runtime.readCachedSyncRowSync(serverId, key);
      return entry === undefined ? undefined : toHydrated(entry);
    },
    readCachedSync: async (key) => toHydrated(await runtime.readCachedSyncRow(serverId, key)),
  };
}

function launchRuntime(
  storage: HostRuntimeStorage,
  replicaRowStore: ReplicaRowStore,
  options?: { appVersion?: string },
): HostRuntimeStore {
  const runtime = new HostRuntimeStore({
    storage,
    replicaRowStore,
    deviceKeys: createAppDeviceKeyStore({ storage: createMemoryStorage() }),
    revokePushNotifications: async () => undefined,
    ...(options?.appVersion !== undefined ? { appVersion: options.appVersion } : {}),
  });
  cleanups.push(async () => {
    await runtime
      .getClient(SERVER_ID)
      ?.close()
      .catch(() => undefined);
    runtime.dispose();
  });
  return runtime;
}

function makeServerInfo(accountId: string | null): ServerInfoStatusPayload {
  return {
    status: "server_info",
    serverId: SERVER_ID,
    hostname: "fake",
    version: "0.23.0",
    features: { agentMessageQueue: true },
    ...(accountId
      ? {
          currentAccount: {
            id: accountId,
            label: accountId,
            avatarRevision: null,
          },
        }
      : {}),
  };
}

function createFakeSyncClient(accountId: string | null) {
  const listeners = new Set<() => void>();
  let serverInfo: ServerInfoStatusPayload | null = makeServerInfo(accountId);
  let snapshot: SyncSnapshot<unknown> = {
    status: "loading",
    data: null,
    hasOlder: false,
    loadingOlder: false,
    error: null,
    pending: new Set(),
  };
  const fakeStore: SyncStore<unknown> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retry: () => {},
    loadOlder: async () => {},
    read: async () => undefined,
    optimistic: () => ({ commit: () => {}, rollback: () => {} }),
  };
  const client: SyncClient = {
    getLastServerInfoMessage: () => serverInfo,
    sync: (() => fakeStore) as unknown as SyncClient["sync"],
  };
  return {
    client,
    setServerInfo(next: ServerInfoStatusPayload | null) {
      serverInfo = next;
    },
    publish(next: SyncSnapshot<unknown>) {
      snapshot = next;
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

describe("createHostSyncStore pre-handshake hydration & account ownership", () => {
  it("hydrates synchronously on frame 1 when readCachedSyncSync returns an entry (SQLite WAL)", () => {
    const cached: HydratedSyncSnapshot = {
      accountId: "acc_alice",
      persisted: {
        cursor: { epoch: "ep-1", afterSeq: 2 },
        hasOlder: false,
        state: { items: makeQueueItems(["m1", "m2"]), meta: { held: false } },
      },
    };
    const store = createHostSyncStore({
      host: {
        getClient: () => null,
        subscribe: () => () => {},
        readCachedSyncSync: (key) => (key === queueKey("agent-1") ? cached : null),
      },
      resource: AgentQueueCollection,
      args: { agentId: "agent-1" },
      feature: "agentMessageQueue",
    });

    // Frame-1 snapshot BEFORE subscribe() is even called.
    const snap = store.getSnapshot();
    expect(snap.status).toBe("stale");
    expect(idsOf(snap.data)).toEqual(["m1", "m2"]);
  });

  it("falls back to async readCachedSync when sync reads are unavailable (IndexedDB)", async () => {
    const deferred = createDeferred<HydratedSyncSnapshot | null>();
    const store = createHostSyncStore({
      host: {
        getClient: () => null,
        subscribe: () => () => {},
        readCachedSyncSync: () => undefined,
        readCachedSync: () => deferred.promise,
      },
      resource: AgentQueueCollection,
      args: { agentId: "agent-1" },
      feature: "agentMessageQueue",
    });

    expect(store.getSnapshot()).toMatchObject({ status: "loading", data: null });
    const unsub = store.subscribe(() => {});
    cleanups.push(unsub);

    deferred.resolve({
      accountId: "acc_alice",
      persisted: {
        cursor: null,
        hasOlder: false,
        state: { items: makeQueueItems(["m1"]), meta: { held: true } },
      },
    });
    await expect.poll(() => store.getSnapshot().status).toBe("stale");
    expect(idsOf(store.getSnapshot().data)).toEqual(["m1"]);
    expect(store.getSnapshot().data?.meta).toEqual({ held: true });
  });

  it("defers pre-handshake hydration while inactive until setActive(true)", async () => {
    let readCount = 0;
    const store = createHostSyncStore({
      host: {
        getClient: () => null,
        subscribe: () => () => {},
        readCachedSyncSync: () => {
          readCount += 1;
          return {
            accountId: "acc_alice",
            persisted: {
              cursor: { epoch: "ep-1", afterSeq: 1 },
              hasOlder: false,
              state: { items: makeQueueItems(["m1"]), meta: { held: false } },
            },
          };
        },
      },
      resource: AgentQueueCollection,
      args: { agentId: "agent-1" },
      feature: "agentMessageQueue",
      active: false,
    });

    const unsub = store.subscribe(() => {});
    cleanups.push(unsub);
    expect(readCount).toBe(0);
    expect(store.getSnapshot()).toMatchObject({ status: "loading", data: null });

    store.setActive(true);
    expect(readCount).toBe(1);
    expect(store.getSnapshot().status).toBe("stale");
    expect(idsOf(store.getSnapshot().data)).toEqual(["m1"]);
  });

  it("clears live ready(account A) immediately when handshake switches to account B while B is loading", () => {
    const clientA = createFakeSyncClient("acc_alice");
    const clientB = createFakeSyncClient("acc_bob");
    let activeClient: SyncClient = clientA.client;
    const hostListeners = new Set<() => void>();
    const notifyHost = () => {
      for (const listener of Array.from(hostListeners)) listener();
    };

    const store = createHostSyncStore({
      host: {
        getClient: () => activeClient,
        subscribe: (listener) => {
          hostListeners.add(listener);
          return () => hostListeners.delete(listener);
        },
      },
      resource: AgentQueueCollection,
      args: { agentId: "agent-1" },
      feature: "agentMessageQueue",
    });
    const unsub = store.subscribe(() => {});
    cleanups.push(unsub);

    const aliceItems = makeQueueItems(["alice-1"]).map((entry) => entry.value);
    clientA.publish({
      status: "ready",
      data: {
        items: aliceItems,
        byId: new Map(aliceItems.map((item) => [item.id, item])),
        meta: { held: false },
      },
      hasOlder: false,
      loadingOlder: false,
      error: null,
      pending: new Set(),
    });
    expect(store.getSnapshot().status).toBe("ready");
    expect(idsOf(store.getSnapshot().data)).toEqual(["alice-1"]);

    // Swap to clientB (already handshaked as acc_bob) while clientB's sync store is still loading.
    activeClient = clientB.client;
    notifyHost();
    expect(store.getSnapshot()).toMatchObject({ status: "loading", data: null });
  });
});

describe.each([
  {
    name: "SQLite WAL",
    createStore: () => {
      const wal = createWalNodeSqliteDriver();
      const store = createSqliteReplicaRowStore(wal, REPLICA_ROW_STORE_SCHEMA_VERSION);
      cleanups.push(async () => {
        await store.close?.();
        wal.dispose();
      });
      return store;
    },
  },
  {
    name: "IndexedDB",
    createStore: () =>
      createIndexedDbReplicaRowStore({
        databaseName: `host-store-e2e-${crypto.randomUUID()}`,
        schemaVersion: REPLICA_ROW_STORE_SCHEMA_VERSION,
      }),
  },
])(
  "cold-start hydration and account safety through real HostRuntimeStore ($name)",
  ({ createStore }) => {
    it("persists through default client, hydrates while offline after cold restart (including before boot settles), handles build mismatch, updates on reconnect, and clears live views on account change", async () => {
      const rowStore = createStore();
      const storage = createMemoryStorage();
      const daemon = await startLoopbackSyncServer({ accountId: "acc_alice" });
      let activeDaemon: typeof daemon | null = daemon;
      cleanups.push(async () => {
        await activeDaemon?.close();
      });

      // 1. Launch app #1 with REAL createDefaultDeps (default client receives SyncPersistence).
      const firstApp = launchRuntime(storage, rowStore, { appVersion: "1.0.0" });
      await firstApp.boot();
      await firstApp.upsertDirectConnection({ serverId: SERVER_ID, endpoint: daemon.endpoint });

      const firstHost = syncHostForRuntime(firstApp, SERVER_ID);
      const firstQueue = createHostSyncStore({
        host: firstHost,
        resource: AgentQueueCollection,
        args: { agentId: "agent-1" },
        feature: "agentMessageQueue",
      });
      const firstArchive = createHostSyncStore({
        host: firstHost,
        resource: ArchivedWorkspaceHead,
        args: {},
        feature: "archiveHeads",
      });
      const unsub1 = firstQueue.subscribe(() => {});
      const unsub2 = firstArchive.subscribe(() => {});

      await expect.poll(() => firstQueue.getSnapshot().status).toBe("ready");
      await expect.poll(() => firstArchive.getSnapshot().status).toBe("ready");
      expect(idsOf(firstQueue.getSnapshot().data)).toEqual(["m1", "m2"]);

      // Flush ReplicaCache via backgrounding (exact app lifecycle) and confirm default client wrote rows.
      firstApp.setAppVisible(false);
      await expect
        .poll(() => readStoredSyncKeys(rowStore, SERVER_ID))
        .toEqual([queueKey("agent-1"), archiveKey()].sort());
      unsub1();
      unsub2();
      await firstApp.getClient(SERVER_ID)?.close();
      firstApp.dispose();

      // 2. Shut down the host so cold restart boots with host completely unavailable (no server_info).
      const savedPort = daemon.port;
      await daemon.close();
      activeDaemon = null;

      // 3. Cold restart app #2 with a DIFFERENT appVersion (build !== appVersion) AND mount sync
      // stores BEFORE boot() settles — simulating a real browser reload landing directly on an agent route.
      const upgradedApp = launchRuntime(storage, rowStore, { appVersion: "1.0.1" });
      const bootPromise = upgradedApp.boot();
      const coldHost = syncHostForRuntime(upgradedApp, SERVER_ID);
      const coldQueue = createHostSyncStore({
        host: coldHost,
        resource: AgentQueueCollection,
        args: { agentId: "agent-1" },
        feature: "agentMessageQueue",
      });
      const coldArchive = createHostSyncStore({
        host: coldHost,
        resource: ArchivedWorkspaceHead,
        args: {},
        feature: "archiveHeads",
      });
      const seenQueue: string[] = [];
      cleanups.push(
        coldQueue.subscribe(() => {
          const snap = coldQueue.getSnapshot();
          const ids = idsOf(snap.data);
          const line = `${snap.status}:${ids ? ids.join(",") : "null"}`;
          if (seenQueue.at(-1) !== line) seenQueue.push(line);
        }),
        coldArchive.subscribe(() => {}),
      );
      await bootPromise;

      // Both surfaces paint stale from ReplicaCache while host is unreachable (no server_info).
      await expect.poll(() => coldQueue.getSnapshot().status).toBe("stale");
      await expect.poll(() => coldArchive.getSnapshot().status).toBe("stale");
      expect(upgradedApp.getClient(SERVER_ID)?.getLastServerInfoMessage() ?? null).toBeNull();
      expect(idsOf(coldQueue.getSnapshot().data)).toEqual(["m1", "m2"]);
      expect(coldArchive.getSnapshot().data?.items.map((item) => item.workspaceId)).toEqual([
        "ws-1",
      ]);

      // 4. Bring host back online on the same port with updated items -> build mismatch stripped
      // the cursor so the reconnect sends a fresh snapshot request (sync === undefined) and updates cleanly.
      const restartedDaemon = await startLoopbackSyncServer({
        port: savedPort,
        accountId: "acc_alice",
      });
      activeDaemon = restartedDaemon;
      restartedDaemon.setState({ queueIds: ["m2", "m3"], archiveIds: ["ws-2"], epoch: "epoch-2" });
      await upgradedApp.runProbeCycleNow(SERVER_ID, { clearRefusals: true });

      await expect.poll(() => coldQueue.getSnapshot().status, { timeout: 5_000 }).toBe("ready");
      await expect.poll(() => coldArchive.getSnapshot().status, { timeout: 5_000 }).toBe("ready");
      expect(idsOf(coldQueue.getSnapshot().data)).toEqual(["m2", "m3"]);
      expect(coldArchive.getSnapshot().data?.items.map((item) => item.workspaceId)).toEqual([
        "ws-2",
      ]);
      expect(seenQueue).toContain("stale:m1,m2");
      expect(seenQueue.at(-1)).toBe("ready:m2,m3");
      expect(
        restartedDaemon.syncRequests.find((req) => req.type === "agent.queue.sync.request")?.sync,
      ).toBeUndefined();

      // 5. Simulate byte-budget eviction of the archive disk row, then reconnect as acc_bob with Bob's
      // sync reply held back -> Alice's live ready archive & queue MUST clear immediately to loading!
      await rowStore.apply({
        upserts: [],
        deletes: [{ serverId: SERVER_ID, kind: "sync", id: archiveKey() }],
      });
      const releaseBob = restartedDaemon.holdSync();
      restartedDaemon.setState({
        accountId: "acc_bob",
        queueIds: ["bob-1"],
        archiveIds: ["ws-bob"],
        epoch: "epoch-3",
      });
      restartedDaemon.dropAllSockets();
      upgradedApp.setAppVisible(true);

      // Wait for handshake as acc_bob while Bob's sync reply is still held back.
      await expect
        .poll(
          () => upgradedApp.getClient(SERVER_ID)?.getLastServerInfoMessage()?.currentAccount?.id,
          { timeout: 5_000 },
        )
        .toBe("acc_bob");
      expect(coldArchive.getSnapshot()).toMatchObject({ status: "loading", data: null });
      expect(coldQueue.getSnapshot()).toMatchObject({ status: "loading", data: null });
      // Alice's remaining disk row was wiped too.
      await expect.poll(async () => rowStore.read(SERVER_ID, ["sync"])).toEqual([]);

      // Release Bob's replies -> Bob's data paints cleanly.
      releaseBob();
      await expect.poll(() => coldArchive.getSnapshot().status).toBe("ready");
      await expect.poll(() => coldQueue.getSnapshot().status).toBe("ready");
      expect(idsOf(coldQueue.getSnapshot().data)).toEqual(["bob-1"]);
      expect(coldArchive.getSnapshot().data?.items.map((item) => item.workspaceId)).toEqual([
        "ws-bob",
      ]);

      // 6. Removing host deletes all sync rows via deleteHost.
      upgradedApp.setAppVisible(false);
      await expect
        .poll(async () => (await rowStore.read(SERVER_ID, ["sync"])).length)
        .toBeGreaterThan(0);
      await upgradedApp.removeHost(SERVER_ID);
      await expect.poll(async () => rowStore.read(SERVER_ID, ["sync"])).toEqual([]);
    }, 30_000);
  },
);
