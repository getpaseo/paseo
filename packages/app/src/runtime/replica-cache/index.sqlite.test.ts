import { getHeapSnapshot } from "node:v8";
import { describe, expect, it } from "vitest";
import { ReplicaCache } from ".";
import {
  createSqliteReplicaRowStore,
  type ReplicaSqliteConnection,
  type ReplicaSqliteDriver,
} from "./row-store-sqlite";
import { createNodeSqliteDriver } from "./row-store-sqlite.test-driver";
import type { ReplicaRowStore } from "./row-store";

// The SQLite store keeps rows in native memory, so any payload string left on the JS heap after a
// write or a cold start is one the cache itself holds on to.

const SERVER_ID = "cached-host";
const OTHER_SERVER_ID = "other-host";
const noLegacyCleanup = { clearLegacyCache: async () => undefined };

function openCache(driver: ReplicaSqliteDriver, maxBytes?: number): ReplicaCache {
  const cache = new ReplicaCache(createSqliteReplicaRowStore(driver, 1), {
    ...noLegacyCleanup,
    ...(maxBytes ? { maxBytes } : {}),
  });
  cache.setHosts([SERVER_ID, OTHER_SERVER_ID]);
  return cache;
}

function timeline(agentId: string, text: string) {
  return {
    agentId,
    items: [
      {
        kind: "assistant_message" as const,
        id: "message-1",
        text,
        timestamp: new Date("2026-07-18T08:02:00.000Z"),
        timelineCursor: { epoch: "epoch-1", seq: 12, anchorSeq: 12 },
      },
    ],
    range: { epoch: "epoch-1", startSeq: 1, endSeq: 12 },
    hasOlder: false,
  };
}

// Built inside a function so the test keeps no reference to the transcript text once committed.
function commitLargeTimeline(cache: ReplicaCache, serverId: string, marker: string): void {
  cache.commitTimeline(serverId, "agent-1", timeline("agent-1", marker + "x".repeat(1_000_000)));
}

/** Sizes of serialized payload strings, retained on the JS heap, whose text contains the marker. */
async function retainedPayloadStrings(marker: string): Promise<number[]> {
  const chunks: Buffer[] = [];
  // Taking a snapshot runs a full garbage collection first.
  for await (const chunk of getHeapSnapshot()) chunks.push(chunk as Buffer);
  const snapshot = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    snapshot: { meta: { node_fields: string[]; node_types: [string[]] } };
    nodes: number[];
    strings: string[];
  };
  const fields = snapshot.snapshot.meta.node_fields;
  const types = snapshot.snapshot.meta.node_types[0];
  const typeField = fields.indexOf("type");
  const nameField = fields.indexOf("name");
  const sizeField = fields.indexOf("self_size");
  const sizes: number[] = [];
  for (let base = 0; base < snapshot.nodes.length; base += fields.length) {
    if (!types[snapshot.nodes[base + typeField]].includes("string")) continue;
    const name = snapshot.strings[snapshot.nodes[base + nameField]];
    // The transcript text itself starts with the marker; its JSON payload starts with "{".
    if (name.startsWith("{") && name.includes(marker)) {
      sizes.push(snapshot.nodes[base + sizeField]);
    }
  }
  return sizes;
}

