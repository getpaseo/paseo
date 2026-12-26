import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineSyncCollection,
  defineSyncStream,
  type SyncCollectionDelta,
  type SyncCollectionSnapshot,
  type SyncResponsePayload,
  type SyncUpdatePayload,
} from "@getpaseo/protocol/sync/descriptor";
import { afterEach, describe, expect, test } from "vitest";
import { type SyncBackend, type SyncLiveFrame, SyncRefusedError } from "./handler.js";
import { createMemoryCollectionBackend } from "./memory-collection.js";
import {
  createDirectoryBackend,
  createDirectorySource,
  type DirectoryAgent,
  directoryProjection,
  TestDirectory,
} from "./test-utils/directory.js";
import { createSyncTestHost, type InMemoryTransport, syncRoute } from "./test-utils/host.js";
import {
  createMemoryTimelineStore,
  createTimelineBackend,
  TestTimeline,
  type TimelineDelta,
  type TimelineEvent,
  type TimelineSnapshot,
  type TimelineState,
  type TimelineStore,
  timelineReducer,
} from "./test-utils/timeline.js";
import { openSqliteTimelineStore } from "./test-utils/sqlite-timeline.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface WireMessage {
  type: string;
  payload: Record<string, unknown>;
}

/** Speaks the wire protocol to the test host, without any client-side sync logic. */
function connectWire(transport: InMemoryTransport) {
  const messages: WireMessage[] = [];
  transport.onMessage((data) => {
    const frame = JSON.parse(String(data)) as { type: string; message?: WireMessage };
    if (frame.type === "session" && frame.message) messages.push(frame.message);
  });
  let nextId = 0;
  const send = (message: Record<string, unknown>) =>
    transport.send(JSON.stringify({ type: "session", message }));
  return {
    messages,
    async request<TSnapshot, TDelta>(
      type: string,
      body: Record<string, unknown>,
    ): Promise<SyncResponsePayload<TSnapshot, TDelta>> {
      const requestId = `req-${++nextId}`;
      send({ type, requestId, ...body });
      await expect.poll(() => messages.some((m) => m.payload.requestId === requestId)).toBe(true);
      return messages.find((m) => m.payload.requestId === requestId)!
        .payload as unknown as SyncResponsePayload<TSnapshot, TDelta>;
    },
    async release(subscriptionId: string): Promise<void> {
      const requestId = `req-${++nextId}`;
      send({ type: "subscription.release.request", requestId, subscriptionId });
      await expect.poll(() => messages.some((m) => m.payload.requestId === requestId)).toBe(true);
    },
    updates<TLive>(type: string, subscriptionId?: string): SyncUpdatePayload<TLive>[] {
      return messages
        .filter((m) => m.type === type)
        .map((m) => m.payload as unknown as SyncUpdatePayload<TLive>)
        .filter((payload) => !subscriptionId || payload.subscriptionId === subscriptionId);
    },
  };
}

function hostWith<TSession>(routes: Parameters<typeof createSyncTestHost<TSession>>[0]["routes"]) {
  const host = createSyncTestHost<TSession>({ routes });
  cleanups.push(() => host.close());
  return {
    host,
    connect: async (session: TSession) => {
      const transport = host.transportFactory(session)();
      const wire = connectWire(transport);
      transport.send(JSON.stringify({ type: "hello" }));
      await expect.poll(() => wire.messages.length).toBeGreaterThan(0);
      return wire;
    },
  };
}

const agent = (id: string, provider = "claude", extra: Partial<DirectoryAgent> = {}) => ({
  id,
  title: id.toUpperCase(),
  provider,
  ...extra,
});

