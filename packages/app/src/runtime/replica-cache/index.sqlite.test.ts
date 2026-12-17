import { getHeapSnapshot } from "node:v8";
import { describe, expect, it } from "vitest";
import { ReplicaCache } from ".";
import { createSqliteReplicaRowStore, type ReplicaSqliteDriver } from "./row-store-sqlite";
import { createNodeSqliteDriver } from "./row-store-sqlite.test-driver";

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
