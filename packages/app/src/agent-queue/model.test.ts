import { expect, test } from "vitest";
import type {
  PaseoAgentQueueItem,
  PaseoAgentQueueState,
  PaseoAgentQueueWithdrawResult,
} from "@getpaseo/client";
import { createAgentQueueModel, type AgentQueuePort } from "./model";

function item(id: string, patch: Partial<PaseoAgentQueueItem> = {}): PaseoAgentQueueItem {
  return {
    id,
    seq: 1,
    enqueuedAt: "2026-11-30T00:00:00.000Z",
    text: `message ${id}`,
    sender: { kind: "user" },
    held: false,
    state: "queued",
    ...patch,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** A host queue the test drives: it records commands and answers them when told to. */
function fakeQueueHost() {
  const lists: Deferred<PaseoAgentQueueState>[] = [];
  const withdrawals: Array<{ messageId: string } & Deferred<PaseoAgentQueueWithdrawResult>> = [];
  const promotions: Array<{ messageId: string; behavior: string }> = [];
  let callbacks: Parameters<AgentQueuePort["observe"]>[0] | null = null;
  const port: AgentQueuePort = {
    list: () => {
      const read = deferred<PaseoAgentQueueState>();
      lists.push(read);
      return read.promise;
    },
    withdraw: (messageId) => {
      const request = deferred<PaseoAgentQueueWithdrawResult>();
      withdrawals.push({ messageId, ...request });
      return request.promise;
    },
    promote: async (messageId, behavior) => {
      promotions.push({ messageId, behavior });
      return { promoted: true };
    },
    observe: (next) => {
      callbacks = next;
      return () => {
        callbacks = null;
      };
    },
  };
  return {
    port,
    lists,
    withdrawals,
    promotions,
    isObserved: () => callbacks !== null,
    connect: () => callbacks?.snapshot(),
    disconnect: () => callbacks?.disconnected(),
    fail: () => callbacks?.failed(),
    publish: (queue: PaseoAgentQueueState) => callbacks?.update(queue),
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("hydrates the queue the host holds when observation starts", async () => {
  const host = fakeQueueHost();
  const model = createAgentQueueModel(host.port);
  const unsubscribe = model.subscribe(() => {});
  expect(model.getSnapshot()).toMatchObject({ status: "loading", held: false, items: [] });

  host.connect();
  host.lists[0].resolve({ held: true, items: [item("a", { held: true })] });
  await settle();

  expect(model.getSnapshot()).toMatchObject({
    status: "ready",
    held: true,
    items: [item("a", { held: true })],
  });
  unsubscribe();
  expect(host.isObserved()).toBe(false);
});

test("replaces the whole queue with each live update, ahead of a slower list", async () => {
  const host = fakeQueueHost();
  const model = createAgentQueueModel(host.port);
  const unsubscribe = model.subscribe(() => {});
  host.connect();

  host.publish({ held: false, items: [item("a"), item("b", { seq: 2 })] });
  host.lists[0].resolve({ held: false, items: [] });
  await settle();

  expect(model.getSnapshot().items.map((entry) => entry.id)).toEqual(["a", "b"]);
  host.publish({ held: false, items: [item("b", { seq: 2 })] });
  expect(model.getSnapshot().items.map((entry) => entry.id)).toEqual(["b"]);
  unsubscribe();
});

test("keeps the last rows while disconnected and reads the queue again on reconnect", async () => {
  const host = fakeQueueHost();
  const model = createAgentQueueModel(host.port);
  const unsubscribe = model.subscribe(() => {});
  host.connect();
  host.lists[0].resolve({ held: false, items: [item("a")] });
  await settle();

  host.disconnect();
  expect(model.getSnapshot()).toMatchObject({ status: "stale", items: [item("a")] });
  host.connect();
  host.lists[1].resolve({ held: false, items: [] });
  await settle();

  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [] });
  unsubscribe();
});

test("offers a retry when the queue cannot be read", async () => {
  const host = fakeQueueHost();
  const model = createAgentQueueModel(host.port);
  const unsubscribe = model.subscribe(() => {});
  host.connect();
  host.lists[0].reject(new Error("timeout"));
  await settle();
  expect(model.getSnapshot().status).toBe("error");

  model.retry();
  host.lists[1].resolve({ held: false, items: [item("a")] });
  await settle();

  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [item("a")] });
  unsubscribe();
});

test("marks a row busy while it is withdrawn and returns the withdrawn message", async () => {
  const host = fakeQueueHost();
  const model = createAgentQueueModel(host.port);
  const unsubscribe = model.subscribe(() => {});
  host.publish({ held: false, items: [item("a"), item("b", { seq: 2 })] });

  const first = model.withdraw("a");
  const second = model.withdraw("a");
  expect(model.getSnapshot().busy).toEqual(new Set(["a"]));
  host.withdrawals[0].resolve({ withdrawn: true, item: item("a") });

  expect(await first).toEqual({ withdrawn: true, item: item("a") });
  expect(await second).toBeNull();
  expect(host.withdrawals).toHaveLength(1);
  expect(model.getSnapshot().busy).toEqual(new Set());
  expect(model.getSnapshot().items.map((entry) => entry.id)).toEqual(["b"]);
  unsubscribe();
});

test("keeps the row when the host already started sending it", async () => {
  const host = fakeQueueHost();
  const model = createAgentQueueModel(host.port);
  const unsubscribe = model.subscribe(() => {});
  host.publish({ held: false, items: [item("a")] });

  const result = model.withdraw("a");
  host.withdrawals[0].resolve({ withdrawn: false, reason: "already_dispatching" });

  expect(await result).toEqual({ withdrawn: false, reason: "already_dispatching" });
  expect(model.getSnapshot().items.map((entry) => entry.id)).toEqual(["a"]);
  expect(model.getSnapshot().busy).toEqual(new Set());
  unsubscribe();
});

test("releases the row and reports the error when a command fails", async () => {
  const host = fakeQueueHost();
  const model = createAgentQueueModel(host.port);
  const unsubscribe = model.subscribe(() => {});
  host.publish({ held: false, items: [item("a")] });

  const result = model.withdraw("a");
  host.withdrawals[0].reject(new Error("Host disconnected"));

  await expect(result).rejects.toThrow("Host disconnected");
  expect(model.getSnapshot().busy).toEqual(new Set());
  unsubscribe();
});

test("promotes a row with the chosen send behavior", async () => {
  const host = fakeQueueHost();
  const model = createAgentQueueModel(host.port);
  const unsubscribe = model.subscribe(() => {});
  host.publish({ held: true, items: [item("a", { held: true })] });

  expect(await model.promote("a", "steer")).toEqual({ promoted: true });
  expect(host.promotions).toEqual([{ messageId: "a", behavior: "steer" }]);
  unsubscribe();
});
