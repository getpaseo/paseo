import { formatSyncPartitionKey } from "@getpaseo/client";
import {
  AgentQueueCollection,
  ArchivedAgentHead,
  ArchivedWorkspaceHead,
  LiveHeartbeatCollection,
} from "@getpaseo/protocol/sync/resources";
import { IDBKeyRange as FakeIDBKeyRange, indexedDB as fakeIndexedDb } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CachedSyncEntry,
  createReplicaSyncPersistence,
  MAX_SYNC_ROW_BYTES,
  ReplicaCache,
  SYNC_PERSIST_RESOURCES,
  type SyncPersistenceResourceSpec,
} from "./index";
import { REPLICA_ROW_STORE_SCHEMA_VERSION, type ReplicaRowStore } from "./row-store";
import { createSqliteReplicaRowStore } from "./row-store-sqlite";
import {
  createNodeSqliteDriver,
  createTransactionHoldDriver,
  createWalNodeSqliteDriver,
} from "./row-store-sqlite.test-driver";
import { createIndexedDbReplicaRowStore } from "./row-store.web";

globalThis.indexedDB = fakeIndexedDb;
globalThis.IDBKeyRange = FakeIDBKeyRange;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const sqliteStore = () =>
  createSqliteReplicaRowStore(createNodeSqliteDriver(), REPLICA_ROW_STORE_SCHEMA_VERSION);

function walSqliteStore(): ReplicaRowStore {
  const wal = createWalNodeSqliteDriver();
  const store = createSqliteReplicaRowStore(wal, REPLICA_ROW_STORE_SCHEMA_VERSION);
  cleanups.push(async () => {
    await store.close?.();
    wal.dispose();
  });
  return store;
}

function createCache(
  store: ReplicaRowStore,
  options: {
    appVersion?: string;
    maxBytes?: number;
    syncResources?: ReadonlyMap<string, SyncPersistenceResourceSpec>;
  } = {},
  hosts: string[] = ["srv-1"],
): ReplicaCache {
  const cache = new ReplicaCache(store, {
    appVersion: options.appVersion ?? "0.23.0",
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.syncResources ? { syncResources: options.syncResources } : {}),
    clearLegacyCache: async () => undefined,
  });
  cache.setHosts(hosts);
  return cache;
}

const queuedItem = (id: string, seq: number, text = `msg-${id}`) => ({
  id,
  seq,
  enqueuedAt: "2026-12-26T10:00:00.000Z",
  text,
  sender: { kind: "user" as const },
  held: false,
  state: "queued" as const,
});

const queueKey = (agentId: string) => formatSyncPartitionKey(AgentQueueCollection, { agentId });
const archivedAgentKey = (workspaceId: string) =>
  formatSyncPartitionKey(ArchivedAgentHead, { workspaceId });
const archivedWorkspaceKey = () => formatSyncPartitionKey(ArchivedWorkspaceHead, {});

function makeQueueEntry(
  ids: string[],
  options: {
    accountId?: string | null;
    epoch?: string;
    afterSeq?: number;
    text?: string;
    hasOlder?: boolean;
  } = {},
): CachedSyncEntry {
  return {
    accountId: options.accountId ?? "acc_owner",
    cursor: { epoch: options.epoch ?? "e1", afterSeq: options.afterSeq ?? ids.length },
    hasOlder: options.hasOlder ?? false,
    state: {
      items: ids.map((id, i) => ({ seq: i + 1, value: queuedItem(id, i + 1, options.text) })),
      meta: { held: false },
    },
  };
}

function adapterFor(
  cache: ReplicaCache,
  serverId = "srv-1",
  accountId: string | null = "acc_owner",
) {
  return createReplicaSyncPersistence({
    replicaCache: cache,
    getServerId: () => serverId,
    getAccountId: () => accountId,
  });
}