describe("ReplicaCache over SQLite", () => {
  it("does not keep written payloads on the JS heap", async () => {
    const marker = `written-${crypto.randomUUID()}`;
    const cache = openCache(createNodeSqliteDriver());
    commitLargeTimeline(cache, SERVER_ID, marker);
    await cache.flush();

    expect(await retainedPayloadStrings(marker)).toEqual([]);
    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items[0]).toMatchObject({
      text: expect.stringMatching(new RegExp(`^${marker}x{1000000}$`)),
    });
  }, 60_000);

  it("does not load stored payloads onto the JS heap to index a cold start", async () => {
    const marker = `stored-${crypto.randomUUID()}`;
    const driver = createNodeSqliteDriver();
    const writer = openCache(driver);
    commitLargeTimeline(writer, SERVER_ID, marker);
    await writer.flush();

    const cache = openCache(driver);
    // The first write indexes every stored row to enforce the budget.
    cache.commitTimeline(OTHER_SERVER_ID, "agent-1", timeline("agent-1", "small"));
    await cache.flush();

    expect(await retainedPayloadStrings(marker)).toEqual([]);
    expect(await cache.readTimeline(SERVER_ID, "agent-1")).toBeDefined();
  }, 60_000);

  it.each([
    { budget: "exactly fits", slack: 0, evicted: false },
    { budget: "is one byte short", slack: -1, evicted: true },
  ])("enforces the budget in UTF-8 bytes after a cold start when it $budget", async (input) => {
    const driver = createNodeSqliteDriver();
    const writer = openCache(driver);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "é😀中".repeat(500)));
    writer.commitTimeline(OTHER_SERVER_ID, "agent-1", timeline("agent-1", "other"));
    await writer.flush();
    const storedBytes = await sumStoredPayloadBytes(driver);

    const cache = openCache(driver, storedBytes + input.slack);
    // Same size as the stored row, so the projected total stays at the stored total.
    cache.commitTimeline(OTHER_SERVER_ID, "agent-1", timeline("agent-1", "OTHER"));
    await cache.flush();

    expect((await cache.readTimeline(SERVER_ID, "agent-1")) === undefined).toBe(input.evicted);
    expect((await cache.readTimeline(OTHER_SERVER_ID, "agent-1"))?.items[0]).toMatchObject({
      text: "OTHER",
    });
  });
});

async function sumStoredPayloadBytes(driver: ReplicaSqliteDriver): Promise<number> {
  const connection = await driver.open();
  const rows = await connection.all<{ payload: string }>("SELECT payload FROM rows");
  return rows.reduce((total, row) => total + Buffer.byteLength(row.payload, "utf8"), 0);
}

