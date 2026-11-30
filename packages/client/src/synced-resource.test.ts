import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { defineSyncedResource } from "@getpaseo/protocol/synced-resource";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OwnedSubscriptions } from "./connection/owned.js";
import { SyncedResourceRegistry, type SyncedResourceHost } from "./synced-resource.js";

const TestResource = defineSyncedResource({
  prefix: "test.resource",
  scope: { itemId: z.string() },
  value: z.object({ count: z.number(), label: z.string() }),
});

interface Value {
  count: number;
  label: string;
}

function createHarness(options?: { maxCacheEntries?: number }) {
  const sent: Array<{
    message: Record<string, unknown>;
    responseType: string;
    resolve: (payload: unknown) => void;
    reject: (error: unknown) => void;
  }> = [];
  const releasedIds: string[] = [];
  const failed = vi.fn();

  const owned = new OwnedSubscriptions({
    release: async (subscriptionId) => {
      releasedIds.push(subscriptionId);
    },
    failed,
  });
  owned.restore();

  const host: SyncedResourceHost = {
    request: (message, responseType) =>
      new Promise((resolve, reject) => {
        sent.push({ message, responseType, resolve, reject });
      }),
    observe: (request, signal) => owned.observe(request, signal),
  };

  const registry = new SyncedResourceRegistry(host, {
    maxCacheEntries: options?.maxCacheEntries,
  });

  const emitUpdate = (
    subscriptionId: string,
    itemId: string,
    generation: string,
    seq: number,
    data: Value,
  ) => {
    const msg = {
      type: "test.resource.update",
      payload: { subscriptionId, itemId, generation, seq, data },
    } as unknown as SessionOutboundMessage;
    expect(owned.owns(msg)).toBe(true);
    owned.receive(msg);
  };

  return {
    owned,
    registry,
    sent,
    releasedIds,
    failed,
    emitUpdate,
  };
}

