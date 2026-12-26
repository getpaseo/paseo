import { getHeapSnapshot } from "node:v8";
import { describe, expect, it } from "vitest";
import { ReplicaCache } from ".";
import { createDeferred } from "@/test-utils/deferred";
import { createSqliteReplicaRowStore, type ReplicaSqliteDriver } from "./row-store-sqlite";
import {
  createNodeSqliteDriver,
  createSyncReadCountingDriver,
  createTransactionHoldDriver,
  createWalNodeSqliteDriver,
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
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();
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
    const syncCounter = createSyncReadCountingDriver(createNodeSqliteDriver());
    let allAsyncCalls = 0;
    const driver = wrapSqliteDriver(syncCounter.driver, (connection) => ({
      ...connection,
      all(sql, params) {
        allAsyncCalls += 1;
        return connection.all(sql, params);
      },
    }));
    const writer = openCache(driver);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "hello"));
    await writer.flush();

    const cache = openCache(driver);
    // Not opened yet: must fall back to async.
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();
    expect(syncCounter.count()).toBe(0);

    // Prepare the store via an initial read (matches startup directory restore).
    await cache.readDirectory(SERVER_ID);
    const asyncBefore = allAsyncCalls;

    const first = cache.readTimelineSync(SERVER_ID, "agent-1");
    expect(first?.items[0]).toMatchObject({ id: "message-1", text: "hello" });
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
    expect(allAsyncCalls).toBe(asyncBefore);
  });

  it("serves pending upserts and in-flight drained upserts synchronously without querying SQLite, then releases retention on flush", async () => {
    const syncCounter = createSyncReadCountingDriver(createNodeSqliteDriver());
    const writer = openCache(syncCounter.driver);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "v1"));
    await writer.flush();

    const enteredReadIndex = createDeferred();
    const releaseReadIndex = createDeferred();
    const baseStore = createSqliteReplicaRowStore(syncCounter.driver, 1);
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
    const syncBeforePending = syncCounter.count();

    // Pending upsert for this exact key returns immediately without querying SQLite.
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "v2"));
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "v2" });
    expect(syncCounter.count()).toBe(syncBeforePending);

    // Pause the cold writer inside readIndex: pending maps are drained into inFlightBatch, and
    // SQLite still holds v1. readTimelineSync must still serve v2 without touching SQLite.
    const flushing = cache.flush();
    await enteredReadIndex.promise;
    expect(baseStore.readSync?.(SERVER_ID, ["timeline"], ["agent-1"])?.[0]?.payload).toContain(
      "v1",
    );
    const syncAfterProbe = syncCounter.count();
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "v2" });
    expect(syncCounter.count()).toBe(syncAfterProbe);

    // A newer commit arriving after drain overrides the in-flight payload.
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "v3"));
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "v3" });
    expect(syncCounter.count()).toBe(syncAfterProbe);

    releaseReadIndex.resolve();
    await flushing;

    // Pending v3 is still served before its own flush; flushing clears in-memory retention.
    await cache.flush();
    const syncBeforePostFlush = syncCounter.count();
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({ text: "v3" });
    expect(syncCounter.count()).toBe(syncBeforePostFlush + 1);
  });

  it("reads an unaffected timeline synchronously from SQLite while other agents, hosts, and directory rows are dirty", async () => {
    const walDriver = createWalNodeSqliteDriver();
    try {
      const gate = createTransactionHoldDriver(walDriver);
      const syncCounter = createSyncReadCountingDriver(gate.driver);
      const cache = openCache(syncCounter.driver);
      cache.commitTimeline(SERVER_ID, "agent-target", timeline("agent-target", "target-v1"));
      await cache.flush();
      const syncBefore = syncCounter.count();

      // Dirty another agent, another host, and a directory mutation on the same host.
      cache.commitTimeline(SERVER_ID, "agent-other", timeline("agent-other", "other-dirty"));
      cache.commitTimeline(
        OTHER_SERVER_ID,
        "agent-remote",
        timeline("agent-remote", "remote-dirty"),
      );
      cache.commitDirectoryMutations(SERVER_ID, [
        {
          kind: "workspace",
          type: "delete",
          id: "ws-deleted",
        },
      ]);

      expect(cache.readTimelineSync(SERVER_ID, "agent-target")?.items[0]).toMatchObject({
        text: "target-v1",
      });
      expect(syncCounter.count()).toBe(syncBefore + 1);

      // Keep the unrelated flush in flight inside an active WAL write transaction.
      const hold = gate.holdNextTransaction();
      const flushing = cache.flush();
      await hold.entered;

      expect(cache.readTimelineSync(SERVER_ID, "agent-target")?.items[0]).toMatchObject({
        text: "target-v1",
      });
      expect(syncCounter.count()).toBe(syncBefore + 2);

      // Start the overlapping read before awaiting the unrelated read while the write is held.
      let overlappingSettled = false;
      const overlappingRead = cache.readTimeline(SERVER_ID, "agent-other").then((result) => {
        overlappingSettled = true;
        return result;
      });
      expect((await cache.readTimeline(SERVER_ID, "agent-target"))?.items[0]).toMatchObject({
        text: "target-v1",
      });
      expect(overlappingSettled).toBe(false);

      hold.release();
      await flushing;

      expect((await overlappingRead)?.items[0]).toMatchObject({ text: "other-dirty" });

      // Definitively absent key returns null synchronously without querying SQLite once indexed.
      const syncBeforeMiss = syncCounter.count();
      expect(cache.readTimelineSync(SERVER_ID, "missing-agent")).toBeNull();
      expect(syncCounter.count()).toBe(syncBeforeMiss);
    } finally {
      walDriver.dispose();
    }
  });

  it("returns null synchronously without querying SQLite when the host is removed", async () => {
    const syncCounter = createSyncReadCountingDriver(createNodeSqliteDriver());
    const cache = openCache(syncCounter.driver);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "saved"));
    await cache.flush();
    const syncBefore = syncCounter.count();

    cache.setHosts([OTHER_SERVER_ID]);
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeNull();
    expect(syncCounter.count()).toBe(syncBefore);
    await cache.flush();
  });

  it("keeps an evicted host dropped when apply fails for another host in the same batch", async () => {
    const baseStore = createSqliteReplicaRowStore(createNodeSqliteDriver(), 1);
    let failNextApply = false;
    let injectedFailures = 0;
    const failingStore: ReplicaRowStore = {
      ...baseStore,
      async apply(changes, options) {
        if (failNextApply) {
          failNextApply = false;
          injectedFailures += 1;
          throw new Error("disk full");
        }
        return baseStore.apply(changes, options);
      },
    };
    const cache = new ReplicaCache(failingStore, { ...noLegacyCleanup, maxBytes: 700 });
    cache.setHosts([SERVER_ID, OTHER_SERVER_ID]);
    cache.commitTimeline(SERVER_ID, "agent-old", timeline("agent-old", "x".repeat(300)));
    await cache.flush();
    expect(await baseStore.read(SERVER_ID, ["timeline"], ["agent-old"])).toHaveLength(1);

    // Queue a replacement batch that evicts SERVER_ID and fails when applying OTHER_SERVER_ID.
    failNextApply = true;
    cache.replaceDirectoryBaseline(SERVER_ID, {
      agents: new Map(),
      workspaces: new Map(),
      projects: new Map(),
      checkpoint: { agents: { generation: "g1", afterSeq: 1 } },
    });
    cache.commitTimeline(OTHER_SERVER_ID, "agent-new", timeline("agent-new", "y".repeat(300)));
    await cache.flush();

    expect(injectedFailures).toBe(1);
    expect(await baseStore.read(SERVER_ID, ["timeline", "checkpoint"])).toEqual([]);
    expect(await baseStore.read(OTHER_SERVER_ID, ["timeline"], ["agent-new"])).toEqual([]);

    // Retry persists only the surviving host; the evicted host is not resurrected.
    await cache.flush();
    expect(await baseStore.read(SERVER_ID, ["timeline", "checkpoint"])).toEqual([]);
    const persisted = await baseStore.read(OTHER_SERVER_ID, ["timeline"], ["agent-new"]);
    expect(persisted).toHaveLength(1);
    expect(JSON.parse(persisted[0].payload).items[0]).toMatchObject({ text: "y".repeat(300) });
  });

  it("does not flush unrelated pending writes on async readTimeline, and flushes overlapping pending writes", async () => {
    let applyCalls = 0;
    const baseStore = createSqliteReplicaRowStore(createNodeSqliteDriver(), 1);
    const countingStore: ReplicaRowStore = {
      ...baseStore,
      async apply(changes, options) {
        applyCalls += 1;
        return baseStore.apply(changes, options);
      },
    };
    const cache = new ReplicaCache(countingStore, noLegacyCleanup);
    cache.setHosts([SERVER_ID, OTHER_SERVER_ID]);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "v1"));
    await cache.flush();
    expect(applyCalls).toBe(1);

    // Dirty an unrelated agent and another host.
    cache.commitTimeline(SERVER_ID, "agent-other", timeline("agent-other", "other"));
    cache.commitTimeline(OTHER_SERVER_ID, "agent-2", timeline("agent-2", "remote"));

    // Reading agent-1 does NOT force syncPending() / apply().
    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items[0]).toMatchObject({
      text: "v1",
    });
    expect(applyCalls).toBe(1);

    // Reading the dirty agent itself DOES flush pending changes before reading SQLite.
    expect((await cache.readTimeline(SERVER_ID, "agent-other"))?.items[0]).toMatchObject({
      text: "other",
    });
    expect(applyCalls).toBe(2);
  });

  it.each([
    {
      name: "deleteHost (re-added before delete finishes)",
      run(cache: ReplicaCache) {
        cache.setHosts([SERVER_ID, "temp-host"]);
        cache.setHosts([SERVER_ID]);
        cache.setHosts([SERVER_ID, "temp-host"]);
      },
      blockedHost: "temp-host",
      unblockedHost: SERVER_ID,
    },
    {
      name: "renameHost",
      run(cache: ReplicaCache) {
        cache.reconcileServerId("temp-host", "renamed-host");
      },
      blockedHost: "renamed-host",
      unblockedHost: SERVER_ID,
    },
  ])(
    "returns undefined only for affected hosts while a queued $name is in flight",
    async ({ run, blockedHost, unblockedHost }) => {
      const entered = createDeferred();
      const release = createDeferred();
      const baseStore = createSqliteReplicaRowStore(createNodeSqliteDriver(), 1);
      const gatedStore: ReplicaRowStore = {
        ...baseStore,
        async deleteHost(serverId) {
          entered.resolve();
          await release.promise;
          return baseStore.deleteHost(serverId);
        },
        async renameHost(oldServerId, newServerId) {
          entered.resolve();
          await release.promise;
          return baseStore.renameHost(oldServerId, newServerId);
        },
      };
      const cache = new ReplicaCache(gatedStore, noLegacyCleanup);
      cache.setHosts([SERVER_ID, "temp-host"]);
      cache.commitTimeline(SERVER_ID, "agent-1", timeline("agent-1", "keep"));
      cache.commitTimeline("temp-host", "agent-2", timeline("agent-2", "temp"));
      await cache.flush();
      expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({
        text: "keep",
      });

      run(cache);
      await entered.promise;
      expect(cache.readTimelineSync(blockedHost, "agent-2")).toBeUndefined();
      expect(cache.readTimelineSync(unblockedHost, "agent-1")?.items[0]).toMatchObject({
        text: "keep",
      });

      release.resolve();
      await cache.flush();
      expect(cache.readTimelineSync(SERVER_ID, "agent-1")?.items[0]).toMatchObject({
        text: "keep",
      });
    },
  );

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

  it("fast-parses all timeline item kinds identically to async readTimeline", async () => {
    const driver = createNodeSqliteDriver();
    const writer = openCache(driver);
    const richTimeline = {
      agentId: "agent-rich",
      items: [
        {
          kind: "user_message" as const,
          id: "u1",
          clientMessageId: "c1",
          messageId: "m1",
          text: "hello",
          author: { accountId: "acc-1", label: "Mo", avatarRevision: null },
          timestamp: new Date("2026-07-18T08:00:00.000Z"),
          timelineCursor: { epoch: "e1", seq: 1, anchorSeq: 1 },
        },
        {
          kind: "assistant_message" as const,
          id: "a1",
          messageId: "am1",
          text: "world",
          turnId: "t1",
          turnMetrics: [{ label: "tokens", value: "10", tone: "ok" as const }],
          timestamp: new Date("2026-07-18T08:00:01.000Z"),
          timelineCursor: { epoch: "e1", seq: 2, anchorSeq: 2 },
        },
        {
          kind: "thought" as const,
          id: "th1",
          text: "thinking",
          status: "ready" as const,
          timestamp: new Date("2026-07-18T08:00:02.000Z"),
          timelineCursor: { epoch: "e1", seq: 3, anchorSeq: 3 },
        },
        {
          kind: "tool_call" as const,
          id: "tc1",
          timestamp: new Date("2026-07-18T08:00:03.000Z"),
          timelineCursor: { epoch: "e1", seq: 4, anchorSeq: 4 },
          payload: {
            source: "agent" as const,
            data: {
              provider: "claude",
              callId: "call-1",
              name: "bash",
              status: "completed" as const,
              error: null,
              detail: { type: "shell" as const, command: "ls", output: "ok", exitCode: 0 },
            },
          },
        },
        {
          kind: "tool_call" as const,
          id: "tc2",
          timestamp: new Date("2026-07-18T08:00:04.000Z"),
          timelineCursor: { epoch: "e1", seq: 5, anchorSeq: 5 },
          payload: {
            source: "agent" as const,
            data: {
              provider: "claude",
              callId: "call-2",
              name: "read",
              status: "failed" as const,
              error: { message: "ENOENT" },
              detail: { type: "read" as const, filePath: "/missing" },
            },
          },
        },
        {
          kind: "todo_list" as const,
          id: "td1",
          provider: "claude",
          items: [{ text: "Ship T13a-1", completed: false, status: "in_progress" as const }],
          activity: { type: "created" as const, count: 1 },
          timestamp: new Date("2026-07-18T08:00:05.000Z"),
          timelineCursor: { epoch: "e1", seq: 6, anchorSeq: 6 },
        },
        {
          kind: "notification" as const,
          id: "n1",
          sourceType: "notification" as const,
          level: "info" as const,
          message: "done",
          timestamp: new Date("2026-07-18T08:00:06.000Z"),
          timelineCursor: { epoch: "e1", seq: 7, anchorSeq: 7 },
        },
        {
          kind: "compaction" as const,
          id: "cmp1",
          status: "completed" as const,
          trigger: "auto" as const,
          preTokens: 12000,
          timestamp: new Date("2026-07-18T08:00:07.000Z"),
          timelineCursor: { epoch: "e1", seq: 8, anchorSeq: 8 },
        },
        {
          kind: "provider_switch" as const,
          id: "ps1",
          fromProvider: "claude",
          toProvider: "codex",
          fromModel: "sonnet",
          toModel: "o3",
          context: { includedItems: 3, truncated: false, charCount: 200, budgetChars: 1000 },
          timestamp: new Date("2026-07-18T08:00:08.000Z"),
          timelineCursor: { epoch: "e1", seq: 9, anchorSeq: 9 },
        },
        {
          kind: "plugin" as const,
          id: "pl1",
          pluginId: "demo",
          pluginItemId: "item-1",
          itemKind: "card",
          version: 1,
          data: { ok: true, tags: ["a", 1] },
          timestamp: new Date("2026-07-18T08:00:09.000Z"),
          timelineCursor: { epoch: "e1", seq: 10, anchorSeq: 10 },
        },
      ],
      range: { epoch: "e1", startSeq: 1, endSeq: 10 },
      hasOlder: true,
      unsettledTurn: { turnId: "t1", startedAt: new Date("2026-07-18T08:00:00.000Z") },
    };
    writer.commitTimeline(SERVER_ID, "agent-rich", richTimeline);
    await writer.flush();

    const reader = openCache(driver);
    await reader.readDirectory(SERVER_ID);

    const syncResult = reader.readTimelineSync(SERVER_ID, "agent-rich");
    const asyncResult = await reader.readTimeline(SERVER_ID, "agent-rich");
    expect(syncResult).toEqual(asyncResult);
    expect(syncResult).toEqual(richTimeline);
  });

  it.each([
    {
      label: "legacy assistant fragments field",
      payload: JSON.stringify({
        agentId: "agent-bad",
        items: [
          {
            kind: "assistant_message",
            id: "m1",
            text: "hi",
            fragments: [],
            timestamp: "2026-07-18T08:00:00.000Z",
          },
        ],
        range: null,
        hasOlder: false,
      }),
    },
    {
      label: "completed tool call with non-null error",
      payload: JSON.stringify({
        agentId: "agent-bad",
        items: [
          {
            kind: "tool_call",
            id: "tc1",
            provider: "claude",
            timestamp: "2026-07-18T08:00:00.000Z",
            item: {
              type: "tool_call",
              callId: "c1",
              name: "bash",
              status: "completed",
              error: "unexpected",
              detail: { type: "shell", command: "ls" },
            },
          },
        ],
        range: null,
        hasOlder: false,
      }),
    },
    {
      label: "failed tool call with null error",
      payload: JSON.stringify({
        agentId: "agent-bad",
        items: [
          {
            kind: "tool_call",
            id: "tc1",
            provider: "claude",
            timestamp: "2026-07-18T08:00:00.000Z",
            item: {
              type: "tool_call",
              callId: "c1",
              name: "bash",
              status: "failed",
              error: null,
              detail: { type: "shell", command: "ls" },
            },
          },
        ],
        range: null,
        hasOlder: false,
      }),
    },
    {
      label: "unknown tool detail type",
      payload: JSON.stringify({
        agentId: "agent-bad",
        items: [
          {
            kind: "tool_call",
            id: "tc1",
            provider: "claude",
            timestamp: "2026-07-18T08:00:00.000Z",
            item: {
              type: "tool_call",
              callId: "c1",
              name: "bash",
              status: "completed",
              error: null,
              detail: { type: "bogus" },
            },
          },
        ],
        range: null,
        hasOlder: false,
      }),
    },
    {
      label: "unknown top-level key",
      payload: JSON.stringify({
        agentId: "agent-bad",
        items: [],
        range: null,
        hasOlder: false,
        extra: true,
      }),
    },
  ])(
    "falls back to async cleanup on $label instead of returning malformed data",
    async ({ payload }) => {
      const driver = createNodeSqliteDriver();
      const cache = openCache(driver);
      await cache.readDirectory(SERVER_ID);
      const connection = await driver.open();
      await connection.run(
        "INSERT INTO rows (server_id, kind, id, payload) VALUES (?, 'timeline', ?, ?)",
        [SERVER_ID, "agent-bad", payload],
      );

      expect(cache.readTimelineSync(SERVER_ID, "agent-bad")).toBeUndefined();
      expect(await cache.readTimeline(SERVER_ID, "agent-bad")).toBeUndefined();
      const remaining = await connection.all<{ id: string }>(
        "SELECT id FROM rows WHERE server_id = ? AND kind = 'timeline' AND id = ?",
        [SERVER_ID, "agent-bad"],
      );
      expect(remaining).toHaveLength(0);
    },
  );
});
