import { defineSyncedResource } from "@getpaseo/protocol/synced-resource";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { SessionOutboundMessage } from "../../messages.js";
import { SessionDelivery } from "../owned-subscriptions/index.js";
import { createSyncedResourceSource, handleSyncedResourceListRequest } from "./index.js";

const TestResource = defineSyncedResource({
  prefix: "agent.queue",
  scope: { agentId: z.string() },
  value: z.object({ held: z.boolean(), items: z.array(z.string()) }),
});

interface Scope {
  agentId: string;
}
interface Value {
  held: boolean;
  items: string[];
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createSyncedResourceSource", () => {
  it("returns unchanged without calling read when cursor matches generation and seq", async () => {
    const read = vi.fn(
      async ({ agentId }: Scope): Promise<Value> => ({
        held: false,
        items: [`${agentId}:1`],
      }),
    );
    const source = createSyncedResourceSource({
      resource: TestResource,
      generation: "gen-1",
      read,
    });

    const first = await source.snapshot({ agentId: "a1" });
    expect(first).toEqual({
      mode: "snapshot",
      generation: "gen-1",
      seq: 0,
      data: { held: false, items: ["a1:1"] },
    });
    expect(read).toHaveBeenCalledTimes(1);

    const unchanged = await source.snapshot(
      { agentId: "a1" },
      { generation: "gen-1", afterSeq: 0 },
    );
    expect(unchanged).toEqual({
      mode: "unchanged",
      generation: "gen-1",
      seq: 0,
    });
    expect(read).toHaveBeenCalledTimes(1);

    const staleGen = await source.snapshot(
      { agentId: "a1" },
      { generation: "old-gen", afterSeq: 0 },
    );
    expect(staleGen).toEqual({
      mode: "snapshot",
      generation: "gen-1",
      seq: 0,
      data: { held: false, items: ["a1:1"] },
    });
    expect(read).toHaveBeenCalledTimes(2);

    source.close();
  });

  it("increments seq on notifyChanged without calling read when there are no subscribers", async () => {
    let version = 0;
    const read = vi.fn(
      async (): Promise<Value> => ({
        held: false,
        items: [`v${version}`],
      }),
    );
    const source = createSyncedResourceSource({
      resource: TestResource,
      generation: "gen-1",
      read,
    });

    expect(await source.snapshot({ agentId: "a1" })).toEqual({
      mode: "snapshot",
      generation: "gen-1",
      seq: 0,
      data: { held: false, items: ["v0"] },
    });
    expect(read).toHaveBeenCalledTimes(1);

    version = 1;
    await source.notifyChanged({ agentId: "a1" });
    expect(read).toHaveBeenCalledTimes(1);

    // A stale cursor from before the unsubscribed mutation must receive a fresh snapshot.
    expect(await source.snapshot({ agentId: "a1" }, { generation: "gen-1", afterSeq: 0 })).toEqual({
      mode: "snapshot",
      generation: "gen-1",
      seq: 1,
      data: { held: false, items: ["v1"] },
    });
    expect(read).toHaveBeenCalledTimes(2);

    source.close();
  });