describe("SyncedResourceRegistry", () => {
  it("performs one-off reads without subscribing and throws on response errors", async () => {
    const { registry, sent } = createHarness();

    const p1 = registry.read(TestResource, { itemId: "a" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toEqual({ type: "test.resource.list.request", itemId: "a" });
    expect(sent[0]!.responseType).toBe("test.resource.list.response");
    sent[0]!.resolve({
      requestId: "r1",
      itemId: "a",
      sync: { mode: "snapshot", generation: "g1", seq: 0 },
      data: { count: 1, label: "one" },
      error: null,
    });
    await expect(p1).resolves.toEqual({ count: 1, label: "one" });

    const p2 = registry.read(TestResource, { itemId: "missing" });
    sent[1]!.resolve({
      requestId: "r2",
      itemId: "missing",
      error: "Unknown item",
    });
    await expect(p2).rejects.toThrow("Unknown item");
  });

  it("ref-counts listeners per scope, shares one subscription, and drops stale seq updates", async () => {
    const { registry, sent, releasedIds, emitUpdate } = createHarness();

    const sub1 = registry.observe(TestResource, { itemId: "a" });
    const sub2 = registry.observe(TestResource, { itemId: "a" });

    // No request sent before the first listener attaches.
    expect(sent).toHaveLength(0);
    const initialSnap = sub1.getSnapshot();
    expect(initialSnap).toEqual({ status: "loading", data: null, error: null });
    // Snapshot reference is stable across calls.
    expect(sub1.getSnapshot()).toBe(initialSnap);

    const listener1 = vi.fn();
    const listener2 = vi.fn();
    const unsub1 = sub1.subscribe(listener1);
    const unsub2 = sub2.subscribe(listener2);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toEqual({
      type: "test.resource.list.request",
      itemId: "a",
      subscribe: {},
    });

    sent[0]!.resolve({
      requestId: "r1",
      subscriptionId: "sub-a",
      itemId: "a",
      sync: { mode: "snapshot", generation: "g1", seq: 2 },
      data: { count: 2, label: "two" },
      error: null,
    });

    await vi.waitFor(() =>
      expect(sub1.getSnapshot()).toEqual({
        status: "ready",
        data: { count: 2, label: "two" },
        error: null,
      }),
    );
    expect(sub2.getSnapshot()).toBe(sub1.getSnapshot());
    expect(listener1).toHaveBeenCalledTimes(1);
    expect(listener2).toHaveBeenCalledTimes(1);

    // Stale/duplicate seq in same generation is dropped.
    emitUpdate("sub-a", "a", "g1", 2, { count: 99, label: "stale" });
    emitUpdate("sub-a", "a", "g1", 1, { count: 98, label: "older" });
    expect(sub1.getSnapshot().data).toEqual({ count: 2, label: "two" });
    expect(listener1).toHaveBeenCalledTimes(1);

    // Newer seq updates both handles once.
    emitUpdate("sub-a", "a", "g1", 3, { count: 3, label: "three" });
    expect(sub1.getSnapshot()).toEqual({
      status: "ready",
      data: { count: 3, label: "three" },
      error: null,
    });
    expect(listener1).toHaveBeenCalledTimes(2);
    expect(listener2).toHaveBeenCalledTimes(2);

    // New generation resets seq ordering and is accepted.
    emitUpdate("sub-a", "a", "g2", 1, { count: 10, label: "restarted" });
    expect(sub1.getSnapshot()).toEqual({
      status: "ready",
      data: { count: 10, label: "restarted" },
      error: null,
    });

    // Unsubscribing first listener does NOT release the server subscription.
    unsub1();
    expect(releasedIds).toEqual([]);

    // Unsubscribing last listener immediately releases the server subscription.
    unsub2();
    await vi.waitFor(() => expect(releasedIds).toEqual(["sub-a"]));
  });

  it("retains cursor in bounded cache and sends sync on re-subscribe and reconnect", async () => {
    const { owned, registry, sent, releasedIds } = createHarness({ maxCacheEntries: 2 });

    const subA = registry.observe(TestResource, { itemId: "a" });
    const unsubA = subA.subscribe(() => {});
    sent[0]!.resolve({
      requestId: "r1",
      subscriptionId: "sub-a-1",
      itemId: "a",
      sync: { mode: "snapshot", generation: "g1", seq: 4 },
      data: { count: 4, label: "four" },
      error: null,
    });
    await vi.waitFor(() => expect(subA.getSnapshot().status).toBe("ready"));

    unsubA();
    await vi.waitFor(() => expect(releasedIds).toEqual(["sub-a-1"]));

    // Re-focusing A shows stale cached data and sends sync cursor; unchanged keeps data.
    const subA2 = registry.observe(TestResource, { itemId: "a" });
    const listenerA2 = vi.fn();
    const unsubA2 = subA2.subscribe(listenerA2);
    expect(subA2.getSnapshot()).toEqual({
      status: "stale",
      data: { count: 4, label: "four" },
      error: null,
    });
    expect(sent[1]!.message).toEqual({
      type: "test.resource.list.request",
      itemId: "a",
      subscribe: {},
      sync: { generation: "g1", afterSeq: 4 },
    });
    sent[1]!.resolve({
      requestId: "r2",
      subscriptionId: "sub-a-2",
      itemId: "a",
      sync: { mode: "unchanged", generation: "g1", seq: 4 },
      error: null,
    });
    await vi.waitFor(() =>
      expect(subA2.getSnapshot()).toEqual({
        status: "ready",
        data: { count: 4, label: "four" },
        error: null,
      }),
    );

    // Disconnect marks active subscription stale, then restore re-subscribes with cursor.
    owned.disconnected();
    registry.disconnected();
    expect(subA2.getSnapshot()).toEqual({
      status: "stale",
      data: { count: 4, label: "four" },
      error: null,
    });
    owned.restore();
    expect(sent[2]!.message).toEqual({
      type: "test.resource.list.request",
      itemId: "a",
      subscribe: {},
      sync: { generation: "g1", afterSeq: 4 },
    });
    sent[2]!.resolve({
      requestId: "r3",
      subscriptionId: "sub-a-3",
      itemId: "a",
      sync: { mode: "snapshot", generation: "g2", seq: 0 },
      data: { count: 0, label: "fresh" },
      error: null,
    });
    await vi.waitFor(() =>
      expect(subA2.getSnapshot()).toEqual({
        status: "ready",
        data: { count: 0, label: "fresh" },
        error: null,
      }),
    );

    unsubA2();

    // Fill cache past maxCacheEntries=2 with b and c, evicting a.
    for (const id of ["b", "c"]) {
      const s = registry.observe(TestResource, { itemId: id });
      const u = s.subscribe(() => {});
      const idx = sent.length - 1;
      sent[idx]!.resolve({
        requestId: `r-${id}`,
        subscriptionId: `sub-${id}`,
        itemId: id,
        sync: { mode: "snapshot", generation: "g2", seq: 1 },
        data: { count: 1, label: id },
        error: null,
      });
      await vi.waitFor(() => expect(s.getSnapshot().status).toBe("ready"));
      u();
    }

    // Re-subscribing to evicted A starts cold without sync cursor.
    const subA3 = registry.observe(TestResource, { itemId: "a" });
    const unsubA3 = subA3.subscribe(() => {});
    expect(subA3.getSnapshot()).toEqual({ status: "loading", data: null, error: null });
    expect(sent.at(-1)!.message).toEqual({
      type: "test.resource.list.request",
      itemId: "a",
      subscribe: {},
    });
    unsubA3();
  });

  it("exposes error state and recovers via retry()", async () => {
    const { registry, sent } = createHarness();

    const sub = registry.observe(TestResource, { itemId: "a" });
    const listener = vi.fn();
    const unsub = sub.subscribe(listener);

    sent[0]!.resolve({
      requestId: "r1",
      itemId: "a",
      error: "Temporary failure",
    });

    await vi.waitFor(() => expect(sub.getSnapshot().status).toBe("error"));
    expect(sub.getSnapshot().error?.message).toBe("Temporary failure");
    expect(sub.getSnapshot().data).toBeNull();

    sub.retry();
    expect(sub.getSnapshot()).toEqual({ status: "loading", data: null, error: null });
    expect(sent).toHaveLength(2);
    sent[1]!.resolve({
      requestId: "r2",
      subscriptionId: "sub-2",
      itemId: "a",
      sync: { mode: "snapshot", generation: "g1", seq: 0 },
      data: { count: 1, label: "recovered" },
      error: null,
    });
    await vi.waitFor(() =>
      expect(sub.getSnapshot()).toEqual({
        status: "ready",
        data: { count: 1, label: "recovered" },
        error: null,
      }),
    );

    unsub();
  });

  it("clears retained cache on clear()", async () => {
    const { registry, sent } = createHarness();
    const sub = registry.observe(TestResource, { itemId: "a" });
    const unsub = sub.subscribe(() => {});
    sent[0]!.resolve({
      requestId: "r1",
      subscriptionId: "sub-1",
      itemId: "a",
      sync: { mode: "snapshot", generation: "g1", seq: 1 },
      data: { count: 1, label: "cached" },
      error: null,
    });
    await vi.waitFor(() => expect(sub.getSnapshot().status).toBe("ready"));
    unsub();

    registry.clear();

    const subAfterClear = registry.observe(TestResource, { itemId: "a" });
    const unsub2 = subAfterClear.subscribe(() => {});
    expect(subAfterClear.getSnapshot()).toEqual({ status: "loading", data: null, error: null });
    expect(sent[1]!.message).toEqual({
      type: "test.resource.list.request",
      itemId: "a",
      subscribe: {},
    });
    unsub2();
  });
});