describe("memory collection backend", () => {
  type Frame = SyncLiveFrame<SyncCollectionDelta<DirectoryAgent, null>>;

  test("a subscribed partition re-reads once per change and publishes only what changed", async () => {
    const source = createDirectorySource([agent("a"), agent("b")]);
    const backend = createDirectoryBackend(source);
    cleanups.push(() => backend.close());
    const frames: Frame[] = [];
    backend.subscribe({}, (frame) => frames.push(frame));
    const initial = await backend.read({});
    expect(initial).toMatchObject({ mode: "snapshot", reason: "no_cursor", headSeq: 3 });
    const readsBefore = source.reads;

    source.set(agent("b", "claude", { title: "Bee" }));
    await expect.poll(() => frames.length).toBe(1);

    expect(source.reads).toBe(readsBefore + 1);
    expect(frames[0]).toEqual({
      epoch: initial.epoch,
      seq: 4,
      event: { upserts: [{ seq: 4, value: agent("b", "claude", { title: "Bee" }) }], removals: [] },
    });
  });

  test("an idle partition is marked dirty without I/O and reads the source once when asked", async () => {
    const source = createDirectorySource([agent("a")]);
    const backend = createDirectoryBackend(source);
    cleanups.push(() => backend.close());
    const detach = backend.subscribe({}, () => {});
    const initial = await backend.read({});
    detach();
    const readsWhenIdle = source.reads;

    source.set(agent("b"));
    source.delete("a");
    await Promise.resolve();
    expect(source.reads).toBe(readsWhenIdle);

    const caughtUp = await backend.read({}, { epoch: initial.epoch, afterSeq: initial.headSeq });
    expect(source.reads).toBe(readsWhenIdle + 1);
    expect(caughtUp).toEqual({
      mode: "changes",
      epoch: initial.epoch,
      headSeq: 4,
      delta: { upserts: [{ seq: 3, value: agent("b") }], removals: [{ id: "a", seq: 4 }] },
    });
  });

  test("a change during an unsubscribed read leaves the partition dirty so the latest state is read", async () => {
    let items = [agent("a")];
    let releaseRead: (() => void) | null = null;
    let blockNextRead = false;
    const backend = createMemoryCollectionBackend({
      resource: TestDirectory,
      read: async () => {
        const snapshot = [...items];
        if (blockNextRead) {
          blockNextRead = false;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return { items: snapshot, meta: null };
      },
    });
    cleanups.push(() => backend.close());

    const initial = await backend.read({});
    expect(initial.mode).toBe("snapshot");

    // Change while idle, start a read that captures [a, b] and pauses, then mutate to [a, b, c].
    items = [agent("a"), agent("b")];
    await backend.notifyChanged({});
    blockNextRead = true;
    const inFlightRead = backend.read({}, { epoch: initial.epoch, afterSeq: initial.headSeq });
    await expect.poll(() => releaseRead !== null).toBe(true);

    items = [agent("a"), agent("b"), agent("c")];
    await backend.notifyChanged({});
    releaseRead!();

    const first = await inFlightRead;
    const next = await backend.read({}, { epoch: first.epoch, afterSeq: first.headSeq });
    const idsFrom = (result: typeof first) =>
      result.mode === "changes"
        ? result.delta.upserts.map((entry) => entry.value.id)
        : result.snapshot.items.map((entry) => entry.value.id);
    // Whether returned on the first read or caught up on the next, "c" must not be lost.
    expect([...idsFrom(first), ...idsFrom(next)]).toContain("c");
  });

  test("a partition nobody asked for ignores changes", async () => {
    const source = createDirectorySource([agent("a")]);
    const backend = createDirectoryBackend(source);
    cleanups.push(() => backend.close());
    source.set(agent("b"));
    await backend.notifyChanged({ includeBackground: true });
    expect(source.reads).toBe(0);
  });

  test("direct mutations publish without reading the source", async () => {
    const backend = createMemoryCollectionBackend({
      resource: TestDirectory,
      read: async () => ({ items: [agent("a")], meta: null }),
    });
    cleanups.push(() => backend.close());
    const frames: Frame[] = [];
    backend.subscribe({}, (frame) => frames.push(frame));
    await backend.read({});

    await backend.upsert({}, agent("b"));
    await backend.upsert({}, agent("b"));
    await backend.remove({}, "a");
    await backend.replaceAll({}, { items: [agent("c")], meta: null });

    expect(frames.map((frame) => [frame.seq, frame.event])).toEqual([
      [3, { upserts: [{ seq: 3, value: agent("b") }], removals: [] }],
      [4, { upserts: [], removals: [{ id: "a", seq: 4 }] }],
      [6, { upserts: [{ seq: 5, value: agent("c") }], removals: [{ id: "b", seq: 6 }] }],
    ]);
  });

  test("metadata shares the item sequence and travels only when it changes", async () => {
    const Flags = defineSyncCollection<
      "test.flags",
      Record<string, never>,
      DirectoryAgent,
      { held: boolean }
    >({ prefix: "test.flags", key: () => "all", itemId: (item) => item.id });
    const backend = createMemoryCollectionBackend({
      resource: Flags,
      read: async () => ({ items: [], meta: { held: false } }),
    });
    cleanups.push(() => backend.close());
    const frames: SyncLiveFrame<SyncCollectionDelta<DirectoryAgent, { held: boolean }>>[] = [];
    backend.subscribe({}, (frame) => frames.push(frame));
    const initial = await backend.read({});
    expect(initial).toMatchObject({ headSeq: 1, snapshot: { items: [], meta: { held: false } } });

    await backend.setMeta({}, { held: false });
    await backend.setMeta({}, { held: true });
    expect(frames).toEqual([
      { epoch: initial.epoch, seq: 2, event: { upserts: [], removals: [], meta: { held: true } } },
    ]);
  });

  test("keeps a bounded number of idle partitions; an evicted one returns with a new epoch", async () => {
    const source = createDirectorySource([agent("a"), agent("bg", "claude", { background: true })]);
    const backend = createDirectoryBackend(source, { maxRetainedPartitions: 1 });
    cleanups.push(() => backend.close());
    const foreground = await backend.read({});
    await backend.read({ includeBackground: true });

    const back = await backend.read({}, { epoch: foreground.epoch, afterSeq: foreground.headSeq });
    expect(back).toMatchObject({ mode: "snapshot", reason: "epoch_changed" });
    expect(back.epoch).not.toBe(foreground.epoch);
  });

  test("evict waits for the last subscriber, then the partition starts a new epoch", async () => {
    const source = createDirectorySource([agent("a")]);
    const backend = createDirectoryBackend(source);
    cleanups.push(() => backend.close());
    const detach = backend.subscribe({}, () => {});
    const before = await backend.read({});
    backend.evict({});
    expect((await backend.read({})).epoch).toBe(before.epoch);

    detach();
    const after = await backend.read({}, { epoch: before.epoch, afterSeq: before.headSeq });
    expect(after).toMatchObject({ mode: "snapshot", reason: "epoch_changed" });
    expect(after.epoch).not.toBe(before.epoch);
  });

  test("onActiveChange reports the first subscriber and the last one leaving", () => {
    const transitions: Array<[string, boolean]> = [];
    const backend = createDirectoryBackend(createDirectorySource(), {
      onActiveChange: (args, active) => transitions.push([TestDirectory.key(args), active]),
    });
    cleanups.push(() => backend.close());
    const first = backend.subscribe({}, () => {});
    const second = backend.subscribe({ includeBackground: false }, () => {});
    first();
    expect(transitions).toEqual([["foreground", true]]);
    second();
    expect(transitions).toEqual([
      ["foreground", true],
      ["foreground", false],
    ]);
  });

  test("a cursor older than the remembered removals gets a snapshot", async () => {
    const source = createDirectorySource([agent("a"), agent("b"), agent("c")]);
    const backend = createDirectoryBackend(source, { maxTombstones: 1 });
    cleanups.push(() => backend.close());
    backend.subscribe({}, () => {});
    const initial = await backend.read({});
    source.delete("a");
    source.delete("b");
    await expect
      .poll(async () => (await backend.read({}, { epoch: initial.epoch, afterSeq: 0 })).headSeq)
      .toBe(6);

    const stale = await backend.read({}, { epoch: initial.epoch, afterSeq: initial.headSeq });
    expect(stale).toMatchObject({ mode: "snapshot", reason: "cursor_expired" });
  });

  test("close stops listening to the source", async () => {
    const source = createDirectorySource([agent("a")]);
    const backend = createDirectoryBackend(source);
    const frames: Frame[] = [];
    backend.subscribe({}, (frame) => frames.push(frame));
    await backend.read({});
    backend.close();
    source.set(agent("b"));
    await Promise.resolve();
    expect(frames).toEqual([]);
    await expect(backend.read({})).rejects.toThrow("closed");
  });
});

describe("handleSyncRequest", () => {
  const Counter = defineSyncStream<"test.counter", { id: string }, number, number, number>({
    prefix: "test.counter",
    key: ({ id }) => id,
  });

  function createGatedCounter() {
    const subscribers = new Set<(frame: SyncLiveFrame<number>) => void>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    let detached = 0;
    const backend: SyncBackend<{ id: string }, number, number, number> = {
      async read() {
        reads += 1;
        await gate;
        return { mode: "snapshot", epoch: "e1", headSeq: 2, snapshot: 2 };
      },
      subscribe(_args, emit) {
        subscribers.add(emit);
        return () => {
          detached += 1;
          subscribers.delete(emit);
        };
      },
    };
    return {
      backend,
      release: () => release(),
      emit: (seq: number, epoch = "e1") => {
        for (const emit of subscribers) emit({ epoch, seq, event: seq });
      },
      get reads() {
        return reads;
      },
      get detached() {
        return detached;
      },
      get subscribers() {
        return subscribers.size;
      },
    };
  }

  test("authorizes before it reads or subscribes", async () => {
    const counter = createGatedCounter();
    const { connect } = hostWith<undefined>([
      syncRoute({
        resource: Counter,
        backend: counter.backend,
        authorize: () => {
          throw new Error("Unknown counter 'x'");
        },
      }),
    ]);
    const wire = await connect(undefined);
    const response = await wire.request("test.counter.sync.request", {
      args: { id: "x" },
      subscribe: {},
    });
    expect(response).toEqual({ requestId: expect.any(String), error: "Unknown counter 'x'" });
    expect(counter.reads).toBe(0);
    expect(counter.subscribers).toBe(0);
  });

  test("names a refusal in the response and leaves any other failure unnamed", async () => {
    const counter = createGatedCounter();
    let failure: Error = new SyncRefusedError("not_found", "Unknown counter 'x'");
    const { connect } = hostWith<undefined>([
      syncRoute({
        resource: Counter,
        backend: counter.backend,
        authorize: () => {
          throw failure;
        },
      }),
    ]);
    const wire = await connect(undefined);
    const ask = () => wire.request("test.counter.sync.request", { args: { id: "x" } });

    await expect(ask()).resolves.toEqual({
      requestId: expect.any(String),
      error: "Unknown counter 'x'",
      errorCode: "not_found",
    });

    failure = new Error("SQLITE_BUSY: database is locked");
    await expect(ask()).resolves.toEqual({
      requestId: expect.any(String),
      error: "SQLITE_BUSY: database is locked",
    });
  });

  test("tells a subscriber it lost access when the subscription is revoked", async () => {
    const counter = createGatedCounter();
    counter.release();
    let allowed = true;
    const { host, connect } = hostWith<undefined>([
      syncRoute({ resource: Counter, backend: counter.backend, allow: () => allowed }),
    ]);
    const wire = await connect(undefined);
    const { subscriptionId } = await wire.request("test.counter.sync.request", {
      args: { id: "x" },
      subscribe: {},
    });

    allowed = false;
    await host.connections[0]!.revalidate();

    await expect
      .poll(() => wire.messages.at(-1)?.payload)
      .toEqual({
        requestId: "req-1",
        subscriptionId,
        error: expect.any(String),
        errorCode: "forbidden",
      });
    expect(counter.subscribers).toBe(0);
  });

  test("answers a request whose subscription is revoked during the read as forbidden", async () => {
    const counter = createGatedCounter();
    let allowed = true;
    const { host, connect } = hostWith<undefined>([
      syncRoute({ resource: Counter, backend: counter.backend, allow: () => allowed }),
    ]);
    const wire = await connect(undefined);
    const pending = wire.request("test.counter.sync.request", {
      args: { id: "x" },
      subscribe: {},
    });
    await expect.poll(() => counter.reads).toBe(1);

    allowed = false;
    await host.connections[0]!.revalidate();
    counter.release();

    await expect(pending).resolves.toMatchObject({ errorCode: "forbidden" });
    const connection = host.connections[0]!;
    await connection.handled();
    expect(
      connection.sent.filter((m) => String(m.type) === "test.counter.sync.response"),
    ).toHaveLength(1);
  });

  test("holds live frames during the read and relays only those after the response", async () => {
    const counter = createGatedCounter();
    const { connect } = hostWith<undefined>([
      syncRoute({ resource: Counter, backend: counter.backend }),
    ]);
    const wire = await connect(undefined);
    const pending = wire.request<number, number>("test.counter.sync.request", {
      args: { id: "x" },
      subscribe: {},
    });
    await expect.poll(() => counter.subscribers).toBe(1);
    counter.emit(1);
    counter.emit(2);
    counter.emit(3);
    counter.release();
    const response = await pending;
    expect(response).toMatchObject({ sync: { epoch: "e1", headSeq: 2 }, snapshot: 2 });

    counter.emit(3);
    counter.emit(4);
    await expect.poll(() => wire.updates("test.counter.update").length).toBe(2);
    expect(wire.updates("test.counter.update")).toEqual([
      { subscriptionId: response.subscriptionId, epoch: "e1", prevSeq: 2, seq: 3, event: 3 },
      { subscriptionId: response.subscriptionId, epoch: "e1", prevSeq: 3, seq: 4, event: 4 },
    ]);
  });

  test("a hidden live event is dropped without moving prevSeq", async () => {
    const counter = createGatedCounter();
    counter.release();
    const { connect } = hostWith<undefined>([
      syncRoute({
        resource: Counter,
        backend: counter.backend,
        project: () => ({ projectLive: (event) => (event % 2 === 0 ? event : null) }),
      }),
    ]);
    const wire = await connect(undefined);
    await wire.request("test.counter.sync.request", { args: { id: "x" }, subscribe: {} });
    counter.emit(3);
    counter.emit(4);
    await expect.poll(() => wire.updates("test.counter.update").length).toBe(1);
    expect(wire.updates<number>("test.counter.update")[0]).toMatchObject({ prevSeq: 2, seq: 4 });
  });

  test("a new epoch is relayed even when its sequence is lower", async () => {
    const counter = createGatedCounter();
    counter.release();
    const { connect } = hostWith<undefined>([
      syncRoute({ resource: Counter, backend: counter.backend }),
    ]);
    const wire = await connect(undefined);
    await wire.request("test.counter.sync.request", { args: { id: "x" }, subscribe: {} });
    counter.emit(1, "e2");
    await expect.poll(() => wire.updates("test.counter.update").length).toBe(1);
    expect(wire.updates<number>("test.counter.update")[0]).toMatchObject({
      epoch: "e2",
      prevSeq: 2,
      seq: 1,
    });
  });

  test("releasing the subscription detaches from the backend", async () => {
    const counter = createGatedCounter();
    counter.release();
    const { connect } = hostWith<undefined>([
      syncRoute({ resource: Counter, backend: counter.backend }),
    ]);
    const wire = await connect(undefined);
    const response = await wire.request("test.counter.sync.request", {
      args: { id: "x" },
      subscribe: {},
    });
    await wire.release(response.subscriptionId!);
    expect(counter.detached).toBe(1);
    counter.emit(5);
    await Promise.resolve();
    expect(wire.updates("test.counter.update")).toEqual([]);
  });
});

/** Applies responses and updates like a client would, and fails on any gap in the update chain. */
function createTimelineReplica() {
  let state: TimelineState = { rows: [] };
  let cursor: { epoch: string; afterSeq: number } | null = null;
  let startSeq: number | undefined;
  return {
    get state() {
      return state;
    },
    get cursor() {
      return cursor;
    },
    get startSeq() {
      return startSeq;
    },
    applyResponse(payload: SyncResponsePayload<TimelineSnapshot, TimelineDelta>) {
      const meta = payload.sync!;
      state =
        meta.mode === "snapshot"
          ? timelineReducer.applySnapshot(payload.snapshot!)
          : timelineReducer.applyDelta(state, payload.delta!);
      if (meta.mode === "snapshot") startSeq = meta.startSeq;
      cursor = { epoch: meta.epoch, afterSeq: meta.headSeq };
    },
    applyOlder(payload: SyncResponsePayload<TimelineSnapshot, TimelineDelta>) {
      state = timelineReducer.applyOlderPage(state, payload.snapshot!);
      startSeq = payload.sync!.startSeq;
      return payload.sync!.hasOlder === true;
    },
    applyUpdate(update: SyncUpdatePayload<TimelineEvent>) {
      expect(update.epoch).toBe(cursor!.epoch);
      expect(update.prevSeq).toBe(cursor!.afterSeq);
      state = timelineReducer.applyLive(state, update.event, update);
      cursor = { epoch: update.epoch, afterSeq: update.seq };
    },
  };
}

const timelineStores: Array<[string, () => TimelineStore]> = [
  ["memory", () => createMemoryTimelineStore()],
  [
    "sqlite",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "paseo-sync-timeline-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      return openSqliteTimelineStore(join(dir, "timeline.sqlite"));
    },
  ],
];