describe("ReplicaCache sync persistence", () => {
  it("round-trips opted-in sync rows across restart through the persistence adapter on both sync SQLite WAL and async IndexedDB", async () => {
    const entry = makeQueueEntry(["m1", "m2"], { hasOlder: true });
    const key = queueKey("agent-1");

    // 1. SQLite WAL: adapter.load() returns synchronously once the store is prepared.
    const walStore = walSqliteStore();
    const walFirst = createCache(walStore);
    adapterFor(walFirst).save(key, {
      cursor: entry.cursor,
      state: entry.state,
      hasOlder: entry.hasOlder,
    });
    await walFirst.flush();

    const walSecond = createCache(walStore);
    await walSecond.readDirectory("srv-1");
    const walAdapter = adapterFor(walSecond);
    const syncLoaded = walAdapter.load(key);
    expect(syncLoaded).not.toBeInstanceOf(Promise);
    expect(syncLoaded).toEqual({
      cursor: entry.cursor,
      state: entry.state,
      hasOlder: true,
    });
    expect(walAdapter.load(queueKey("missing"))).toBeNull();

    // 2. IndexedDB: adapter.load() returns a Promise resolving to the persisted state.
    const idbStore = createIndexedDbReplicaRowStore({
      databaseName: `sync-persist-restart-${crypto.randomUUID()}`,
      schemaVersion: REPLICA_ROW_STORE_SCHEMA_VERSION,
    });
    const idbFirst = createCache(idbStore);
    adapterFor(idbFirst).save(key, {
      cursor: entry.cursor,
      state: entry.state,
      hasOlder: entry.hasOlder,
    });
    await idbFirst.flush();

    const idbSecond = createCache(idbStore);
    const asyncLoaded = adapterFor(idbSecond).load(key);
    expect(asyncLoaded).toBeInstanceOf(Promise);
    expect(await asyncLoaded).toEqual({
      cursor: entry.cursor,
      state: entry.state,
      hasOlder: true,
    });
  });

  it("ignores unlisted prefixes on write, purges them on index load, and deletes them on read", async () => {
    const store = sqliteStore();
    await store.open();
    const unknownKey = JSON.stringify(["background.work", "agent-1"]);
    const retiredKey = JSON.stringify(["retired.resource", "head"]);
    const rawPayload = JSON.stringify({
      build: "0.23.0",
      accountId: "acc_owner",
      cursor: { epoch: "e1", afterSeq: 1 },
      hasOlder: false,
      items: [],
      meta: null,
    });
    await store.apply({
      upserts: [
        { serverId: "srv-1", kind: "sync", id: retiredKey, payload: rawPayload },
        { serverId: "srv-1", kind: "sync", id: unknownKey, payload: rawPayload },
      ],
      deletes: [],
    });

    const cache = createCache(store);
    cache.commitSyncRow("srv-1", JSON.stringify(["unlisted.thing", "x"]), {
      accountId: "acc_owner",
      cursor: { epoch: "e1", afterSeq: 1 },
      hasOlder: false,
      state: { items: [{ seq: 1, value: { id: "1" } }], meta: null },
    });

    expect(await cache.readSyncRow("srv-1", unknownKey)).toBeNull();
    expect(await store.read("srv-1", ["sync"], [unknownKey])).toEqual([]);

    // On SQLite WAL, readSyncRowSync delegates unknown prefixes through readRowSync: returns
    // undefined for a present retired row (so async cleanup runs) and null after deletion.
    const walStore = walSqliteStore();
    await walStore.open();
    await walStore.apply({
      upserts: [{ serverId: "srv-1", kind: "sync", id: retiredKey, payload: rawPayload }],
      deletes: [],
    });
    const walCache = createCache(walStore);
    await walCache.readAccounts("srv-1");
    expect(walCache.readSyncRowSync("srv-1", retiredKey)).toBeUndefined();
    expect(await walCache.readSyncRow("srv-1", retiredKey)).toBeNull();
    expect(walCache.readSyncRowSync("srv-1", retiredKey)).toBeNull();

    cache.commitSyncRow("srv-1", archivedWorkspaceKey(), {
      accountId: "acc_owner",
      cursor: { epoch: "e1", afterSeq: 1 },
      hasOlder: false,
      state: { items: [], meta: { hasOlder: false, complete: true } },
    });
    await cache.flush();

    expect((await store.read("srv-1", ["sync"])).map((row) => row.id)).toEqual([
      archivedWorkspaceKey(),
    ]);
  });

  it("deletes corrupt or schema-invalid sync rows and returns null without throwing", async () => {
    const store = sqliteStore();
    await store.open();
    const corruptKey = queueKey("corrupt-json");
    const invalidKey = queueKey("bad-schema");
    await store.apply({
      upserts: [
        { serverId: "srv-1", kind: "sync", id: corruptKey, payload: "{not json" },
        {
          serverId: "srv-1",
          kind: "sync",
          id: invalidKey,
          payload: JSON.stringify({
            build: "0.23.0",
            accountId: "acc_owner",
            cursor: { epoch: "e1", afterSeq: 1 },
            hasOlder: false,
            items: [{ seq: 1, value: { id: "m1" } }],
            meta: { held: false },
          }),
        },
      ],
      deletes: [],
    });

    const cache = createCache(store);
    expect(await cache.readSyncRow("srv-1", corruptKey)).toBeNull();
    expect(await cache.readSyncRow("srv-1", invalidKey)).toBeNull();
    expect(await store.read("srv-1", ["sync"])).toEqual([]);
  });

  it("keeps paintable items on app version change while stripping cursor to force one fresh snapshot", async () => {
    const store = sqliteStore();
    const oldBuild = createCache(store, { appVersion: "0.22.4" });
    const entry = makeQueueEntry(["m1"], { epoch: "epoch-old", afterSeq: 7 });
    oldBuild.commitSyncRow("srv-1", queueKey("agent-1"), entry);
    await oldBuild.flush();

    const newBuild = createCache(store, { appVersion: "0.23.0" });
    expect(await adapterFor(newBuild).load(queueKey("agent-1"))).toEqual({
      cursor: null,
      state: entry.state,
      hasOlder: false,
    });
  });

  it("deletes empty agent.queue rows instead of storing empty partitions", async () => {
    const store = sqliteStore();
    const cache = createCache(store);
    cache.commitSyncRow("srv-1", queueKey("agent-1"), makeQueueEntry(["m1"]));
    await cache.flush();
    expect(await store.read("srv-1", ["sync"], [queueKey("agent-1")])).toHaveLength(1);

    cache.commitSyncRow("srv-1", queueKey("agent-1"), makeQueueEntry([]));
    await cache.flush();
    expect(await store.read("srv-1", ["sync"], [queueKey("agent-1")])).toEqual([]);
    expect(await cache.readSyncRow("srv-1", queueKey("agent-1"))).toBeNull();
  });

  it("skips payloads over the 2 MiB per-row ceiling and deletes any older stored copy", async () => {
    const store = sqliteStore();
    const cache = createCache(store);
    const key = queueKey("agent-big");
    cache.commitSyncRow("srv-1", key, makeQueueEntry(["m1"]));
    await cache.flush();

    cache.commitSyncRow(
      "srv-1",
      key,
      makeQueueEntry(["m2"], { text: "x".repeat(MAX_SYNC_ROW_BYTES + 128) }),
    );
    await cache.flush();
    expect(await store.read("srv-1", ["sync"], [key])).toEqual([]);
    expect(await cache.readSyncRow("srv-1", key)).toBeNull();
  });

  it("enforces per-resource max by evicting rows not written this session first, then oldest written", async () => {
    const store = sqliteStore();
    const prodQueueSpec = SYNC_PERSIST_RESOURCES.get(AgentQueueCollection.prefix)!;
    const syncResources = new Map<string, SyncPersistenceResourceSpec>([
      [AgentQueueCollection.prefix, { ...prodQueueSpec, max: 2 }],
    ]);

    const first = createCache(store, { syncResources });
    // Reverse lexical naming ensures alphabetical sorting would fail both recency assertions.
    first.commitSyncRow("srv-1", queueKey("z-untouched"), makeQueueEntry(["z"]));
    first.commitSyncRow("srv-1", queueKey("m-touched-first"), makeQueueEntry(["m"]));
    await first.flush();

    const second = createCache(store, { syncResources });
    // Touch m-touched-first, then write b-written-second: z-untouched (lexically largest, but
    // untouched this session) must be evicted rather than b-written-second.
    second.commitSyncRow("srv-1", queueKey("m-touched-first"), makeQueueEntry(["m2"]));
    second.commitSyncRow("srv-1", queueKey("b-written-second"), makeQueueEntry(["b"]));
    await second.flush();
    expect((await store.read("srv-1", ["sync"])).map((row) => row.id).sort()).toEqual(
      [queueKey("b-written-second"), queueKey("m-touched-first")].sort(),
    );

    // Write a-written-third: m-touched-first (oldest written this session) must be evicted rather
    // than a-written-third (lexically smallest).
    second.commitSyncRow("srv-1", queueKey("a-written-third"), makeQueueEntry(["a"]));
    await second.flush();
    expect((await store.read("srv-1", ["sync"])).map((row) => row.id).sort()).toEqual(
      [queueKey("a-written-third"), queueKey("b-written-second")].sort(),
    );
  });

  it("keeps recency rank for a newer save when an older in-flight delete completes", async () => {
    const held = createTransactionHoldDriver(createNodeSqliteDriver());
    const store = createSqliteReplicaRowStore(held.driver, REPLICA_ROW_STORE_SCHEMA_VERSION);
    const prodQueueSpec = SYNC_PERSIST_RESOURCES.get(AgentQueueCollection.prefix)!;
    const cache = createCache(store, {
      syncResources: new Map([[AgentQueueCollection.prefix, { ...prodQueueSpec, max: 2 }]]),
    });

    const keyA = queueKey("agent-a");
    const keyB = queueKey("agent-b");
    const keyC = queueKey("agent-c");
    cache.commitSyncRow("srv-1", keyA, makeQueueEntry(["a1"]));
    cache.commitSyncRow("srv-1", keyB, makeQueueEntry(["b1"]));
    await cache.flush();

    // Start an in-flight delete of keyA; while in flight, re-save keyA (newest!) and add keyC.
    const hold = held.holdNextTransaction();
    cache.deleteSyncRow("srv-1", keyA);
    const deleting = cache.flush();
    await hold.entered;
    cache.commitSyncRow("srv-1", keyA, makeQueueEntry(["a2"]));
    cache.commitSyncRow("srv-1", keyC, makeQueueEntry(["c1"]));
    hold.release();
    await deleting;
    await cache.flush();

    // keyB (oldest written) must be evicted — keyA kept its newest rank despite the in-flight delete.
    expect((await store.read("srv-1", ["sync"])).map((row) => row.id).sort()).toEqual(
      [keyA, keyC].sort(),
    );
  });

  it("drops sync rows before whole-host eviction touches directory, timeline, or accounts rows", async () => {
    const store = sqliteStore();
    const cache = createCache(store, { maxBytes: 2_500 }, ["srv-a", "srv-b"]);

    cache.commitAccounts("srv-a", [
      { id: "acc_owner", service: false, label: "Owner", avatarRevision: null },
    ]);
    cache.commitSyncRow(
      "srv-a",
      queueKey("agent-1"),
      makeQueueEntry(["m1"], { text: "a".repeat(1_200) }),
    );
    await cache.flush();

    cache.commitAccounts("srv-b", [
      { id: "acc_owner", service: false, label: "Owner B", avatarRevision: null },
    ]);
    cache.commitTimeline("srv-b", "agent-b", {
      agentId: "agent-b",
      items: [
        {
          id: "u1",
          kind: "user_message",
          text: "b".repeat(1_400),
          timestamp: new Date("2026-12-26T10:00:00.000Z"),
        },
      ],
      range: null,
      hasOlder: false,
    });
    await cache.flush();

    expect(await cache.readSyncRow("srv-a", queueKey("agent-1"))).toBeNull();
    expect(await cache.readAccounts("srv-a")).toEqual([
      { id: "acc_owner", service: false, label: "Owner", avatarRevision: null },
    ]);
    expect((await cache.readTimeline("srv-b", "agent-b"))?.items).toHaveLength(1);
  });

  it("preserves exact write/delete call order per key, including while a write is in flight and across restarts", async () => {
    const held = createTransactionHoldDriver(createNodeSqliteDriver());
    const store = createSqliteReplicaRowStore(held.driver, REPLICA_ROW_STORE_SCHEMA_VERSION);
    const cache = createCache(store);
    const persistence = adapterFor(cache);

    const key = queueKey("agent-order");
    const first = makeQueueEntry(["m1"]);

    persistence.save(key, { cursor: first.cursor, state: first.state, hasOlder: false });
    persistence.delete(key);
    await cache.flush();
    expect(await cache.readSyncRow("srv-1", key)).toBeNull();

    const hold = held.holdNextTransaction();
    persistence.save(key, { cursor: first.cursor, state: first.state, hasOlder: false });
    const flushing = cache.flush();
    await hold.entered;
    persistence.delete(key);
    hold.release();
    await flushing;
    await cache.flush();

    expect(await cache.readSyncRow("srv-1", key)).toBeNull();
    expect(await adapterFor(createCache(store)).load(key)).toBeNull();
  });

  it("reconcileSyncAccount wipes mismatched account rows on disk and pending while keeping matching ones", async () => {
    const store = sqliteStore();
    const cache = createCache(store);
    const aliceQueue = queueKey("agent-alice");
    const bobQueue = queueKey("agent-bob");
    const aliceArchive = archivedAgentKey("ws-1");

    cache.commitSyncRow("srv-1", aliceQueue, makeQueueEntry(["a1"], { accountId: "acc_alice" }));
    cache.commitSyncRow("srv-1", bobQueue, makeQueueEntry(["b1"], { accountId: "acc_bob" }));
    await cache.flush();

    cache.commitSyncRow("srv-1", aliceArchive, {
      accountId: "acc_alice",
      cursor: { epoch: "e1", afterSeq: 1 },
      hasOlder: false,
      state: {
        items: [
          {
            seq: 1,
            value: {
              id: "ag-1",
              title: "Old",
              provider: "claude",
              archivedAt: "2026-12-26T10:00:00.000Z",
            },
          },
        ],
        meta: { hasOlder: false, complete: true },
      },
    });

    const dropped = await cache.reconcileSyncAccount("srv-1", "acc_bob");
    await cache.flush();

    expect(dropped.sort()).toEqual([aliceArchive, aliceQueue].sort());
    expect(await cache.readSyncRow("srv-1", aliceQueue)).toBeNull();
    expect(await cache.readSyncRow("srv-1", aliceArchive)).toBeNull();
    expect(await cache.readSyncRow("srv-1", bobQueue)).toEqual(
      makeQueueEntry(["b1"], { accountId: "acc_bob" }),
    );
  });

  it("persists heartbeat.live ScheduleSummary rows and overwrites cleanly with empty items", async () => {
    const store = sqliteStore();
    const cache = createCache(store);
    const key = formatSyncPartitionKey(LiveHeartbeatCollection, {});
    const heartbeat = {
      id: "hb-1",
      name: "Daily probe",
      prompt: "Check upstream",
      cadence: { type: "cron" as const, expression: "0 8 * * *" },
      target: { type: "agent" as const, agentId: "11111111-1111-4111-8111-111111111111" },
      status: "active" as const,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      nextRunAt: "2026-12-09T08:00:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
    };

    const entry: CachedSyncEntry = {
      accountId: "acc_owner",
      cursor: { epoch: "epoch-hb", afterSeq: 1 },
      hasOlder: false,
      state: { items: [{ seq: 1, value: heartbeat }], meta: null },
    };
    cache.commitSyncRow("srv-1", key, entry);
    await cache.flush();

    expect(await createCache(store).readSyncRow("srv-1", key)).toEqual(entry);

    // Overwriting with an empty live set must persist `items: []` (not keep stale heartbeats).
    const empty: CachedSyncEntry = {
      accountId: "acc_owner",
      cursor: { epoch: "epoch-hb", afterSeq: 2 },
      hasOlder: false,
      state: { items: [], meta: null },
    };
    cache.commitSyncRow("srv-1", key, empty);
    await cache.flush();

    expect(await createCache(store).readSyncRow("srv-1", key)).toEqual(empty);
  });

  it("normalizes queued attachment defaults and rejects malformed heartbeat GUIDs", async () => {
    const store = sqliteStore();
    await store.open();
    const qKey = queueKey("agent-attach");
    const hbKey = formatSyncPartitionKey(LiveHeartbeatCollection, {});

    await store.apply({
      upserts: [
        {
          serverId: "srv-1",
          kind: "sync",
          id: qKey,
          payload: JSON.stringify({
            build: "0.23.0",
            accountId: "acc_owner",
            cursor: { epoch: "e1", afterSeq: 1 },
            hasOlder: false,
            items: [
              {
                seq: 1,
                value: {
                  ...queuedItem("m1", 1),
                  attachments: [
                    {
                      type: "forge_change_request",
                      mimeType: "application/paseo-forge-change-request",
                      number: 12,
                      title: "PR",
                      url: "https://github.com/org/repo/pull/12",
                    },
                    {
                      type: "text",
                      mimeType: "text/plain",
                      contextKind: "unknown_kind",
                      text: "note",
                    },
                  ],
                },
              },
            ],
            meta: { held: false },
          }),
        },
        {
          serverId: "srv-1",
          kind: "sync",
          id: hbKey,
          payload: JSON.stringify({
            build: "0.23.0",
            accountId: "acc_owner",
            cursor: { epoch: "e1", afterSeq: 1 },
            hasOlder: false,
            items: [
              {
                seq: 1,
                value: {
                  id: "hb-bad",
                  name: "Bad",
                  prompt: "Check",
                  cadence: { type: "every", everyMs: 60_000 },
                  target: { type: "agent", agentId: "not-a-guid" },
                  status: "active",
                  createdAt: "2026-12-01T00:00:00.000Z",
                  updatedAt: "2026-12-01T00:00:00.000Z",
                  nextRunAt: null,
                  lastRunAt: null,
                  pausedAt: null,
                  expiresAt: null,
                  maxRuns: null,
                },
              },
            ],
            meta: null,
          }),
        },
      ],
      deletes: [],
    });

    const cache = createCache(store);
    const restored = await cache.readSyncRow("srv-1", qKey);
    expect(restored).not.toBeNull();
    const attachments = (
      restored!.state.items[0]!.value as { attachments: Array<Record<string, unknown>> }
    ).attachments;
    expect(attachments[0]?.forge).toBe("github");
    expect(attachments[1]).not.toHaveProperty("contextKind");
    expect(await cache.readSyncRow("srv-1", hbKey)).toBeNull();
    expect(await store.read("srv-1", ["sync"], [hbKey])).toEqual([]);
  });
});
