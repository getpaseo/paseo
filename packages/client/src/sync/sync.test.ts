import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineSyncCollection,
  type SyncCollectionDelta,
  type SyncCollectionSnapshot,
  type SyncResponsePayload,
  type SyncUpdatePayload,
} from "@getpaseo/protocol/sync/descriptor";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { AgentQueueCollection } from "@getpaseo/protocol/sync/resources";
import { afterEach, describe, expect, test, vi } from "vitest";
// The daemon side of these proofs is the server's own sync code; the client never ships it.
import type { PersistedQueuedMessage } from "../../../server/src/server/agent/agent-messages/store.js";
import { createAgentQueueBackend } from "../../../server/src/server/session/agent-queue-source.js";
import {
  createDirectoryBackend,
  createDirectorySource,
  type DirectoryAgent,
  directoryProjection,
  TestDirectory,
} from "../../../server/src/server/sync/test-utils/directory.js";
import { SyncRefusedError } from "../../../server/src/server/sync/index.js";
import {
  createSyncTestHost,
  type SyncTestConnection,
  type SyncTestHost,
  type SyncTestRoute,
  syncRoute,
} from "../../../server/src/server/sync/test-utils/host.js";
import {
  createMemoryTimelineStore,
  createTimelineBackend,
  TestTimeline,
  type TimelineRow,
  type TimelineStore,
  timelineReducer,
} from "../../../server/src/server/sync/test-utils/timeline.js";
import { openSqliteTimelineStore } from "../../../server/src/server/sync/test-utils/sqlite-timeline.js";
import { DaemonClientCore, type Logger } from "../daemon-client-core.js";
import { OwnedSubscriptions } from "../connection/owned.js";
import {
  createMemorySyncPersistence,
  decodePersistedSyncState,
  encodePersistedSyncState,
  formatSyncPartitionKey,
  parseSyncPartitionKey,
  SyncedStoreRegistry,
  SyncRpcError,
  type SyncHost,
  type SyncPersistence,
  type SyncRequestMessage,
  type SyncResponse,
  type SyncSnapshot,
  type SyncStatus,
  type SyncStore,
} from "./index.js";
import { MAX_PENDING_BYTES, MAX_PENDING_FRAMES } from "./registry.js";

type AgentQueueState = NonNullable<
  ReturnType<ReturnType<DaemonClientCore["agentQueue"]>["getSnapshot"]>["data"]
>;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/**
 * Runs `act`, then everything due in the next minute, on a clock the test controls: a retry or a
 * message that was going to happen has happened when this resolves.
 */
async function playOutAMinute(act: () => unknown): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act();
    await vi.advanceTimersByTimeAsync(60_000);
  } finally {
    vi.useRealTimers();
  }
}

function startHost<TSession>(
  routes: SyncTestRoute<TSession>[],
  features: Record<string, boolean> = {},
): SyncTestHost<TSession> {
  const host = createSyncTestHost<TSession>({ routes, features });
  cleanups.push(() => host.close());
  return host;
}

async function connect<TSession>(
  host: SyncTestHost<TSession>,
  session: TSession,
  options: { persistence?: SyncPersistence } = {},
): Promise<DaemonClientCore> {
  const client = new DaemonClientCore({
    url: "ws://sync-test.invalid",
    clientId: "sync-test-client",
    transportFactory: host.transportFactory(session),
    reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 20 },
    livenessHeartbeat: false,
    logger: silent,
    syncBackoff: { initialMs: 20, maxMs: 40 },
    ...(options.persistence ? { syncPersistence: options.persistence } : {}),
  });
  cleanups.push(() => client.close());
  await client.connect();
  return client;
}

/** Subscribes to a store and records every status it passes through. */
function watch<T>(store: SyncStore<T>) {
  const statuses: SyncStatus[] = [];
  const unsubscribe = store.subscribe(() => {
    const { status } = store.getSnapshot();
    if (statuses.at(-1) !== status) statuses.push(status);
  });
  cleanups.push(unsubscribe);
  return {
    store,
    statuses,
    unsubscribe,
    snapshot: (): SyncSnapshot<T> => store.getSnapshot(),
    ready: () => expect.poll(() => store.getSnapshot().status).toBe("ready"),
  };
}

/** Persistence that keeps rows as JSON, as the app's does, and records what it deletes. */
function jsonPersistence() {
  const rows = new Map<string, string>();
  const deleted: string[] = [];
  const persistence: SyncPersistence = {
    load: (key) => {
      const row = rows.get(key);
      return row === undefined ? null : JSON.parse(row);
    },
    save: (key, value) => {
      rows.set(key, JSON.stringify(value));
    },
    delete: (key) => {
      deleted.push(key);
      rows.delete(key);
    },
  };
  return { persistence, rows, deleted };
}

type AnyResponse = SyncResponsePayload<unknown, unknown>;

/** Matches messages by type, including the test resources the daemon's union does not name. */
const ofType =
  (type: string) =>
  (message: { type: string }): boolean =>
    message.type === type;

function responses(connection: SyncTestConnection, type: string): AnyResponse[] {
  return connection.sent
    .filter(ofType(type))
    .map((message) => (message as unknown as { payload: AnyResponse }).payload);
}

function currentConnection<TSession>(host: SyncTestHost<TSession>): SyncTestConnection {
  const connection = host.connections.at(-1);
  if (!connection) throw new Error("No connection");
  return connection;
}