describe.each(timelineStores)("proof: chat timeline over %s storage", (_name, openStore) => {
  function setup() {
    const store = openStore();
    cleanups.push(() => store.close());
    const backend = createTimelineBackend(store);
    const { connect } = hostWith<undefined>([syncRoute({ resource: TestTimeline, backend })]);
    return { store, backend, connect };
  }

  test("pages the tail, loads older pages, streams chunks and tool updates, and retires rewinds", async () => {
    const { backend, store, connect } = setup();
    for (let index = 1; index <= 5; index += 1) backend.append(`m${index}`, `message ${index}`);

    const wire = await connect(undefined);
    const replica = createTimelineReplica();
    const tail = await wire.request<TimelineSnapshot, TimelineDelta>("test.timeline.sync.request", {
      args: { agentId: "a" },
      subscribe: {},
      page: { direction: "tail", limit: 2 },
    });
    replica.applyResponse(tail);
    expect(tail.sync).toMatchObject({ mode: "snapshot", headSeq: 5, startSeq: 4, hasOlder: true });
    expect(replica.state.rows.map((row) => row.id)).toEqual(["m4", "m5"]);

    let hasOlder = true;
    while (hasOlder) {
      hasOlder = replica.applyOlder(
        await wire.request("test.timeline.sync.request", {
          args: { agentId: "a" },
          page: { direction: "before", cursor: replica.startSeq, limit: 2 },
        }),
      );
    }
    expect(replica.state.rows.map((row) => row.id)).toEqual(["m1", "m2", "m3", "m4", "m5"]);

    backend.append("tool", "running");
    backend.update("tool", "done");
    backend.append("m7", "after the tool");
    backend.retire(3);
    backend.append("m8", "after the rewind");
    await expect.poll(() => wire.updates("test.timeline.update").length).toBe(5);
    for (const update of wire.updates<TimelineEvent>("test.timeline.update")) {
      replica.applyUpdate(update);
    }

    expect(replica.state.rows.map((row) => [row.id, row.text])).toEqual([
      ["m1", "message 1"],
      ["m2", "message 2"],
      ["m8", "after the rewind"],
    ]);
    expect(replica.state.rows).toEqual(store.page({ limit: 100 }).rows);
  });

  test("catches up in pages after a cursor, including rewinds, and a reopened store keeps its epoch", async () => {
    const { store, backend, connect } = setup();
    backend.append("m1", "one");
    backend.append("m2", "two");
    const wire = await connect(undefined);
    const replica = createTimelineReplica();
    replica.applyResponse(
      await wire.request("test.timeline.sync.request", { args: { agentId: "a" } }),
    );

    backend.append("m3", "three");
    backend.update("m1", "one, edited");
    backend.retire(2);
    backend.append("m4", "four");
    backend.append("m5", "five");

    let pages = 0;
    let response: SyncResponsePayload<TimelineSnapshot, TimelineDelta>;
    do {
      response = await wire.request("test.timeline.sync.request", {
        args: { agentId: "a" },
        sync: replica.cursor,
        page: { direction: "after", cursor: replica.cursor!.afterSeq, limit: 2 },
      });
      expect(response.sync?.mode).toBe("changes");
      replica.applyResponse(response);
      pages += 1;
    } while (response.sync?.hasNewer);
    expect(pages).toBe(2);
    expect(replica.state.rows).toEqual(store.page({ limit: 100 }).rows);
  });
});