function deferred<Value = void>() {
  let resolve!: (value: Value | PromiseLike<Value>) => void;
  const promise = new Promise<Value>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function wrapDriver(
  base: ReplicaSqliteDriver,
  wrapConnection: (connection: ReplicaSqliteConnection) => ReplicaSqliteConnection,
): ReplicaSqliteDriver {
  return {
    async open() {
      return wrapConnection(await base.open());
    },
  };
}

describe("ReplicaCache readTimelineSync over SQLite", () => {
  it("reads synchronously from SQLite on every call without retaining payloads", async () => {
    let allSyncCalls = 0;
    let allAsyncCalls = 0;
    const driver = wrapDriver(createNodeSqliteDriver(), (connection) => ({
      ...connection,
      all(sql, params) {
        allAsyncCalls += 1;
        return connection.all(sql, params);
      },
      allSync(sql, params) {
        allSyncCalls += 1;
        return connection.allSync!(sql, params);
      },
    }));
    const writer = openCache(driver);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "hello"));
    await writer.flush();

    const cache = openCache(driver);
    // Not opened yet: must fall back to async.
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();
    expect(allSyncCalls).toBe(0);

    // Prepare the store via an initial read (matches startup directory restore).
    await cache.readDirectory(SERVER_ID);
    const asyncBefore = allAsyncCalls;

    const first = cache.readTimelineSync(SERVER_ID, "agent-1");
    expect(first?.items[0]).toMatchObject({ id: "message-1", text: "hello" });
    expect(allSyncCalls).toBe(1);
    expect(allAsyncCalls).toBe(asyncBefore);

    // Update the underlying row out-of-band to prove there is zero JS timeline retention.
    const connection = await driver.open();
    const updatedPayload = JSON.stringify({
      ...timeline("agent-1", "updated"),
      items: [
        {
          kind: "assistant_message",
          id: "message-1",
          text: "updated",
          timestamp: "2026-07-18T08:02:00.000Z",
          timelineCursor: { epoch: "epoch-1", seq: 12, anchorSeq: 12 },
        },
      ],
    });
    await connection.run(
      "UPDATE rows SET payload = ? WHERE server_id = ? AND kind = 'timeline' AND id = ?",
      [updatedPayload, SERVER_ID, "agent-1"],
    );

    const second = cache.readTimelineSync(SERVER_ID, "agent-1");
    expect(second?.items[0]).toMatchObject({ id: "message-1", text: "updated" });
    expect(allSyncCalls).toBe(2);
    expect(allAsyncCalls).toBe(asyncBefore);
  });

  it("returns undefined while writes are pending or in-flight", async () => {
    const gate = deferred();
    let holdApply = false;
    const driver = wrapDriver(createNodeSqliteDriver(), (connection) => ({
      ...connection,
      async transaction(operation) {
        if (holdApply) await gate.promise;
        return connection.transaction(operation);
      },
    }));
    const cache = openCache(driver);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "v1"));
    await cache.flush();

    // Verify clean sync read before queueing new work.
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "v1" });

    // Queued (unflushed) write blocks sync reads.
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "v2"));
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();

    // In-flight write (after drainPendingChanges cleared pending maps) also blocks sync reads.
    holdApply = true;
    const flushing = cache.flush();
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();

    gate.resolve();
    await flushing;
    holdApply = false;

    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "v2" });
  });

  it("returns undefined while a queued deleteHost or renameHost is in flight", async () => {
    const gate = deferred();
    let holdDelete = false;
    const driver = wrapDriver(createNodeSqliteDriver(), (connection) => ({
      ...connection,
      async run(sql, params) {
        if (holdDelete && sql.startsWith("DELETE FROM rows WHERE server_id")) {
          await gate.promise;
        }
        return connection.run(sql, params);
      },
    }));
    const cache = openCache(driver);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "keep"));
    await cache.flush();
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeDefined();

    holdDelete = true;
    cache.setHosts([SERVER_ID, "temp-host"]);
    cache.setHosts([SERVER_ID]); // queues deleteHost("temp-host")
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();

    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    holdDelete = false;
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "keep" });
  });

  it("returns undefined when readSync throws and lets async readTimeline succeed", async () => {
    const baseStore = createSqliteReplicaRowStore(createNodeSqliteDriver(), 1);
    const throwingStore: ReplicaRowStore = {
      ...baseStore,
      readSync() {
        throw new Error("boom");
      },
    };
    const cache = new ReplicaCache(throwingStore, noLegacyCleanup);
    cache.setHosts([SERVER_ID]);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "fallback"));
    await cache.flush();

    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();
    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items[0]).toMatchObject({
      text: "fallback",
    });
  });

  it.each([
    { label: "malformed JSON", payload: "{not-json", deletesOnAsync: true },
    {
      label: "schema validation failure",
      payload: JSON.stringify({ agentId: "agent-1" }),
      deletesOnAsync: true,
    },
    {
      label: "mismatched agentId",
      payload: JSON.stringify({
        agentId: "other-agent",
        items: [],
        range: null,
        hasOlder: false,
      }),
      deletesOnAsync: false,
    },
    {
      label: "unanchored legacy row",
      payload: JSON.stringify({
        agentId: "agent-1",
        items: [
          {
            kind: "assistant_message",
            id: "legacy-1",
            text: "old",
            timestamp: "2026-07-18T08:02:00.000Z",
            timelineCursor: { epoch: "epoch-1", seq: 1 },
          },
        ],
        range: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
        hasOlder: false,
      }),
      deletesOnAsync: false,
    },
  ])("returns undefined for $label and preserves async handling", async (input) => {
    const driver = createNodeSqliteDriver();
    const cache = openCache(driver);
    await cache.readDirectory(SERVER_ID);
    const connection = await driver.open();
    await connection.run(
      "INSERT INTO rows (server_id, kind, id, payload) VALUES (?, 'timeline', ?, ?)",
      [SERVER_ID, "agent-1", input.payload],
    );

    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();
    expect(await cache.readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
    const remaining = await connection.all<{ id: string }>(
      "SELECT id FROM rows WHERE server_id = ? AND kind = 'timeline' AND id = ?",
      [SERVER_ID, "agent-1"],
    );
    expect(remaining).toHaveLength(input.deletesOnAsync ? 0 : 1);
  });

  it("returns undefined for stores without readSync (web/memory behavior unchanged)", async () => {
    const baseStore = createSqliteReplicaRowStore(createNodeSqliteDriver(), 1);
    const { readSync: _ignored, ...asyncOnlyStore } = baseStore;
    const cache = new ReplicaCache(asyncOnlyStore, noLegacyCleanup);
    cache.setHosts([SERVER_ID]);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "web"));
    await cache.flush();

    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();
    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items[0]).toMatchObject({
      text: "web",
    });
  });
});