describe("agent queue", () => {
  function createQueueSource() {
    const records = new Map<string, PersistedQueuedMessage>();
    const listeners = new Set<(agentId: string) => void>();
    let held = false;
    let seq = 0;
    const changed = () => {
      for (const listener of Array.from(listeners)) listener("agent-1");
    };
    return {
      enqueue(id: string, text: string) {
        seq += 1;
        records.set(id, {
          id,
          recipientId: "agent-1",
          seq,
          enqueuedAt: `2026-11-30T08:00:0${seq}.000Z`,
          text,
          attachments: [],
          source: null,
          unarchive: false,
          clearPendingPermissions: false,
          urgency: null,
          held: false,
          state: "queued",
        });
        changed();
      },
      dispatch(id: string) {
        records.set(id, { ...records.get(id)!, state: "dispatching" });
        changed();
      },
      remove(id: string) {
        records.delete(id);
        changed();
      },
      hold(value: boolean) {
        held = value;
        changed();
      },
      agentMessages: {
        list: async () => ({ held, items: Array.from(records.values()) }),
        onChange: (listener: (agentId: string) => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    };
  }

  function startQueueHost(
    source: ReturnType<typeof createQueueSource>,
    options: {
      /** Stands in for the message store failing the next reads. */
      readFailures?: Error[];
      authorize?: () => void;
      features?: Record<string, boolean>;
    } = {},
  ) {
    const backend = createAgentQueueBackend({ agentMessages: source.agentMessages });
    cleanups.push(() => backend.close());
    const route = syncRoute({
      resource: AgentQueueCollection,
      backend: {
        ...backend,
        read: (...input) => {
          const failure = options.readFailures?.shift();
          return failure ? Promise.reject(failure) : backend.read(...input);
        },
      },
      ...(options.authorize ? { authorize: options.authorize } : {}),
    });
    return startHost([route], { agentMessageQueue: true, ...options.features });
  }

  /** A queue with one item, synced and saved. */
  async function openQueue(options: Parameters<typeof startQueueHost>[1] = {}) {
    const source = createQueueSource();
    source.enqueue("m1", "first");
    const host = startQueueHost(source, options);
    const storage = jsonPersistence();
    const client = await connect(host, undefined, { persistence: storage.persistence });
    const queue = watch(client.agentQueue("agent-1"));
    await queue.ready();
    await expect.poll(() => storage.rows.size).toBe(1);
    const ids = () => queue.snapshot().data?.items.map((item) => item.id);
    return { source, host, storage, client, queue, ids };
  }

  test("keeps its items through a daemon error on reconnect and catches up on a retry", async () => {
    const readFailures: Error[] = [];
    const { source, host, storage, queue, ids } = await openQueue({ readFailures });
    const failed: Array<{ status: SyncStatus; ids?: string[]; error: string }> = [];
    cleanups.push(
      queue.store.subscribe(() => {
        const { status, error } = queue.snapshot();
        if (error) failed.push({ status, ids: ids(), error: error.message });
      }),
    );

    const busy = "SQLITE_BUSY: database is locked";
    readFailures.push(new Error(busy), new Error(busy));
    await host.connections[0]!.drop();
    source.enqueue("m2", "second");

    await expect.poll(ids).toEqual(["m1", "m2"]);
    await queue.ready();
    expect(failed).toEqual([
      { status: "retrying", ids: ["m1"], error: busy },
      { status: "retrying", ids: ["m1"], error: busy },
    ]);
    expect(queue.snapshot().error).toBeNull();
    expect(storage.deleted).toEqual([]);
    const reread = responses(currentConnection(host), "agent.queue.sync.response").at(-1);
    expect(reread?.sync).toMatchObject({ mode: "changes" });
  });

  test.each(["not_found", "forbidden"] as const)(
    "drops its items and stops asking when the daemon refuses with %s",
    async (code) => {
      let refused = false;
      const { host, storage, queue } = await openQueue({
        authorize: () => {
          if (refused) throw new SyncRefusedError(code, "Unknown agent 'agent-1'");
        },
      });

      refused = true;
      await playOutAMinute(() => host.connections[0]!.drop());

      expect(queue.snapshot().status).toBe("error");
      expect(queue.snapshot().data).toBeNull();
      expect(storage.rows.size).toBe(0);
      expect(host.received("agent.queue.sync.request")).toHaveLength(2);
    },
  );

  test("treats a request the daemon does not permit as a refusal", async () => {
    const { host, storage, client } = await openQueue();
    await client.close();
    const returning = await connect(host, undefined, { persistence: storage.persistence });
    currentConnection(host).rewriteNext(ofType("agent.queue.sync.response"), (message) => ({
      type: "rpc_error",
      payload: {
        requestId: (message as { payload: { requestId: string } }).payload.requestId,
        requestType: "agent.queue.sync.request",
        error: "Not permitted",
        code: "access_denied",
      },
    }));

    let queue!: ReturnType<typeof watch<AgentQueueState>>;
    await playOutAMinute(() => {
      queue = watch(returning.agentQueue("agent-1"));
    });

    expect(queue.snapshot().status).toBe("error");
    expect(queue.snapshot().error).toMatchObject({ message: "Not permitted", code: "forbidden" });
    expect(queue.snapshot().data).toBeNull();
    expect(storage.rows.size).toBe(0);
    expect(host.received("agent.queue.sync.request")).toHaveLength(2);
  });

  test("an older daemon's error still drops the items, since it cannot say why", async () => {
    const readFailures: Error[] = [];
    const { host, storage, queue } = await openQueue({
      readFailures,
      features: { syncErrorCodes: false },
    });

    readFailures.push(new Error("Unknown agent 'agent-1'"));
    await playOutAMinute(() => host.connections[0]!.drop());

    expect(queue.snapshot().status).toBe("error");
    const { error } = queue.snapshot();
    expect(error).toBeInstanceOf(SyncRpcError);
    expect(error).toMatchObject({ message: "Unknown agent 'agent-1'", code: undefined });
    expect(queue.snapshot().data).toBeNull();
    expect(storage.rows.size).toBe(0);
    expect(host.received("agent.queue.sync.request")).toHaveLength(2);
  });

  test("a one-off read asks for the whole queue and leaves the saved copy alone", async () => {
    let refused = false;
    const { source, host, storage, client, queue } = await openQueue({
      authorize: () => {
        if (refused) throw new SyncRefusedError("forbidden", "Not allowed");
      },
    });
    queue.unsubscribe();
    const saved = [...storage.rows];
    source.enqueue("m2", "second");

    const { items } = await client.listAgentQueue("agent-1");
    expect(items.map((item) => item.id)).toEqual(["m1", "m2"]);
    refused = true;
    await expect(client.listAgentQueue("agent-1")).rejects.toThrow("Not allowed");

    const reads = host.received("agent.queue.sync.request").slice(1);
    expect(reads).toHaveLength(2);
    for (const read of reads) expect(read).not.toHaveProperty("sync");
    expect([...storage.rows]).toEqual(saved);
    expect(storage.deleted).toEqual([]);
  });

  test.each([
    [
      "throws",
      (): void => {
        throw new Error("disk full");
      },
    ],
    ["rejects", () => Promise.reject(new Error("disk full"))],
  ])("syncs, and still drops refused items, when its cache %s", async (_how, breakDown) => {
    let refused = false;
    const source = createQueueSource();
    source.enqueue("m1", "first");
    const host = startQueueHost(source, {
      authorize: () => {
        if (refused) throw new SyncRefusedError("forbidden", "Not allowed");
      },
    });
    const client = await connect(host, undefined, {
      persistence: {
        load: () => breakDown() as Promise<never>,
        save: breakDown,
        delete: breakDown,
      },
    });
    const queue = watch(client.agentQueue("agent-1"));
    await queue.ready();
    expect(queue.snapshot().data?.items.map((item) => item.id)).toEqual(["m1"]);

    refused = true;
    await playOutAMinute(() => host.connections[0]!.drop());

    expect(queue.snapshot().status).toBe("error");
    expect(queue.snapshot().data).toBeNull();
  });

  test.each([
    {
      name: "cannot be deleted",
      breakCache: (persistence: SyncPersistence): SyncPersistence => ({
        ...persistence,
        delete: () => Promise.reject(new Error("disk full")),
      }),
    },
    {
      name: "was still being written",
      // The write from before the refusal lands after it.
      breakCache: (persistence: SyncPersistence, written: Promise<void>): SyncPersistence => ({
        ...persistence,
        save: (key, value) => written.then(() => persistence.save(key, value)),
      }),
    },
  ])("reopens without refused items whose saved copy $name", async ({ breakCache }) => {
    let refused = false;
    const source = createQueueSource();
    source.enqueue("m1", "first");
    const host = startQueueHost(source, {
      authorize: () => {
        if (refused) throw new SyncRefusedError("forbidden", "Not allowed");
      },
    });
    const storage = jsonPersistence();
    let finishWrites!: () => void;
    const written = new Promise<void>((resolve) => {
      finishWrites = resolve;
    });
    const client = await connect(host, undefined, {
      persistence: breakCache(storage.persistence, written),
    });
    const queue = watch(client.agentQueue("agent-1"));
    await queue.ready();
    refused = true;
    await playOutAMinute(() => host.connections[0]!.drop());
    expect(queue.snapshot().status).toBe("error");
    queue.unsubscribe();
    finishWrites();
    await expect.poll(() => storage.rows.size).toBe(1);

    // The cache loads at once, so this is what shows before the host answers.
    refused = false;
    const reopened = watch(client.agentQueue("agent-1"));
    expect(reopened.snapshot()).toMatchObject({ status: "loading", data: null });

    // What the host sends next is good to show again.
    await reopened.ready();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    reopened.unsubscribe();
    const again = watch(client.agentQueue("agent-1"));
    expect(again.snapshot().status).toBe("stale");
    expect(again.snapshot().data?.items.map((item) => item.id)).toEqual(["m1"]);
  });

  test("survives JSON persistence with byId Map and per-item seqs intact across reload", async () => {
    const storage = jsonPersistence();
    const fake = createDeferredHost({ updateType: TestDirectory.updateType });
    const first = new SyncedStoreRegistry({ host: fake.host, persistence: storage.persistence });
    const firstStore = first.store(TestDirectory, {});
    cleanups.push(
      firstStore.subscribe(() => {}),
      () => first.clear(),
    );
    (await fake.request(1)).resolve({
      requestId: "req-1",
      subscriptionId: "sub-1",
      sync: { mode: "snapshot", epoch: "e1", headSeq: 5 },
      snapshot: {
        items: [
          { seq: 5, value: { id: "a", title: "Alpha v5", provider: "claude" } },
          { seq: 3, value: { id: "b", title: "Beta v3", provider: "codex" } },
        ],
        meta: null,
      },
      error: null,
    });
    await expect.poll(() => firstStore.getSnapshot().status).toBe("ready");
    first.clear();

    // Cold reload through JSON-only persistence: Map and private seq versions must survive.
    const second = new SyncedStoreRegistry({ host: fake.host, persistence: storage.persistence });
    const secondStore = second.store(TestDirectory, {});
    cleanups.push(
      secondStore.subscribe(() => {}),
      () => second.clear(),
    );
    expect(secondStore.getSnapshot().status).toBe("stale");
    expect(secondStore.getSnapshot().data?.byId).toBeInstanceOf(Map);
    expect(secondStore.getSnapshot().data?.byId.get("a")?.title).toBe("Alpha v5");

    const catchUp = await fake.request(2);
    expect(catchUp.message.sync).toEqual({ epoch: "e1", afterSeq: 5 });
    // Send a delta with an older seq (2) for "a" (already at seq 5) and a newer removal for "b".
    catchUp.resolve({
      requestId: "req-2",
      subscriptionId: "sub-2",
      sync: { mode: "changes", epoch: "e1", headSeq: 6 },
      delta: {
        upserts: [{ seq: 2, value: { id: "a", title: "Stale v2", provider: "claude" } }],
        removals: [{ id: "b", seq: 6 }],
      },
      error: null,
    });
    await expect.poll(() => secondStore.getSnapshot().status).toBe("ready");
    expect(secondStore.getSnapshot().data?.items.map((item) => `${item.id}:${item.title}`)).toEqual(
      ["a:Alpha v5"],
    );
    expect(storage.deleted).toEqual([]);
  });

  test("replaces a saved queue it can no longer hydrate with a fresh snapshot", async () => {
    const { host, storage, client } = await openQueue();
    await client.close();
    // Corrupt the stored snapshot so hydration fails and the client falls back to a fresh snapshot.
    const key = JSON.stringify([AgentQueueCollection.prefix, "agent-1"]);
    const saved = JSON.parse(storage.rows.get(key)!) as PersistedSyncState<unknown>;
    storage.rows.set(key, JSON.stringify({ ...saved, state: null }));

    const returning = await connect(host, undefined, { persistence: storage.persistence });

    const queue = watch(returning.agentQueue("agent-1"));
    await queue.ready();

    expect(queue.snapshot().data?.items.map((item) => item.id)).toEqual(["m1"]);
    expect(storage.deleted).toEqual([key]);
    const cursors = host
      .received("agent.queue.sync.request")
      .map((request) => "sync" in request && request.sync !== undefined);
    expect(cursors).toEqual([false, false]);
  });

  test("paints stale and requests a fresh snapshot when hydrated with a null cursor", async () => {
    const storage = jsonPersistence();
    const fake = createDeferredHost({ updateType: TestDirectory.updateType });
    const key = formatSyncPartitionKey(TestDirectory, {});
    storage.rows.set(
      key,
      JSON.stringify({
        cursor: null,
        hasOlder: false,
        state: {
          items: [{ seq: 2, value: { id: "a", title: "Cached Alpha", provider: "claude" } }],
          meta: null,
        },
      }),
    );

    const registry = new SyncedStoreRegistry({ host: fake.host, persistence: storage.persistence });
    const store = registry.store(TestDirectory, {});
    cleanups.push(
      store.subscribe(() => {}),
      () => registry.clear(),
    );

    expect(store.getSnapshot().status).toBe("stale");
    expect(store.getSnapshot().data?.items.map((item) => item.title)).toEqual(["Cached Alpha"]);
    const request = await fake.request(1);
    expect(request.message.sync).toBeUndefined();

    request.resolve({
      requestId: "req-1",
      subscriptionId: "sub-1",
      sync: { mode: "snapshot", epoch: "e2", headSeq: 1 },
      snapshot: {
        items: [{ seq: 1, value: { id: "a", title: "Fresh Alpha", provider: "claude" } }],
        meta: null,
      },
      error: null,
    });
    await expect.poll(() => store.getSnapshot().status).toBe("ready");
    expect(store.getSnapshot().data?.items.map((item) => item.title)).toEqual(["Fresh Alpha"]);
  });

  test("resetPartitions clears active views and pending overlays without deleting persisted rows, and restarts without cursor", async () => {
    const storage = jsonPersistence();
    const fake = createDeferredHost({ updateType: TestDirectory.updateType });
    const registry = new SyncedStoreRegistry({ host: fake.host, persistence: storage.persistence });
    const store = registry.store(TestDirectory, {});
    cleanups.push(
      store.subscribe(() => {}),
      () => registry.clear(),
    );

    (await fake.request(1)).resolve({
      requestId: "req-1",
      subscriptionId: "sub-1",
      sync: { mode: "snapshot", epoch: "e1", headSeq: 1 },
      snapshot: {
        items: [{ seq: 1, value: { id: "a", title: "Alice item", provider: "claude" } }],
        meta: null,
      },
      error: null,
    });
    await expect.poll(() => store.getSnapshot().status).toBe("ready");

    // Stage an uncommitted optimistic overlay that builds a state even on a null base, plus an
    // overlay on an unsubscribed partition — neither may survive an account reset.
    store.optimistic({
      key: "pending-alice",
      apply: (state) => {
        const nextItem = { id: "p", title: "Pending Alice", provider: "claude" };
        const byId = new Map(state?.byId);
        byId.set(nextItem.id, nextItem);
        return { items: [...byId.values()], byId, meta: null };
      },
    });
    const unsubscribed = registry.store(TestDirectory, { includeBackground: true });
    unsubscribed.optimistic({
      key: "unsub-alice",
      apply: () => ({
        items: [{ id: "u", title: "Unsubscribed Alice", provider: "claude" }],
        byId: new Map([["u", { id: "u", title: "Unsubscribed Alice", provider: "claude" }]]),
        meta: null,
      }),
    });
    expect(store.getSnapshot().pending).toEqual(new Set(["pending-alice"]));

    registry.resetPartitions();
    expect(store.getSnapshot()).toMatchObject({
      status: "loading",
      data: null,
      pending: new Set(),
    });
    expect(unsubscribed.getSnapshot()).toMatchObject({
      status: "loading",
      data: null,
      pending: new Set(),
    });
    expect(storage.deleted).toEqual([]);

    const restart = await fake.request(2);
    expect(restart.message.sync).toBeUndefined();
    restart.resolve({
      requestId: "req-2",
      subscriptionId: "sub-2",
      sync: { mode: "snapshot", epoch: "e1", headSeq: 1 },
      snapshot: {
        items: [{ seq: 1, value: { id: "b", title: "Bob item", provider: "codex" } }],
        meta: null,
      },
      error: null,
    });
    await expect.poll(() => store.getSnapshot().status).toBe("ready");
    expect(store.getSnapshot().data?.items.map((item) => item.title)).toEqual(["Bob item"]);
    expect(store.getSnapshot().pending).toEqual(new Set());
  });

  test("partition codec preserves saved cursor metadata across encode and decode", () => {
    const key = formatSyncPartitionKey(TestDirectory, {});
    expect(parseSyncPartitionKey(key)).toEqual({ prefix: TestDirectory.prefix, key: "foreground" });
    expect(parseSyncPartitionKey("not-json")).toBeNull();

    let seenMeta: unknown = null;
    const reducer = {
      applySnapshot: (snapshot: unknown, meta: unknown) => {
        seenMeta = meta;
        return snapshot;
      },
      toSnapshot: (state: unknown) => state,
    };
    const encoded = encodePersistedSyncState(reducer, {
      cursor: { epoch: "ep-9", afterSeq: 42 },
      state: { ok: true },
      hasOlder: true,
      startSeq: 10,
    });
    expect(decodePersistedSyncState(reducer, encoded)).toEqual({ ok: true });
    expect(seenMeta).toEqual({
      mode: "snapshot",
      epoch: "ep-9",
      headSeq: 42,
      hasOlder: true,
      startSeq: 10,
    });
  });

  test("keeps FIFO order and held state live, and catches up with changes after a reconnect", async () => {
    const source = createQueueSource();
    source.enqueue("m1", "first");
    source.enqueue("m2", "second");
    const host = startQueueHost(source);
    const client = await connect(host, undefined);

    const queue = watch(client.agentQueue("agent-1"));
    await queue.ready();
    const ids = () => queue.snapshot().data?.items.map((item) => `${item.id}:${item.state}`);
    expect(ids()).toEqual(["m1:queued", "m2:queued"]);

    // m1 changes after m2 did, yet it still runs first: the queue orders by enqueue sequence.
    source.dispatch("m1");
    await expect.poll(ids).toEqual(["m1:dispatching", "m2:queued"]);
    const fresh = await connect(host, undefined);
    await expect(fresh.listAgentQueue("agent-1")).resolves.toMatchObject({
      held: false,
      items: [{ id: "m1" }, { id: "m2" }],
    });

    source.hold(true);
    await expect.poll(() => queue.snapshot().data?.meta).toEqual({ held: true });

    await host.connections[0]!.drop();
    await expect.poll(() => queue.snapshot().status).toBe("stale");
    source.remove("m1");
    source.enqueue("m3", "third");
    await expect.poll(() => host.connections.length).toBe(3);
    await queue.ready();
    expect(ids()).toEqual(["m2:queued", "m3:queued"]);
    expect(queue.snapshot().data?.meta).toEqual({ held: true });
    const [resumed] = responses(currentConnection(host), "agent.queue.sync.response");
    expect(resumed?.sync).toMatchObject({ mode: "changes" });
    expect(resumed?.delta).toMatchObject({
      upserts: [{ value: { id: "m3" } }],
      removals: [{ id: "m1" }],
    });
  });
});

describe.each([
  { name: "memory", open: () => createMemoryTimelineStore() },
  {
    name: "sqlite",
    open: () => {
      const dir = mkdtempSync(join(tmpdir(), "paseo-client-sync-"));
      const store = openSqliteTimelineStore(join(dir, "timeline.db"));
      cleanups.push(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });
      return store;
    },
  },
])("chat timeline over $name storage", ({ open }) => {
  function startTimeline(store: TimelineStore) {
    const backend = createTimelineBackend(store);
    const host = startHost([syncRoute({ resource: TestTimeline, backend })]);
    return { backend, host };
  }

  function timelineStore(client: DaemonClientCore) {
    return watch(
      client.sync(TestTimeline, { agentId: "agent-1" }, { reducer: timelineReducer, pageSize: 10 }),
    );
  }

  test("loads the tail, pages back to the start, then follows chunks, tool updates and rewinds", async () => {
    const store = open();
    const { backend, host } = startTimeline(store);
    for (let index = 1; index <= 25; index += 1) backend.append(`r${index}`, `row ${index}`);
    const client = await connect(host, undefined);

    const timeline = timelineStore(client);
    await timeline.ready();
    const rows = () => timeline.snapshot().data?.rows ?? [];
    const ids = () => rows().map((row) => row.id);
    const text = (id: string) => rows().find((row) => row.id === id)?.text;
    expect(ids()).toEqual(Array.from({ length: 10 }, (_, index) => `r${index + 16}`));
    expect(timeline.snapshot().hasOlder).toBe(true);

    while (timeline.snapshot().hasOlder) await timeline.store.loadOlder();
    expect(ids()).toEqual(Array.from({ length: 25 }, (_, index) => `r${index + 1}`));

    backend.append("r26", "partial");
    backend.update("r26", "partial answer");
    backend.update("r20", "tool finished");
    await expect.poll(() => text("r26")).toBe("partial answer");
    expect(text("r20")).toBe("tool finished");

    const r24 = rows().find((row) => row.id === "r24")!;
    backend.retire(r24.seq);
    backend.append("r27", "after the rewind");
    await expect.poll(() => ids().at(-1)).toBe("r27");
    expect(ids().slice(-3)).toEqual(["r22", "r23", "r27"]);
  });

  test("a dropped frame is a gap the client closes with a paged catch-up", async () => {
    const store = open();
    const { backend, host } = startTimeline(store);
    backend.append("r1", "first");
    const client = await connect(host, undefined);
    const timeline = timelineStore(client);
    await timeline.ready();

    const connection = currentConnection(host);
    connection.rewriteNext(ofType("test.timeline.update"), () => null);
    for (let index = 2; index <= 16; index += 1) backend.append(`r${index}`, `row ${index}`);

    const ids = () => timeline.snapshot().data?.rows.map((row) => row.id);
    await expect.poll(ids).toEqual(Array.from({ length: 16 }, (_, index) => `r${index + 1}`));
    const catchUp = connection.received
      .filter(ofType("test.timeline.sync.request"))
      .filter(
        (message) => (message as { page?: { direction: string } }).page?.direction === "after",
      );
    expect(catchUp).toHaveLength(2);
    expect(timeline.snapshot().status).toBe("ready");
  });
});

describe("chat timeline restart", () => {
  test("a cold client resumes from its persisted cursor and the restarted daemon answers with changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-client-sync-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "timeline.db");
    const persistence = createMemorySyncPersistence(8);

    const before = openSqliteTimelineStore(path);
    const first = createTimelineBackend(before);
    first.append("r1", "first");
    first.append("r2", "second");
    const firstHost = createSyncTestHost({
      routes: [syncRoute({ resource: TestTimeline, backend: first })],
    });
    const firstClient = await connect(firstHost, undefined, { persistence });
    const firstTimeline = watch(
      firstClient.sync(TestTimeline, { agentId: "agent-1" }, { reducer: timelineReducer }),
    );
    await firstTimeline.ready();
    firstTimeline.unsubscribe();
    await firstClient.close();
    await firstHost.close();
    before.close();

    const after = openSqliteTimelineStore(path);
    cleanups.push(() => after.close());
    const second = createTimelineBackend(after);
    second.append("r3", "written while the client was away");
    const host = startHost([syncRoute({ resource: TestTimeline, backend: second })]);
    const client = await connect(host, undefined, { persistence });

    const timeline = watch(
      client.sync(TestTimeline, { agentId: "agent-1" }, { reducer: timelineReducer }),
    );
    // The cache shows at once, before the daemon answers.
    expect(timeline.snapshot()).toMatchObject({ status: "stale" });
    expect(timeline.snapshot().data?.rows.map((row) => row.id)).toEqual(["r1", "r2"]);
    await timeline.ready();
    expect(timeline.snapshot().data?.rows.map((row) => row.id)).toEqual(["r1", "r2", "r3"]);
    const [resumed] = responses(currentConnection(host), "test.timeline.sync.response");
    expect(resumed?.sync).toMatchObject({ mode: "changes", epoch: after.epoch });
  });
});

