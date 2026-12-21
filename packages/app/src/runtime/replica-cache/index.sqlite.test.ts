import { getHeapSnapshot } from "node:v8";
import { describe, expect, it } from "vitest";
import { ReplicaCache } from ".";
import { createSqliteReplicaRowStore, type ReplicaSqliteDriver } from "./row-store-sqlite";
import {
  createDeferred,
  createNodeSqliteDriver,
  wrapSqliteDriver,
} from "./row-store-sqlite.test-driver";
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

describe("ReplicaCache readTimelineSync over SQLite", () => {
  it("reads synchronously from SQLite on every call and observes out-of-band updates", async () => {
    let allSyncCalls = 0;
    let allAsyncCalls = 0;
    const driver = wrapSqliteDriver(createNodeSqliteDriver(), (connection) => ({
      ...connection,
      all(sql, params) {
        allAsyncCalls += 1;
        return connection.all(sql, params);
      },
      allSync(sql, params) {
        allSyncCalls += 1;
        return connection.allSync(sql, params);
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

    // Update the stored row out-of-band so the next sync read must re-query SQLite.
    const connection = await driver.open();
    const updatedPayload = JSON.stringify(timeline("agent-1", "updated"));
    await connection.run(
      "UPDATE rows SET payload = ? WHERE server_id = ? AND kind = 'timeline' AND id = ?",
      [updatedPayload, SERVER_ID, "agent-1"],
    );

    const second = cache.readTimelineSync(SERVER_ID, "agent-1");
    expect(second?.items[0]).toMatchObject({ id: "message-1", text: "updated" });
    expect(allSyncCalls).toBe(2);
    expect(allAsyncCalls).toBe(asyncBefore);
  });

  it("returns undefined while writes are pending or in-flight between drain and apply", async () => {
    const driver = createNodeSqliteDriver();
    const writer = openCache(driver);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "v1"));
    await writer.flush();

    const enteredReadIndex = createDeferred();
    const releaseReadIndex = createDeferred();
    const baseStore = createSqliteReplicaRowStore(driver, 1);
    const gatedStore: ReplicaRowStore = {
      ...baseStore,
      async readIndex() {
        enteredReadIndex.resolve();
        await releaseReadIndex.promise;
        return baseStore.readIndex();
      },
    };
    const cache = new ReplicaCache(gatedStore, noLegacyCleanup);
    cache.setHosts([SERVER_ID, OTHER_SERVER_ID]);

    // Prepare the store via an initial read without triggering readIndex.
    await cache.readDirectory(SERVER_ID);
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "v1" });

    // Queued (unflushed) write blocks sync reads.
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "v2"));
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();

    // Pause the cold writer inside readIndex: pending maps are already drained, and
    // rowStore.apply() has not started yet, so only ReplicaCache's write guard blocks readSync.
    const flushing = cache.flush();
    await enteredReadIndex.promise;
    expect(baseStore.readSync?.(SERVER_ID, ["timeline"], ["agent-1"])).toHaveLength(1);
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();

    releaseReadIndex.resolve();
    await flushing;

    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "v2" });
  });

  it.each([
    {
      name: "deleteHost",
      run(cache: ReplicaCache) {
        cache.setHosts([SERVER_ID, "temp-host"]);
        cache.setHosts([SERVER_ID]);
      },
    },
    {
      name: "renameHost",
      run(cache: ReplicaCache) {
        cache.reconcileServerId("temp-host", "renamed-host");
      },
    },
  ])("returns undefined while a queued $name is in flight", async ({ name, run }) => {
    const entered = createDeferred();
    const release = createDeferred();
    const baseStore = createSqliteReplicaRowStore(createNodeSqliteDriver(), 1);
    const gatedStore: ReplicaRowStore = {
      ...baseStore,
      async deleteHost(serverId) {
        if (name === "deleteHost") {
          entered.resolve();
          await release.promise;
        }
        return baseStore.deleteHost(serverId);
      },
      async renameHost(oldServerId, newServerId) {
        if (name === "renameHost") {
          entered.resolve();
          await release.promise;
        }
        return baseStore.renameHost(oldServerId, newServerId);
      },
    };
    const cache = new ReplicaCache(gatedStore, noLegacyCleanup);
    cache.setHosts([SERVER_ID, "temp-host"]);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "keep"));
    await cache.flush();
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "keep" });

    run(cache);
    await entered.promise;
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();

    release.resolve();
    await cache.flush();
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

    const readRows = () =>
      connection.all<{ id: string }>(
        "SELECT id FROM rows WHERE server_id = ? AND kind = 'timeline' AND id = ?",
        [SERVER_ID, "agent-1"],
      );

    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();
    await cache.flush();
    expect(await readRows()).toHaveLength(1);
    expect(await cache.readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
    expect(await readRows()).toHaveLength(input.deletesOnAsync ? 0 : 1);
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