test("proof: a SQLite timeline keeps its epoch across a restart and answers old cursors with changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-sync-restart-"));
  const path = join(dir, "timeline.sqlite");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const before = openSqliteTimelineStore(path);
  createTimelineBackend(before).append("m1", "one");
  const { connect } = hostWith<undefined>([
    syncRoute({ resource: TestTimeline, backend: createTimelineBackend(before) }),
  ]);
  const first = await (
    await connect(undefined)
  ).request("test.timeline.sync.request", {
    args: { agentId: "a" },
  });
  before.close();

  const reopened = openSqliteTimelineStore(path);
  cleanups.push(() => reopened.close());
  const restarted = createTimelineBackend(reopened);
  restarted.append("m2", "two");
  const { connect: connectRestarted } = hostWith<undefined>([
    syncRoute({ resource: TestTimeline, backend: restarted }),
  ]);
  const cursor = { epoch: first.sync!.epoch, afterSeq: first.sync!.headSeq };
  const after = await (
    await connectRestarted(undefined)
  ).request<TimelineSnapshot, TimelineDelta>("test.timeline.sync.request", {
    args: { agentId: "a" },
    sync: cursor,
  });
  expect(after.sync).toEqual({ mode: "changes", epoch: cursor.epoch, headSeq: 2 });
  expect(after.delta).toEqual({
    rows: [{ seq: 2, id: "m2", text: "two", updatedSeq: 2 }],
    retirements: [],
  });
});