describe("agent directory", () => {
  interface Session {
    providers: ReadonlySet<string>;
  }

  const agent = (id: string, provider: string, extra: Partial<DirectoryAgent> = {}) => ({
    id,
    title: id,
    provider,
    ...extra,
  });

  function startDirectory(
    initial: DirectoryAgent[],
    options: Parameters<typeof createDirectoryBackend>[1] = {},
  ) {
    const source = createDirectorySource(initial);
    const backend = createDirectoryBackend(source, options);
    cleanups.push(() => backend.close());
    const host = startHost<Session>([
      syncRoute({
        resource: TestDirectory,
        backend,
        project: (session) => directoryProjection(session.providers),
      }),
    ]);
    return { source, backend, host };
  }

  const titles = (store: { snapshot: () => SyncSnapshot<{ items: readonly DirectoryAgent[] }> }) =>
    store.snapshot().data?.items.map((item) => item.id);

  test("equivalent args share one subscription, and each session sees only its providers without false gaps", async () => {
    const active: Array<[string, boolean]> = [];
    const { source, host } = startDirectory(
      [agent("a", "claude"), agent("b", "codex"), agent("z", "claude", { background: true })],
      { onActiveChange: (args, value) => active.push([TestDirectory.key(args), value]) },
    );
    const client = await connect(host, { providers: new Set(["claude"]) });

    const plain = watch(client.sync(TestDirectory, {}));
    const explicit = watch(client.sync(TestDirectory, { includeBackground: false }));
    await plain.ready();
    await explicit.ready();
    expect(host.received("test.directory.sync.request")).toHaveLength(1);
    expect(titles(plain)).toEqual(["a"]);
    expect(active).toEqual([["foreground", true]]);

    // Changes this session may not see advance the sequence but send nothing, so no gap.
    source.set(agent("c", "codex"));
    await expect.poll(() => source.reads).toBe(2);
    source.set(agent("b", "codex", { title: "b2" }));
    await expect.poll(() => source.reads).toBe(3);
    source.set(agent("d", "claude"));
    await expect.poll(() => titles(plain)).toEqual(["a", "d"]);
    expect(host.received("test.directory.sync.request")).toHaveLength(1);
    expect(titles(explicit)).toEqual(["a", "d"]);

    plain.unsubscribe();
    explicit.unsubscribe();
    await expect
      .poll(() => active)
      .toEqual([
        ["foreground", true],
        ["foreground", false],
      ]);
  });

  test("a reconnect catches up with upserts and removals", async () => {
    const { source, host } = startDirectory([agent("a", "claude"), agent("b", "claude")]);
    const client = await connect(host, { providers: new Set(["claude"]) });
    const directory = watch(client.sync(TestDirectory, {}));
    await directory.ready();

    await currentConnection(host).drop();
    source.delete("a");
    source.set(agent("c", "claude"));
    await expect.poll(() => host.connections.length).toBe(2);
    await expect.poll(() => titles(directory)).toEqual(["b", "c"]);
    const [resumed] = responses(currentConnection(host), "test.directory.sync.response");
    expect(resumed?.sync).toMatchObject({ mode: "changes" });
    expect(resumed?.delta).toMatchObject({
      upserts: [{ value: { id: "c" } }],
      removals: [{ id: "a" }],
    });
  });

  test("a partition the daemon evicted comes back as a snapshot in a new epoch", async () => {
    const { host } = startDirectory(
      [agent("a", "claude"), agent("bg", "claude", { background: true })],
      { maxRetainedPartitions: 1 },
    );
    const client = await connect(host, { providers: new Set(["claude"]) });

    const all = watch(client.sync(TestDirectory, { includeBackground: true }));
    await all.ready();
    all.unsubscribe();
    const foreground = watch(client.sync(TestDirectory, {}));
    await foreground.ready();
    foreground.unsubscribe();
    // The daemon now retains only the foreground partition and has dropped the other.
    await expect
      .poll(
        () => currentConnection(host).sent.filter(ofType("subscription.release.response")).length,
      )
      .toBe(2);

    const again = watch(client.sync(TestDirectory, { includeBackground: true }));
    expect(again.snapshot().status).toBe("stale");
    await again.ready();
    expect(titles(again)).toEqual(["a", "bg"]);
    const reread = responses(currentConnection(host), "test.directory.sync.response").at(-1);
    expect(reread?.sync).toMatchObject({ mode: "snapshot", reason: "epoch_changed" });
  });

  test("a broken response backs off and retries until the store is ready", async () => {
    const { host } = startDirectory([agent("a", "claude")]);
    const client = await connect(host, { providers: new Set(["claude"]) });
    const connection = currentConnection(host);
    const stripSync: Parameters<SyncTestConnection["rewriteNext"]>[1] = (message) =>
      ({
        ...message,
        payload: { ...(message as { payload: object }).payload, sync: undefined },
      }) as typeof message;
    for (let index = 0; index < 3; index += 1) {
      connection.rewriteNext(ofType("test.directory.sync.response"), stripSync);
    }
    const requestCount = () => host.received("test.directory.sync.request").length;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const directory = watch(client.sync(TestDirectory, {}));
      const published: boolean[] = [];
      cleanups.push(
        directory.store.subscribe(() => published.push(directory.snapshot().error !== null)),
      );
      // Polling would move the fake clock, so this waits for the store to say it heard back.
      const nextPublish = () =>
        new Promise<void>((resolve) => {
          const unsubscribe = directory.store.subscribe(() => {
            unsubscribe();
            resolve();
          });
        });
      let answered = nextPublish();
      // Doubles from 20ms, then stays at the 40ms cap.
      for (const [index, delay] of [20, 40, 40].entries()) {
        await answered;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(requestCount()).toBe(index + 1);
        answered = nextPublish();
        await vi.advanceTimersByTimeAsync(1);
        expect(requestCount()).toBe(index + 2);
      }

      await answered;
      expect(directory.statuses).toEqual(["retrying", "ready"]);
      // A retry starting publishes nothing: a reader sees one failure after another, then the data.
      expect(published).toEqual([true, true, true, false]);
      expect(titles(directory)).toEqual(["a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a refused partition waits for a manual retry", async () => {
    const source = createDirectorySource([agent("a", "claude")]);
    const backend = createDirectoryBackend(source);
    cleanups.push(() => backend.close());
    let allowed = false;
    const host = startHost<Session>([
      syncRoute({
        resource: TestDirectory,
        backend,
        authorize: () => {
          if (!allowed) throw new SyncRefusedError("forbidden", "Not allowed");
        },
      }),
    ]);
    const client = await connect(host, { providers: new Set(["claude"]) });

    const store = client.sync(TestDirectory, {});
    const directory = watch(store);
    await expect.poll(() => directory.snapshot().status).toBe("error");
    expect(directory.snapshot().error?.message).toBe("Not allowed");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(host.received("test.directory.sync.request")).toHaveLength(1);

    allowed = true;
    store.retry();
    expect(directory.snapshot().status).toBe("retrying");
    await directory.ready();
    expect(directory.statuses).toEqual(["error", "retrying", "ready"]);
    expect(titles(directory)).toEqual(["a"]);
  });
});

describe("optimistic overlays", () => {
  const idsOf = (watched: {
    snapshot(): SyncSnapshot<{ readonly items: readonly DirectoryAgent[] }>;
  }) => watched.snapshot().data?.items.map((item) => item.id) ?? [];

  function startDirectory(initial: DirectoryAgent[]) {
    const source = createDirectorySource(initial);
    const backend = createDirectoryBackend(source);
    cleanups.push(() => backend.close());
    const host = startHost([syncRoute({ resource: TestDirectory, backend })]);
    return { source, host };
  }

  function appendAgent(agent: DirectoryAgent) {
    return (
      state: {
        readonly items: readonly DirectoryAgent[];
        readonly byId: ReadonlyMap<string, DirectoryAgent>;
        readonly meta: Record<string, never>;
      } | null,
    ) => {
      if (state?.byId.has(agent.id)) return state;
      const byId = new Map(state?.byId);
      byId.set(agent.id, agent);
      const items = Array.from(byId.values()).sort((a, b) => a.title.localeCompare(b.title));
      return { items, byId, meta: state?.meta ?? {} };
    };
  }

  test("projects across shared partition subscribers, tracks pending keys, rolls back, and never persists optimistic data", async () => {
    const { host } = startDirectory([{ id: "a", title: "Alpha", provider: "claude" }]);
    const persistence = createMemorySyncPersistence();
    const client = await connect(host, undefined, { persistence });

    const first = watch(client.sync(TestDirectory, {}));
    const second = watch(client.sync(TestDirectory, { includeBackground: false }));
    await first.ready();
    expect(first.snapshot().pending).toEqual(new Set());

    // Add through a third handle for the same partition.
    const pending = client.sync(TestDirectory, {}).optimistic({
      key: "b",
      apply: appendAgent({ id: "b", title: "Beta", provider: "codex" }),
      settled: (state) => state.byId.has("b"),
    });

    expect(first.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(second.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(first.snapshot().pending).toEqual(new Set(["b"]));

    // Persistence only keeps authoritative server state as a wire snapshot, never optimistic overlays.
    const persisted = await persistence.load(JSON.stringify([TestDirectory.prefix, "foreground"]));
    expect(
      (persisted?.state as { items: Array<{ value: DirectoryAgent }> } | undefined)?.items.map(
        (item) => item.value.id,
      ),
    ).toEqual(["a"]);

    pending.rollback();
    expect(first.snapshot().data?.items.map((item) => item.id)).toEqual(["a"]);
    expect(second.snapshot().data?.items.map((item) => item.id)).toEqual(["a"]);
    expect(first.snapshot().pending).toEqual(new Set());
  });

  test("drops immediately with zero extra sync requests when commit sees authoritative state already settled", async () => {
    const { source, host } = startDirectory([{ id: "a", title: "Alpha", provider: "claude" }]);
    const client = await connect(host, undefined);
    const directory = watch(client.sync(TestDirectory, {}));
    await directory.ready();
    expect(host.received("test.directory.sync.request")).toHaveLength(1);

    const handle = client.sync(TestDirectory, {}).optimistic({
      key: "b",
      apply: appendAgent({ id: "b", title: "Beta", provider: "codex" }),
      settled: (state) => state.byId.has("b"),
    });

    // Server publishes the live update before commit() runs.
    source.set({ id: "b", title: "Beta", provider: "codex" });
    await expect.poll(() => idsOf(directory)).toEqual(["a", "b"]);
    // Still pending until commit(), with no duplicate row.
    expect(directory.snapshot().pending).toEqual(new Set(["b"]));

    handle.commit();
    expect(idsOf(directory)).toEqual(["a", "b"]);
    expect(directory.snapshot().pending).toEqual(new Set());
    expect(host.received("test.directory.sync.request")).toHaveLength(1);
  });

  test("holds committed overlay without flashing until catch-up confirms, and drops ghosts when host never kept the item", async () => {
    const { source, host } = startDirectory([{ id: "a", title: "Alpha", provider: "claude" }]);
    const client = await connect(host, undefined);
    const directory = watch(client.sync(TestDirectory, {}));
    await directory.ready();

    // Case 1: commit arrives before live update (drop the live frame so catch-up delivers it).
    const connection = currentConnection(host);
    connection.rewriteNext(ofType("test.directory.update"), () => null);
    const seenIds: string[][] = [];
    const unsub = directory.store.subscribe(() => {
      seenIds.push(idsOf(directory));
    });
    cleanups.push(unsub);

    const first = directory.store.optimistic({
      key: "b",
      apply: appendAgent({ id: "b", title: "Beta", provider: "codex" }),
      settled: (state) => state.byId.has("b"),
    });
    source.set({ id: "b", title: "Beta", provider: "codex" });
    first.commit();

    // Never flashed back to ["a"] while catching up.
    await expect.poll(() => directory.snapshot().pending.size).toBe(0);
    expect(directory.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(seenIds.every((ids) => ids.includes("b"))).toBe(true);

    // Case 2: host immediately removed/dispatched the item so authoritative state never contains "c".
    const ghost = directory.store.optimistic({
      key: "c",
      apply: appendAgent({ id: "c", title: "Gamma", provider: "codex" }),
      settled: (state) => state.byId.has("c"),
    });
    expect(directory.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "b", "c"]);
    ghost.commit();

    // Catch-up runs strictly after commit() and clears the overlay cleanly instead of sticking.
    await expect.poll(() => directory.snapshot().pending.size).toBe(0);
    expect(directory.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "b"]);
  });

  test("stacks multiple concurrent overlays, rolls back one independently, and survives reconnect", async () => {
    const { source, host } = startDirectory([{ id: "a", title: "Alpha", provider: "claude" }]);
    const client = await connect(host, undefined);
    const directory = watch(client.sync(TestDirectory, {}));
    await directory.ready();

    const first = directory.store.optimistic({
      key: "b",
      apply: appendAgent({ id: "b", title: "Beta", provider: "codex" }),
      settled: (state) => state.byId.has("b"),
    });
    const second = directory.store.optimistic({
      key: "c",
      apply: appendAgent({ id: "c", title: "Gamma", provider: "codex" }),
      settled: (state) => state.byId.has("c"),
    });
    expect(directory.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(directory.snapshot().pending).toEqual(new Set(["b", "c"]));

    first.rollback();
    expect(directory.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "c"]);
    expect(directory.snapshot().pending).toEqual(new Set(["c"]));

    // Overlay survives disconnect + reconnect, then settles once server has it.
    await host.connections[0]!.drop();
    await expect.poll(() => directory.snapshot().status).toBe("stale");
    expect(directory.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "c"]);
    source.set({ id: "c", title: "Gamma", provider: "codex" });
    await directory.ready();
    second.commit();
    expect(directory.snapshot().data?.items.map((item) => item.id)).toEqual(["a", "c"]);
    expect(directory.snapshot().pending).toEqual(new Set());
  });
});

interface PendingRequest {
  message: SyncRequestMessage;
  resolve: (payload: SyncResponse) => void;
}

/** A SyncHost whose settlements the test orders by hand, so response order is deterministic. */
function createDeferredHost({ updateType: boundUpdateType }: { updateType: string }) {
  const requests: PendingRequest[] = [];
  const subscriptions = new OwnedSubscriptions({
    release: async () => {},
    failed(error) {
      // The host answering a resubscribe with an error reaches the store too; anything else is a bug.
      if (!(error instanceof SyncRpcError)) throw error;
    },
  });
  subscriptions.restore();
  const host: SyncHost = {
    request: (message) =>
      new Promise<SyncResponse>((resolve) => {
        requests.push({ message, resolve });
      }),
    observe: (request) => subscriptions.observe(request),
    namesRefusals: () => true,
  };
  return {
    host,
    get requestCount() {
      return requests.length;
    },
    get subscribeCount() {
      return requests.filter((entry) => entry.message.subscribe).length;
    },
    async request(number: number) {
      await expect.poll(() => requests.length).toBe(number);
      return requests[number - 1]!;
    },
    /**
     * Deterministic event-loop drain, not a sleep: a zero-timer turn runs
     * only after every microtask scheduled before it (the resolve's
     * continuation, generation checks, any commit) has drained.
     */
    flush: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    emitLive(frame: SyncUpdatePayload<unknown>) {
      // Single cast at this seam: the bound test updateTypes ("test.timeline.update",
      // "test.items.update") are not members of the production SessionOutboundMessage
      // union. receive() routes only by payload.subscriptionId, and the registry
      // observer filters by the bound updateType, so the frame reaches its store.
      subscriptions.receive({ type: boundUpdateType, payload: frame } as SessionOutboundMessage);
    },
    reconnect(registry: SyncedStoreRegistry) {
      subscriptions.disconnected();
      registry.disconnected();
      subscriptions.restore();
      registry.connected();
    },
  };
}

const row = (seq: number, id = `r${seq}`): TimelineRow => ({
  seq,
  id,
  text: id,
  updatedSeq: seq,
});

const snapshotResponse = (
  epoch: string,
  headSeq: number,
  rows: TimelineRow[],
  hasOlder = false,
): SyncResponse =>
  ({
    requestId: "req",
    subscriptionId: "sub-1",
    error: null,
    sync: {
      mode: "snapshot",
      epoch,
      headSeq,
      startSeq: rows[0]?.seq,
      hasOlder,
    },
    snapshot: { rows },
  }) as SyncResponse;

const changesResponse = (epoch: string, headSeq: number, rows: TimelineRow[]): SyncResponse =>
  ({
    requestId: "req",
    subscriptionId: "sub-1",
    error: null,
    sync: { mode: "changes", epoch, headSeq },
    delta: { rows, retirements: [] },
  }) as SyncResponse;

const liveFrame = (
  epoch: string,
  prevSeq: number,
  eventRow: TimelineRow,
): SyncUpdatePayload<unknown> => ({
  subscriptionId: "sub-1",
  epoch,
  prevSeq,
  seq: eventRow.seq,
  event: { kind: "row", row: eventRow },
});

async function startStore(options: { persistence?: SyncPersistence; first?: number } = {}) {
  const fake = createDeferredHost({ updateType: TestTimeline.updateType });
  const registry = new SyncedStoreRegistry({
    host: fake.host,
    ...(options.persistence ? { persistence: options.persistence } : {}),
  });
  const store = registry.store(
    TestTimeline,
    { agentId: "agent-1" },
    {
      reducer: timelineReducer,
    },
  );
  const unsubscribe = store.subscribe(() => {});
  cleanups.push(() => {
    unsubscribe();
    registry.clear();
  });
  const ids = () => store.getSnapshot().data?.rows.map((entry) => entry.id) ?? [];
  const first = options.first ?? 1;
  (await fake.request(1)).resolve(snapshotResponse("e1", first, [row(first)], true));
  await expect.poll(ids).toEqual([row(first).id]);
  return { fake, store, ids, registry };
}

describe("pending hold bound", () => {
  interface FakeItem {
    id: string;
    text?: string;
  }
  type FakeSnapshot = SyncCollectionSnapshot<FakeItem, null>;
  type FakeDelta = SyncCollectionDelta<FakeItem, null>;
  type FakeResponse = SyncResponsePayload<FakeSnapshot, FakeDelta>;

  // A real typed collection descriptor (not a cast): keep/index map onto the
  // public SyncedStoreRegistry.store overload.
  const TestItems = defineSyncCollection({
    prefix: "test.items",
    key: () => "k",
    itemId: (item: FakeItem) => item.id,
    compare: (a, b) => a.id.localeCompare(b.id),
  });

  function itemsSnapshotResponse(
    epoch: string,
    headSeq: number,
    items: FakeItem[],
    hasNewer = false,
  ): FakeResponse {
    return {
      requestId: `r-${epoch}-${headSeq}`,
      subscriptionId: "sub-1",
      sync: { mode: "snapshot", epoch, headSeq, ...(hasNewer ? { hasNewer: true } : {}) },
      snapshot: {
        items: items.map((value, index) => ({ seq: headSeq - items.length + index + 1, value })),
        meta: null,
      },
      error: null,
    };
  }

  function framedBytes(frame: SyncUpdatePayload<FakeDelta>): number {
    return new TextEncoder().encode(JSON.stringify(frame)).length;
  }

  /**
   * Builds ONE epoch-e2 frame of exactly `targetBytes` framed (UTF-8 JSON)
   * size: the repeat count of `filler` is solved from the empty frame's
   * actual JSON, so digit growth in seq/id is accounted for rather than
   * assumed away, and the ASCII remainder (0 to fillerBytes-1 chars) only
   * absorbs the sub-filler remainder. A multibyte filler ("€", 3 UTF-8
   * bytes per JS char) makes a budget counted in string length instead of
   * TextEncoder bytes fail. This is the ONLY sizing rule in this file.
   */
  function sizedItemsFrame({
    prevSeq,
    seq,
    id,
    targetBytes,
    filler = "€",
  }: {
    prevSeq: number;
    seq: number;
    id: string;
    targetBytes: number;
    filler?: string;
  }): SyncUpdatePayload<FakeDelta> {
    const fillerBytes = new TextEncoder().encode(filler).byteLength;
    const make = (repeatCount: number, asciiPad = 0): SyncUpdatePayload<FakeDelta> =>
      liveItemsFrame("e2", prevSeq, seq, {
        id,
        text: filler.repeat(repeatCount) + "x".repeat(asciiPad),
      });
    const remaining = targetBytes - framedBytes(make(0));
    expect(remaining).toBeGreaterThanOrEqual(0);
    const repeatCount = Math.floor(remaining / fillerBytes);
    const asciiPad = remaining - repeatCount * fillerBytes;
    const frame = make(repeatCount, asciiPad);
    // JSON.stringify does not escape the filler, so the solved size is exact.
    expect(framedBytes(frame)).toBe(targetBytes);
    return frame;
  }

  /**
   * Builds `count` frames whose framed sizes sum to exactly `totalBytes`:
   * the budget is split as an even share with the remainder on the last
   * frame, and each frame is built by {@link sizedItemsFrame} at index i
   * (prevSeq/seq/id derived from i).
   */
  function framesSummingToBytes(
    count: number,
    totalBytes: number,
    filler = "€",
  ): SyncUpdatePayload<FakeDelta>[] {
    const frames: SyncUpdatePayload<FakeDelta>[] = [];
    const share = Math.floor(totalBytes / count);
    for (let index = 0; index < count; index += 1) {
      const target = index === count - 1 ? totalBytes - share * (count - 1) : share;
      frames.push(
        sizedItemsFrame({
          prevSeq: index,
          seq: index + 1,
          id: String(index),
          targetBytes: target,
          filler,
        }),
      );
    }
    return frames;
  }

  function liveItemsFrame(
    epoch: string,
    prevSeq: number,
    seq: number,
    value: FakeItem,
  ): SyncUpdatePayload<FakeDelta> {
    return {
      subscriptionId: "sub-1",
      epoch,
      prevSeq,
      seq,
      event: { upserts: [{ seq, value }], removals: [], meta: null },
    };
  }

  async function startPendingStore() {
    const fake = createDeferredHost({ updateType: TestItems.updateType });
    const registry = new SyncedStoreRegistry({
      host: fake.host,
      backoff: { initialMs: 5, maxMs: 5 },
    });
    const store = registry.store(TestItems, {});
    const unsubscribe = store.subscribe(() => {});
    cleanups.push(unsubscribe, () => registry.clear());
    const ids = () => store.getSnapshot().data?.items.map((item) => item.id) ?? [];
    (await fake.request(1)).resolve(itemsSnapshotResponse("e1", 1, [{ id: "seed" }]));
    await expect.poll(ids).toEqual(["seed"]);
    /** Records every snapshot published from the call on, so a stale publish is seen even if a later recovery overwrites it. */
    const recordSnapshots = (): string[][] => {
      const observed: string[][] = [];
      const recorder = store.subscribe(() => {
        observed.push(ids());
      });
      cleanups.push(recorder);
      return observed;
    };
    return { fake, store, registry, ids, recordSnapshots };
  }

  type PendingStoreContext = Awaited<ReturnType<typeof startPendingStore>>;

  /**
   * Floods the hold with epoch-e2 frames 100.. until the (MAX_PENDING_FRAMES
   * + 1)-th held frame crosses the count budget, asserting the synchronous
   * error on the crossing frame. Returns the first frame's held catch-up
   * request (request 2), still unresolved.
   */
  async function floodToError(
    fake: PendingStoreContext["fake"],
    store: PendingStoreContext["store"],
  ): Promise<{ firstCatchUp: PendingRequest }> {
    fake.emitLive(liveItemsFrame("e2", 100, 101, { id: "flood-0" }));
    const firstCatchUp = await fake.request(2);
    for (let index = 1; index < MAX_PENDING_FRAMES; index += 1) {
      fake.emitLive(liveItemsFrame("e2", 100 + index, 101 + index, { id: `flood-${index}` }));
    }
    // Exactly MAX_PENDING_FRAMES frames held: still inside the budget.
    expect(store.getSnapshot().status).toBe("ready");

    // The (MAX_PENDING_FRAMES + 1)-th held frame exceeds the count budget: fail(), synchronously.
    fake.emitLive(
      liveItemsFrame("e2", 100 + MAX_PENDING_FRAMES, 101 + MAX_PENDING_FRAMES, {
        id: `flood-${MAX_PENDING_FRAMES}`,
      }),
    );
    expect(store.getSnapshot().status).toBe("retrying");
    expect(store.getSnapshot().error?.message).toContain("pending");
    return { firstCatchUp };
  }

  /**
   * The shared retry tail after a pending-hold failure: the backoff
   * resubscribes (subscribe count 2), the retry request (`requestNumber`:
   * 3, or 2 when no catch-up ever started) resolves with the base snapshot,
   * and the store is ready again holding only [base].
   */
  async function recoverFromFlood(
    fake: PendingStoreContext["fake"],
    store: PendingStoreContext["store"],
    ids: PendingStoreContext["ids"],
    requestNumber = 3,
  ): Promise<void> {
    // Constants across every caller: the backoff resubscribe is subscribe 2 and
    // the recovery snapshot is e2@100 holding only [base].
    await expect.poll(() => fake.subscribeCount).toBe(2);
    (await fake.request(requestNumber)).resolve(itemsSnapshotResponse("e2", 100, [{ id: "base" }]));
    await expect.poll(() => store.getSnapshot().status).toBe("ready");
    expect(ids()).toEqual(["base"]);
  }

  test("fails instead of holding live frames without bound while catch-up is in flight", async () => {
    const { fake, store, ids, recordSnapshots } = await startPendingStore();

    const { firstCatchUp } = await floodToError(fake, store);
    expect(ids()).toEqual(["seed"]);

    const observed = recordSnapshots();

    // Releasing the held request must not resurrect the flood (generation guard in catchUp):
    // its distinct [old-row] snapshot is dropped before it can ever publish.
    firstCatchUp.resolve(itemsSnapshotResponse("e2", 100, [{ id: "old-row" }]));
    await fake.flush();
    expect(observed.flat()).not.toContain("old-row");
    // The backoff retry resubscribes and re-syncs from the cursor snapshot, without flood ids.
    await recoverFromFlood(fake, store, ids);
    expect(observed.flat()).not.toContain("old-row");
  });

  test("fails instead of holding pending bytes without bound while catch-up is in flight", async () => {
    const { fake, store, ids } = await startPendingStore();

    // One frame larger than the whole byte budget: the seed is rejected
    // before retention and before any catch-up starts, so nothing accumulates.
    fake.emitLive(
      liveItemsFrame("e2", 100, 101, { id: "big-0", text: "x".repeat(MAX_PENDING_BYTES + 1) }),
    );

    expect(store.getSnapshot().status).toBe("retrying");
    expect(store.getSnapshot().error?.message).toContain("pending");
    expect(ids()).toEqual(["seed"]);
    expect(fake.requestCount).toBe(1);

    // No catch-up ever started, so the retry is request 2.
    await recoverFromFlood(fake, store, ids, 2);
  });

  test("pins the exact byte boundary: exactly-at-budget holds, any further frame fails", async () => {
    const { fake, store, ids } = await startPendingStore();

    // Frames whose serialized sizes sum to exactly MAX_PENDING_BYTES.
    const frames = framesSummingToBytes(16, MAX_PENDING_BYTES, "€");
    expect(frames.reduce((sum, frame) => sum + framedBytes(frame), 0)).toBe(MAX_PENDING_BYTES);
    for (const frame of frames) {
      fake.emitLive(frame);
    }
    // Total == budget exactly: held, no failure.
    expect(store.getSnapshot().status).toBe("ready");

    // Any further frame exceeds the budget by its whole JSON envelope, not by one
    // byte; the exact +1-byte case is covered by the following test.
    fake.emitLive(liveItemsFrame("e2", 16, 17, { id: "over", text: "x" }));
    expect(store.getSnapshot().status).toBe("retrying");
    expect(store.getSnapshot().error?.message).toContain("pending");
    expect(ids()).toEqual(["seed"]);

    await recoverFromFlood(fake, store, ids);
  });

  test("fails at the crossing frame when held bytes total one byte over budget", async () => {
    const { fake, store, ids } = await startPendingStore();

    // Frames whose serialized sizes sum to MAX_PENDING_BYTES + 1: the
    // overshoot is carried by the whole envelope of the crossing frame.
    const frames = framesSummingToBytes(16, MAX_PENDING_BYTES + 1, "€");
    expect(frames.reduce((sum, frame) => sum + framedBytes(frame), 0)).toBe(MAX_PENDING_BYTES + 1);
    for (const frame of frames.slice(0, -1)) {
      fake.emitLive(frame);
    }
    // Still under budget before the crossing frame.
    expect(store.getSnapshot().status).toBe("ready");

    fake.emitLive(frames.at(-1)!);
    expect(store.getSnapshot().status).toBe("retrying");
    expect(store.getSnapshot().error?.message).toContain("pending");
    expect(ids()).toEqual(["seed"]);

    await recoverFromFlood(fake, store, ids);
  });

  test("reuses byte capacity freed when replay consumes the head during catch-up", async () => {
    const { fake, store, ids } = await startPendingStore();

    // Exact byte accounting via sizedItemsFrame: head + tail held = 4,000,000
    // of the 4,194,304 budget, leaving 194,304 free. Consuming the head in
    // replay frees its 2,000,000 bytes, so a new frame of
    // 194,304 + 2,000,000 = 2,194,304 fits only after consumption.
    const headBytes = 2_000_000;
    const tailBytes = 2_000_000;
    const preConsumeFreeBytes = MAX_PENDING_BYTES - headBytes - tailBytes;
    const postConsumeFreeBytes = MAX_PENDING_BYTES - tailBytes;
    expect(postConsumeFreeBytes).toBe(preConsumeFreeBytes + headBytes);

    const head = sizedItemsFrame({
      prevSeq: 100,
      seq: 101,
      id: "held-0",
      targetBytes: headBytes,
    });
    const tail = sizedItemsFrame({
      prevSeq: 200,
      seq: 201,
      id: "held-1",
      targetBytes: tailBytes,
    });
    expect(framedBytes(head) + framedBytes(tail)).toBe(headBytes + tailBytes);

    // Both frames are held behind the e2 gap; the first starts the catch-up read.
    fake.emitLive(head);
    const gapRead = await fake.request(2);
    fake.emitLive(tail);
    expect(store.getSnapshot().status).toBe("ready");
    expect(ids()).toEqual(["seed"]);

    // The gap read aligns only the head: replay applies held-0 (100 -> 101) and
    // frees its bytes, then stops at held-1, whose prevSeq 200 is still a gap.
    // The catch-up flight issuing its next pass (request 3) proves replay ran.
    gapRead.resolve(itemsSnapshotResponse("e2", 100, [{ id: "base" }]));
    await fake.request(3);
    expect(ids()).toEqual(["base", "held-0"]);
    expect(store.getSnapshot().status).toBe("ready");

    // This frame fits only thanks to the head's freed bytes: it exceeds the
    // pre-consume free space but fills the post-consume budget exactly.
    const refill = sizedItemsFrame({
      prevSeq: 201,
      seq: 202,
      id: "held-2",
      targetBytes: postConsumeFreeBytes,
    });
    expect(framedBytes(refill)).toBeGreaterThan(preConsumeFreeBytes);
    expect(framedBytes(tail) + framedBytes(refill)).toBe(MAX_PENDING_BYTES);
    fake.emitLive(refill);
    expect(store.getSnapshot().status).toBe("ready");
    expect(ids()).toEqual(["base", "held-0"]);

    // The hold is now exactly full again, so any further frame breaches it.
    fake.emitLive(liveItemsFrame("e2", 202, 203, { id: "held-3", text: "x" }));
    expect(store.getSnapshot().status).toBe("retrying");
    expect(store.getSnapshot().error?.message).toContain("pending");
  });

  test("drops a stale late catch-up response after backoff resubscribes to a new snapshot", async () => {
    const { fake, store, ids, recordSnapshots } = await startPendingStore();
    const observed = recordSnapshots();

    // Flood the hold past the frame budget; the first frame's catch-up stays held.
    const { firstCatchUp: staleCatchUp } = await floodToError(fake, store);

    // Backoff resubscribes; the new snapshot lands and the store is ready again.
    await recoverFromFlood(fake, store, ids);

    // The OLD held catch-up now resolves with a distinct stale snapshot.
    // The generation guard must drop it: ids stay [base], status stays ready.
    // flush() drains the resolve's microtasks deterministically (see the host factory).
    staleCatchUp.resolve(itemsSnapshotResponse("e2", 999, [{ id: "stale-late" }]));
    await fake.flush();
    expect(ids()).toEqual(["base"]);
    expect(store.getSnapshot().status).toBe("ready");
    expect(observed.flat()).not.toContain("stale-late");
    expect(fake.requestCount).toBe(3);
  });

  test("keeps holding while a follow-up page is stale (hasNewer) instead of going live", async () => {
    const { fake, store, ids, recordSnapshots } = await startPendingStore();
    const observed = recordSnapshots();

    // Out-of-sync frame opens the hold; the catch-up request stays held.
    fake.emitLive(liveItemsFrame("e2", 100, 101, { id: "held-0" }));
    const firstPage = await fake.request(2);

    // First page answers stale (hasNewer): the committed view is now e2@100,
    // but the hold must stay open while the next page is read.
    firstPage.resolve(itemsSnapshotResponse("e2", 100, [{ id: "base" }], true));
    const followUp = await fake.request(3);

    // A frame arriving after the stale page committed must be HELD, not
    // applied live: live-applying here would replay held-0 out of order.
    fake.emitLive(liveItemsFrame("e2", 101, 102, { id: "held-1" }));

    // While the hold is open neither held frame is ever visible: every
    // observation so far is exactly the stale page's [base].
    expect(observed.length).toBeGreaterThan(0);
    for (const snapshot of observed) {
      expect(snapshot).toEqual(["base"]);
    }
    expect(ids()).toEqual(["base"]);

    // The follow-up page completes the catch-up; both frames replay in order.
    followUp.resolve(itemsSnapshotResponse("e2", 100, [{ id: "base" }]));
    await expect.poll(ids).toEqual(["base", "held-0", "held-1"]);
    expect(store.getSnapshot().status).toBe("ready");
    expect(fake.subscribeCount).toBe(1);

    // held-0 appears before held-1, and no observation ever showed held-1
    // without held-0 already present.
    const held0Index = observed.findIndex((snapshot) => snapshot.includes("held-0"));
    const held1Index = observed.findIndex((snapshot) => snapshot.includes("held-1"));
    expect(held0Index).toBeGreaterThanOrEqual(0);
    expect(held1Index).toBeGreaterThan(held0Index);
    for (const snapshot of observed) {
      if (snapshot.includes("held-1")) {
        expect(snapshot).toContain("held-0");
      }
    }
  });
});

describe("catch-up races against a deferred host", () => {
  /** A store showing a saved view that takes no more rows, as another version may have left. */
  async function startFromStaleSave(first: SyncResponse, options: { failDelete?: boolean } = {}) {
    const deleted: string[] = [];
    const fake = createDeferredHost({ updateType: TestTimeline.updateType });
    const registry = new SyncedStoreRegistry({
      host: fake.host,
      persistence: {
        load: () => ({
          cursor: { epoch: "e1", afterSeq: 1 },
          state: { rows: null },
          hasOlder: false,
        }),
        save: () => {},
        delete: (key) => {
          deleted.push(key);
          if (options.failDelete) throw new Error("disk full");
        },
      },
      // Longer than the test: only an immediate rebuild can send a request.
      backoff: { initialMs: 60_000, maxMs: 60_000 },
    });
    const store = registry.store(
      TestTimeline,
      { agentId: "agent-1" },
      { reducer: timelineReducer },
    );
    cleanups.push(store.subscribe(() => {}));
    cleanups.push(() => registry.clear());
    (await fake.request(1)).resolve(first);
    await expect.poll(() => store.getSnapshot().status).toBe("ready");
    return { deleted, fake, store };
  }

  const brokenFrame = (epoch: string, prevSeq: number) => ({
    ...liveFrame(epoch, prevSeq, row(prevSeq + 1)),
    event: null,
  });

  test("rebuilds at once when a live frame cannot fold onto the saved view, then backs off", async () => {
    const { deleted, fake, store } = await startFromStaleSave(changesResponse("e1", 1, []));

    fake.emitLive(liveFrame("e1", 1, row(2)));

    const rebuild = await fake.request(2);
    expect(rebuild.message.sync).toBeUndefined();
    expect(deleted).toHaveLength(1);
    rebuild.resolve(snapshotResponse("e1", 2, [row(1), row(2)]));
    await expect.poll(() => store.getSnapshot().status).toBe("ready");
    expect(store.getSnapshot().data?.rows.map((entry) => entry.id)).toEqual(["r1", "r2"]);

    fake.emitLive(brokenFrame("e1", 2));
    await fake.flush();
    expect(store.getSnapshot().status).toBe("retrying");
    expect(fake.requestCount).toBe(2);
  });

  test("rebuilds even when the saved view cannot be deleted", async () => {
    const { fake, store } = await startFromStaleSave(changesResponse("e1", 1, []), {
      failDelete: true,
    });

    fake.emitLive(liveFrame("e1", 1, row(2)));

    const rebuild = await fake.request(2);
    expect(rebuild.message.sync).toBeUndefined();
    rebuild.resolve(snapshotResponse("e1", 2, [row(1), row(2)]));
    await expect.poll(() => store.getSnapshot().status).toBe("ready");
  });

  test("backs off when a frame cannot fold onto a snapshot that replaced the saved view", async () => {
    const { fake, store } = await startFromStaleSave(snapshotResponse("e2", 1, [row(1)]));

    fake.emitLive(brokenFrame("e2", 1));
    await fake.flush();
    expect(store.getSnapshot().status).toBe("retrying");
    expect(fake.requestCount).toBe(1);
  });

  test("keeps its rows and retries on an error code it does not know", async () => {
    const { fake, store, ids, registry } = await startStore();
    fake.reconnect(registry);
    (await fake.request(2)).resolve({
      requestId: "req",
      error: "Try later",
      errorCode: "added_later",
    });

    await expect.poll(() => store.getSnapshot().status).toBe("retrying");
    expect(store.getSnapshot().error?.message).toBe("Try later");
    expect(ids()).toEqual(["r1"]);
  });

  test("replays a held frame from the new epoch after a second catch-up realigns the cursor", async () => {
    const { fake, store, ids } = await startStore();
    expect(ids()).toEqual(["r1"]);

    // A gap starts catch-up #1; an epoch flip happens while it is in flight, and a live
    // frame in the new epoch arrives behind it.
    fake.emitLive(liveFrame("e1", 2, row(3, "r3")));
    const gap = await fake.request(2);
    fake.emitLive(liveFrame("e2", 1, row(2, "n2")));

    // Catch-up #1 was read before the flip and still answers in the old epoch.
    gap.resolve(changesResponse("e1", 2, [row(2, "r2")]));
    const retry = await fake.request(3);
    expect(retry.message.sync).toEqual({
      epoch: "e1",
      afterSeq: 3,
    });

    // The second catch-up realigns to the new epoch; the held frame then applies.
    retry.resolve(snapshotResponse("e2", 1, [row(1, "n1")]));
    await expect.poll(ids).toEqual(["n1", "n2"]);
    expect(store.getSnapshot().status).toBe("ready");
    expect(fake.requestCount).toBe(3);
  });

  test("drops a held frame whose epoch the host never adopts instead of re-asking forever", async () => {
    const { fake, store, ids } = await startStore();

    fake.emitLive(liveFrame("e-future", 1, row(2, "x2")));
    const gap = await fake.request(2);
    gap.resolve(changesResponse("e1", 1, []));
    const retry = await fake.request(3);
    retry.resolve(changesResponse("e1", 1, []));
    fake.emitLive(liveFrame("e1", 1, row(2)));
    (await fake.request(4)).resolve(changesResponse("e1", 1, []));
    await expect.poll(ids).toEqual(["r1", "r2"]);
    expect(fake.requestCount).toBe(4);
    expect(store.getSnapshot().status).toBe("ready");
  });

  /**
   * Shared setup for the two race tests below: an overlay committed while the gap
   * read (request 2) is in flight, staying pending until that read returns r5.
   */
  async function setupOverlayGap(
    store: Awaited<ReturnType<typeof startStore>>["store"],
    fake: Awaited<ReturnType<typeof startStore>>["fake"],
  ) {
    const localRow = row(900, "local");
    const handle = store.optimistic({
      key: "local",
      apply: (state) =>
        !state || state.rows.some((entry) => entry.id === "local")
          ? state
          : { rows: [...state.rows, localRow] },
      settled: (state) => state.rows.some((entry) => entry.id === "r5"),
    });
    expect(store.getSnapshot().pending).toEqual(new Set(["local"]));

    fake.emitLive(liveFrame("e1", 3, row(5)));
    const gap = await fake.request(2);
    handle.commit();
    expect(store.getSnapshot().pending).toEqual(new Set(["local"]));
    return { gap };
  }

  test("a second catch-up trigger joins the flight instead of committing an older cursor over a newer one", async () => {
    const { fake, store, ids } = await startStore();
    expect(ids()).toEqual(["r1"]);

    const { gap } = await setupOverlayGap(store, fake);

    // Overlay-only scenario: no loadOlder epoch evidence, so no epoch recheck is
    // pending. The commit trigger joined the running flight (request 2) instead of
    // issuing a competing read.
    expect(fake.requestCount).toBe(2);

    // The single flight answers with the newest head and settles the overlay against it.
    // That read already confirmed the commit and the replay drained the held r5, so the
    // overlay refresh joined during the read costs no extra RPC: the flight ends at
    // request 2.
    gap.resolve(changesResponse("e1", 5, [row(2), row(3), row(4), row(5)]));
    await expect.poll(ids).toEqual(["r1", "r2", "r3", "r4", "r5"]);
    await fake.flush();

    expect(store.getSnapshot().pending).toEqual(new Set());
    expect(store.getSnapshot().status).toBe("ready");
    expect(fake.requestCount).toBe(2);
  });

  test("rechecks the epoch after a gap read even when the overlay settles during it", async () => {
    const { fake, store, ids } = await startStore();
    expect(ids()).toEqual(["r1"]);

    // Same shape as the overlay-only test above, plus the epoch evidence: loadOlder
    // observes a replaced epoch (e-other) while its page is in flight, during the
    // same gap read the overlay commit joins.
    const { gap } = await setupOverlayGap(store, fake);

    const older = store.loadOlder();
    const page = await fake.request(3);
    expect(page.message.page?.direction).toBe("before");
    page.resolve(snapshotResponse("e-other", 99, []));
    await older;
    expect(fake.requestCount).toBe(3);

    // The gap read answers in e1 and settles the overlay; the replay drains the held
    // r5. The epoch recheck is independent of that settlement, so the flight still
    // spends exactly one more read from the current cursor and adopts e-other.
    gap.resolve(changesResponse("e1", 5, [row(2), row(3), row(4), row(5)]));
    const recheck = await fake.request(4);
    expect(recheck.message.sync).toEqual({ epoch: "e1", afterSeq: 5 });
    recheck.resolve(snapshotResponse("e-other", 1, [row(1, "n1")]));
    await expect.poll(ids).toEqual(["n1"]);
    await fake.flush();

    expect(store.getSnapshot().pending).toEqual(new Set());
    expect(store.getSnapshot().status).toBe("ready");
    expect(fake.requestCount).toBe(4);
  });

  test("drops only the stuck head frame when the producer keeps advancing, keeping valid frames behind it", async () => {
    const { fake, store, ids } = await startStore();

    // Head frame belongs to an epoch this host never adopts; a valid frame queues behind it.
    fake.emitLive(liveFrame("e-future", 1, row(2, "x2")));
    const gap = await fake.request(2);
    fake.emitLive(liveFrame("e1", 3, row(4)));

    // The producer advances on every pass, so cursor movement alone must not reset the guard.
    gap.resolve(changesResponse("e1", 2, [row(2)]));
    const retry = await fake.request(3);
    retry.resolve(changesResponse("e1", 3, [row(3)]));
    const refresh = await fake.request(4);
    refresh.resolve(changesResponse("e1", 3, []));
    await expect.poll(ids).toEqual(["r1", "r2", "r3", "r4"]);
    expect(store.getSnapshot().status).toBe("ready");
  });

  test("keeps a concurrent older page when the outstanding gap read returns", async () => {
    const { fake, store, ids } = await startStore({ first: 2 });
    fake.emitLive(liveFrame("e1", 3, row(4)));
    const gap = await fake.request(2);
    const older = store.loadOlder();
    (await fake.request(3)).resolve(snapshotResponse("e1", 2, [row(1)]));
    await older;
    expect(ids()).toEqual(["r1", "r2"]);
    gap.resolve(snapshotResponse("e1", 2, [row(2, "stale")]));
    const retry = await fake.request(4);
    expect(retry.message.sync).toEqual({ epoch: "e1", afterSeq: 2 });
    retry.resolve(changesResponse("e1", 3, [row(3)]));
    await expect.poll(ids).toEqual(["r1", "r2", "r3", "r4"]);
  });

  test("cancels the old gap read and held frames on reconnect", async () => {
    const { fake, store, ids, registry } = await startStore();
    fake.emitLive(liveFrame("e1", 2, row(3)));
    const gap = await fake.request(2);
    fake.reconnect(registry);

    expect(store.getSnapshot().status).toBe("stale");
    const restored = await fake.request(3);
    gap.resolve(changesResponse("e1", 2, [row(2)]));
    restored.resolve(snapshotResponse("e2", 1, [row(1, "new")]));
    await expect.poll(ids).toEqual(["new"]);
    fake.emitLive(liveFrame("e2", 1, row(2, "next")));
    expect(ids()).toEqual(["new", "next"]);
    expect(fake.requestCount).toBe(3);
  });

  test("produces no further requests after the registry is cleared mid-flight", async () => {
    const { fake, store, ids, registry } = await startStore();

    fake.emitLive(liveFrame("e1", 2, row(3)));
    const gap = await fake.request(2);

    registry.clear();
    gap.resolve(changesResponse("e1", 3, [row(2), row(3)]));
    const unsubscribe = store.subscribe(() => {});
    cleanups.push(unsubscribe);
    (await fake.request(3)).resolve(snapshotResponse("e2", 1, [row(1, "fresh")]));
    await expect.poll(ids).toEqual(["fresh"]);
    expect(fake.requestCount).toBe(3);
  });

  test("stops replaying held frames when a listener clears the registry during replay", async () => {
    const persistence = createMemorySyncPersistence<unknown>(8);
    const { fake, store, registry } = await startStore({ persistence });

    fake.emitLive(liveFrame("e1", 2, row(3)));
    const gap = await fake.request(2);
    fake.emitLive(liveFrame("e1", 3, row(4)));

    let armed = true;
    const unsubscribe = store.subscribe(() => {
      if (!armed) return;
      let sawR3 = false;
      for (const entry of store.getSnapshot().data?.rows ?? []) {
        if (entry.id === "r3") sawR3 = true;
      }
      if (!sawR3) return;
      armed = false;
      registry.clear();
    });
    cleanups.push(unsubscribe);

    gap.resolve(changesResponse("e1", 2, [row(2)]));
    await expect.poll(() => armed).toBe(false);
    const restored = new SyncedStoreRegistry({ host: fake.host, persistence });
    const cached = restored.store(
      TestTimeline,
      { agentId: "agent-1" },
      { reducer: timelineReducer },
    );
    cleanups.push(
      cached.subscribe(() => {}),
      () => restored.clear(),
    );
    await fake.request(3);
    expect(cached.getSnapshot().data?.rows.map((entry) => entry.id)).toEqual(["r1", "r2", "r3"]);
  });
});