  it("reads once and fans out to all subscribers of the mutated scope only", async () => {
    let itemsA = ["a1"];
    let itemsB = ["b1"];
    const read = vi.fn(
      async ({ agentId }: Scope): Promise<Value> => ({
        held: false,
        items: agentId === "a" ? [...itemsA] : [...itemsB],
      }),
    );
    let triggerChange: ((scope: Scope) => void) | null = null;
    const detach = vi.fn();

    const source = createSyncedResourceSource({
      resource: TestResource,
      generation: "gen-1",
      read,
      onChange: (notify) => {
        triggerChange = notify;
        return detach;
      },
    });

    const updatesA1: Array<{ generation: string; seq: number; data: Value }> = [];
    const updatesA2: Array<{ generation: string; seq: number; data: Value }> = [];
    const updatesB: Array<{ generation: string; seq: number; data: Value }> = [];

    const subA1 = await source.subscribe({ agentId: "a" }, undefined, (u) => updatesA1.push(u));
    const subA2 = await source.subscribe(
      { agentId: "a" },
      { generation: "gen-1", afterSeq: 0 },
      (u) => updatesA2.push(u),
    );
    const subB = await source.subscribe({ agentId: "b" }, undefined, (u) => updatesB.push(u));

    expect(subA1.result).toEqual({
      mode: "snapshot",
      generation: "gen-1",
      seq: 0,
      data: { held: false, items: ["a1"] },
    });
    expect(subA2.result).toEqual({
      mode: "unchanged",
      generation: "gen-1",
      seq: 0,
    });
    expect(subB.result).toEqual({
      mode: "snapshot",
      generation: "gen-1",
      seq: 0,
      data: { held: false, items: ["b1"] },
    });
    expect(read).toHaveBeenCalledTimes(2);

    itemsA = ["a1", "a2"];
    triggerChange!({ agentId: "a" });
    await vi.waitFor(() => expect(updatesA1).toHaveLength(1));

    expect(read).toHaveBeenCalledTimes(3);
    expect(updatesA1).toEqual([
      { generation: "gen-1", seq: 1, data: { held: false, items: ["a1", "a2"] } },
    ]);
    expect(updatesA2).toEqual([
      { generation: "gen-1", seq: 1, data: { held: false, items: ["a1", "a2"] } },
    ]);
    expect(updatesB).toEqual([]);

    subA1.unsubscribe();
    subA2.unsubscribe();
    subB.unsubscribe();
    source.close();
    expect(detach).toHaveBeenCalledTimes(1);

    // Changes after close are ignored.
    itemsA = ["a3"];
    await source.notifyChanged({ agentId: "a" });
    expect(updatesA1).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("serializes subscribe and notifyChanged per scope so no update is missed", async () => {
    const firstRead = createDeferred<Value>();
    let calls = 0;
    const read = vi.fn(async (): Promise<Value> => {
      calls++;
      if (calls === 1) return firstRead.promise;
      return { held: true, items: ["second"] };
    });

    const source = createSyncedResourceSource({
      resource: TestResource,
      generation: "gen-1",
      read,
    });

    const updates: Array<{ generation: string; seq: number; data: Value }> = [];
    const subPromise = source.subscribe({ agentId: "a1" }, undefined, (u) => updates.push(u));
    const notifyPromise = source.notifyChanged({ agentId: "a1" });

    firstRead.resolve({ held: false, items: ["first"] });
    const sub = await subPromise;
    await notifyPromise;

    expect(sub.result).toEqual({
      mode: "snapshot",
      generation: "gen-1",
      seq: 0,
      data: { held: false, items: ["first"] },
    });
    expect(updates).toEqual([
      { generation: "gen-1", seq: 1, data: { held: true, items: ["second"] } },
    ]);

    sub.unsubscribe();
    source.close();
  });

  it("skips notifyChanged when shouldNotify returns false", async () => {
    const read = vi.fn(async (): Promise<Value> => ({ held: false, items: [] }));
    const source = createSyncedResourceSource({
      resource: TestResource,
      generation: "gen-1",
      read,
      shouldNotify: async ({ agentId }) => agentId !== "internal-1",
    });

    await source.notifyChanged({ agentId: "internal-1" });
    expect(await source.snapshot({ agentId: "internal-1" })).toEqual({
      mode: "snapshot",
      generation: "gen-1",
      seq: 0,
      data: { held: false, items: [] },
    });
    expect(read).toHaveBeenCalledTimes(1);

    source.close();
  });
});

describe("handleSyncedResourceListRequest", () => {
  it("handles one-off reads, owned subscriptions, reconnect unchanged, and authorization errors", async () => {
    let state: Value = { held: false, items: ["msg-1"] };
    const source = createSyncedResourceSource({
      resource: TestResource,
      generation: "gen-1",
      read: async () => state,
    });

    const sent: SessionOutboundMessage[] = [];
    const delivery = new SessionDelivery((_socket, message) => {
      sent.push(message);
    });
    const socket = {};
    delivery.attach(socket, true);

    const emitForSource = (message: SessionOutboundMessage, target?: object) => {
      if (target) {
        const authorized = delivery.authorizeReply(message, target);
        sent.push(authorized);
      }
    };

    // 1. One-off read
    const oneOffReq = {
      type: "agent.queue.list.request" as const,
      requestId: "req-1",
      agentId: "agent-1",
    };
    await delivery.request(socket, oneOffReq, () =>
      handleSyncedResourceListRequest({
        resource: TestResource,
        source,
        delivery,
        emitForSource,
        request: oneOffReq,
        sourceSocket: socket,
        authorize: async () => {},
      }),
    );
    expect(delivery.registrationCount).toBe(0);
    expect(sent).toEqual([
      {
        type: "agent.queue.list.response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          sync: { mode: "snapshot", generation: "gen-1", seq: 0 },
          data: { held: false, items: ["msg-1"] },
          error: null,
        },
      },
    ]);

    // 2. Subscribed read
    sent.length = 0;
    const subReq = {
      type: "agent.queue.list.request" as const,
      requestId: "req-2",
      agentId: "agent-1",
      subscribe: {},
    };
    await delivery.request(socket, subReq, () =>
      handleSyncedResourceListRequest({
        resource: TestResource,
        source,
        delivery,
        emitForSource,
        request: subReq,
        sourceSocket: socket,
        authorize: async () => {},
      }),
    );
    expect(delivery.registrationCount).toBe(1);
    const subId = delivery.subscriptionIds(socket, "agent.queue")[0];
    expect(typeof subId).toBe("string");
    expect(sent[0]).toEqual({
      type: "agent.queue.list.response",
      payload: {
        requestId: "req-2",
        subscriptionId: subId,
        agentId: "agent-1",
        sync: { mode: "snapshot", generation: "gen-1", seq: 0 },
        data: { held: false, items: ["msg-1"] },
        error: null,
      },
    });

    // 3. Live update arrives tagged with subscriptionId
    sent.length = 0;
    state = { held: true, items: ["msg-1", "msg-2"] };
    await source.notifyChanged({ agentId: "agent-1" });
    expect(sent).toEqual([
      {
        type: "agent.queue.update",
        payload: {
          subscriptionId: subId,
          agentId: "agent-1",
          generation: "gen-1",
          seq: 1,
          data: { held: true, items: ["msg-1", "msg-2"] },
        },
      },
    ]);

    // 4. Reconnect with cursor returns unchanged without data
    await delivery.detach(socket);
    const socket2 = {};
    delivery.attach(socket2, true);
    sent.length = 0;
    const reconnectReq = {
      type: "agent.queue.list.request" as const,
      requestId: "req-3",
      agentId: "agent-1",
      subscribe: {},
      sync: { generation: "gen-1", afterSeq: 1 },
    };
    await delivery.request(socket2, reconnectReq, () =>
      handleSyncedResourceListRequest({
        resource: TestResource,
        source,
        delivery,
        emitForSource,
        request: reconnectReq,
        sourceSocket: socket2,
        authorize: async () => {},
      }),
    );
    const subId2 = delivery.subscriptionIds(socket2, "agent.queue")[0];
    expect(sent).toEqual([
      {
        type: "agent.queue.list.response",
        payload: {
          requestId: "req-3",
          subscriptionId: subId2,
          agentId: "agent-1",
          sync: { mode: "unchanged", generation: "gen-1", seq: 1 },
          error: null,
        },
      },
    ]);

    // 5. Authorization failure emits error response and leaves no subscription
    sent.length = 0;
    const badReq = {
      type: "agent.queue.list.request" as const,
      requestId: "req-4",
      agentId: "missing",
      subscribe: {},
    };
    await delivery.request(socket2, badReq, () =>
      handleSyncedResourceListRequest({
        resource: TestResource,
        source,
        delivery,
        emitForSource,
        request: badReq,
        sourceSocket: socket2,
        authorize: async () => {
          throw new Error("Unknown agent 'missing'");
        },
      }),
    );
    expect(delivery.subscriptionIds(socket2, "agent.queue")).toEqual([subId2]);
    expect(sent).toEqual([
      {
        type: "agent.queue.list.response",
        payload: {
          requestId: "req-4",
          agentId: "missing",
          error: "Unknown agent 'missing'",
        },
      },
    ]);

    await delivery.close();
    source.close();
  });
});