describe("proof: agent directory", () => {
  test("each session sees only its providers, removals arrive as tombstones, and filtered changes leave no gaps", async () => {
    const source = createDirectorySource([agent("a", "claude"), agent("b", "codex")]);
    const backend = createDirectoryBackend(source);
    cleanups.push(() => backend.close());
    const { connect } = hostWith<ReadonlySet<string>>([
      syncRoute({
        resource: TestDirectory,
        backend,
        project: (providers) => directoryProjection(providers),
      }),
    ]);
    const claudeOnly = await connect(new Set(["claude"]));
    const everything = await connect(new Set(["claude", "codex"]));

    type Snapshot = SyncCollectionSnapshot<DirectoryAgent, null>;
    type Delta = SyncCollectionDelta<DirectoryAgent, null>;
    const narrow = await claudeOnly.request<Snapshot, Delta>("test.directory.sync.request", {
      args: {},
      subscribe: {},
    });
    const wide = await everything.request<Snapshot, Delta>("test.directory.sync.request", {
      args: { includeBackground: false },
      subscribe: {},
    });
    expect(narrow.snapshot?.items.map((item) => item.value.id)).toEqual(["a"]);
    expect(wide.snapshot?.items.map((item) => item.value.id)).toEqual(["a", "b"]);
    expect(narrow.sync?.headSeq).toBe(wide.sync?.headSeq);

    const changes = [
      () => source.set(agent("b", "codex", { title: "Bee" })),
      () => source.set(agent("c", "codex")),
      () => source.set(agent("a", "claude", { title: "Ay" })),
      () => source.delete("a"),
    ];
    for (const [index, change] of changes.entries()) {
      change();
      await expect.poll(() => everything.updates("test.directory.update").length).toBe(index + 1);
    }
    expect(claudeOnly.updates("test.directory.update")).toHaveLength(2);

    const chain = (updates: SyncUpdatePayload<Delta>[], headSeq: number) =>
      updates.map((update, index) => [
        update.prevSeq,
        index === 0 ? headSeq : updates[index - 1]!.seq,
      ]);
    for (const [wire, response] of [
      [claudeOnly, narrow],
      [everything, wide],
    ] as const) {
      for (const [prevSeq, expected] of chain(
        wire.updates<Delta>("test.directory.update"),
        response.sync!.headSeq,
      )) {
        expect(prevSeq).toBe(expected);
      }
    }
    expect(
      claudeOnly.updates<Delta>("test.directory.update").map((update) => update.event),
    ).toEqual([
      { upserts: [{ seq: 6, value: agent("a", "claude", { title: "Ay" }) }], removals: [] },
      { upserts: [], removals: [{ id: "a", seq: 7 }] },
    ]);
  });
});
