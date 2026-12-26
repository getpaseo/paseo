import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { OwnedSubscriptions } from "./owned.js";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

interface Snapshot {
  subscriptionId: string;
  requestId: string;
}

function connection() {
  const released: string[] = [];
  const failures: unknown[] = [];
  const requests: Array<(id: string) => void> = [];
  const subscriptions = new OwnedSubscriptions({
    release: async (id) => {
      released.push(id);
    },
    failed: (error) => {
      failures.push(error);
    },
  });
  subscriptions.restore();
  return {
    subscriptions,
    released,
    failures,
    requests,
    observe: (signal?: AbortSignal) =>
      subscriptions.observe<Snapshot>(
        (accept) =>
          new Promise((resolve) => {
            requests.push((subscriptionId) => {
              const snapshot = { subscriptionId, requestId: `request-${requests.length}` };
              accept(snapshot);
              resolve(snapshot);
            });
          }),
        signal,
      ),
  };
}

function update(subscriptionId: string, seq: number): SessionOutboundMessage {
  return {
    type: "agent_update",
    payload: { kind: "remove", agentId: `agent-${seq}`, subscriptionId, seq },
  };
}

test("a caller consuming the snapshot later receives its buffered updates in order", async () => {
  const c = connection();
  const a = c.observe();
  const b = c.observe();
  c.requests[0]!("a");
  c.requests[1]!("b");
  c.subscriptions.receive(update("a", 1));
  c.subscriptions.receive(update("b", 2));
  await a.ready;
  const seen: string[] = [];
  a.subscribe({
    snapshot: (s) => seen.push(s.subscriptionId),
    update: (m) => seen.push(JSON.stringify(m)),
  });
  expect(seen).toEqual(["a", JSON.stringify(update("a", 1))]);
  await a.release();
  c.subscriptions.receive(update("a", 3));
  expect(seen).toHaveLength(2);
  expect(c.released).toEqual(["a"]);
  expect(b.subscriptionId).toBe("b");
  await b.release();
});

test("cancellation before the ID waits for bootstrap and releases exactly that ID", async () => {
  const c = connection();
  const abort = new AbortController();
  const handle = c.observe(abort.signal);
  abort.abort();
  const released = handle.release();
  expect(c.released).toEqual([]);
  c.requests[0]!("cancelled");
  await released;
  await expect(handle.ready).rejects.toThrow("released");
  expect(c.released).toEqual(["cancelled"]);
});

test("a release right after the host accepts still reports the subscription as accepted", async () => {
  const c = connection();
  const handle = c.observe();
  c.requests[0]!("closing");
  const released = handle.release();
  await expect(handle.ready).resolves.toMatchObject({ subscriptionId: "closing" });
  await released;
  expect(c.released).toEqual(["closing"]);
});

test("a release before the host accepts rejects ready", async () => {
  const c = connection();
  const handle = c.observe();
  const released = handle.release();
  await expect(handle.ready).rejects.toThrow("Subscription released");
  c.requests[0]!("late");
  await released;
  expect(c.released).toEqual(["late"]);
});

test("surviving handles use new remote IDs after reconnect and released handles stay gone", async () => {
  const c = connection();
  const a = c.observe();
  const b = c.observe();
  c.requests[0]!("old-a");
  c.requests[1]!("old-b");
  await Promise.all([a.ready, b.ready]);
  await b.release();
  const seen: string[] = [];
  a.subscribe({ snapshot: (s) => seen.push(s.subscriptionId), update: () => seen.push("update") });
  c.subscriptions.disconnected();
  c.subscriptions.restore();
  expect(c.requests).toHaveLength(3);
  c.requests[2]!("new-a");
  c.subscriptions.receive(update("old-a", 1));
  c.subscriptions.receive(update("new-a", 2));
  expect(seen).toEqual(["old-a", "new-a", "update"]);
  expect(a.subscriptionId).toBe("new-a");
  await a.release();
});

test("an update already delivered to a listener can be garbage-collected", async () => {
  const c = connection();
  const handle = c.observe();
  c.requests[0]!("a");
  await handle.ready;
  let delivered = 0;
  handle.subscribe({ snapshot: () => {}, update: () => delivered++ });
  const receive = () => {
    const message = update("a", 1);
    c.subscriptions.receive(message);
    return new WeakRef(message);
  };
  const message = receive();
  expect(delivered).toBe(1);
  // WeakRef targets survive until the current job ends.
  await new Promise((resolve) => setImmediate(resolve));
  collectGarbage();
  expect(message.deref()).toBeUndefined();
  await handle.release();
});

test("listeners attached together replay the updates that arrived before them", async () => {
  const c = connection();
  const handle = c.observe();
  c.requests[0]!("a");
  await handle.ready;
  c.subscriptions.receive(update("a", 1));
  const seen: string[] = [];
  for (const name of ["first", "second"])
    handle.subscribe({
      snapshot: (s) => seen.push(`${name} ${s.subscriptionId}`),
      update: () => seen.push(`${name} update`),
    });
  expect(seen).toEqual(["first a", "first update", "second a", "second update"]);
  expect(c.requests).toHaveLength(1);
  await handle.release();
});

test("a late listener gets a fresh snapshot while earlier listeners keep receiving", async () => {
  const c = connection();
  const handle = c.observe();
  c.requests[0]!("old");
  await handle.ready;
  const listen = () => {
    const seen: string[] = [];
    handle.subscribe({
      snapshot: (s) => seen.push(s.subscriptionId),
      update: (m) => seen.push(`update ${(m.payload as { seq: number }).seq}`),
    });
    return seen;
  };
  const first = listen();
  c.subscriptions.receive(update("old", 1));
  const late = listen();
  await expect.poll(() => c.requests.length).toBe(2);
  c.subscriptions.receive(update("old", 2));
  expect(first).toEqual(["old", "update 1", "update 2"]);
  expect(late).toEqual([]);
  expect(c.released).toEqual([]);

  c.requests[1]!("fresh");
  c.subscriptions.receive(update("old", 3));
  c.subscriptions.receive(update("fresh", 4));
  expect(first).toEqual(["old", "update 1", "update 2", "fresh", "update 4"]);
  expect(late).toEqual(["fresh", "update 4"]);
  expect(c.released).toEqual(["old"]);
  await handle.release();
  expect(c.released).toEqual(["old", "fresh"]);
});

test("a release while a late listener waits releases both subscriptions", async () => {
  const c = connection();
  const handle = c.observe();
  c.requests[0]!("old");
  await handle.ready;
  handle.subscribe({ snapshot: () => {}, update: () => {} });
  c.subscriptions.receive(update("old", 1));
  handle.subscribe({ snapshot: () => {}, update: () => {} });
  await expect.poll(() => c.requests.length).toBe(2);
  const released = handle.release();
  c.requests[1]!("fresh");
  await released;
  expect(c.released.toSorted()).toEqual(["fresh", "old"]);
  expect(c.failures).toEqual([]);
});

test("a reconnect while a late listener waits serves every listener once", async () => {
  const c = connection();
  const handle = c.observe();
  c.requests[0]!("old");
  await handle.ready;
  const seen: string[] = [];
  handle.subscribe({ snapshot: (s) => seen.push(`first ${s.subscriptionId}`), update: () => {} });
  c.subscriptions.receive(update("old", 1));
  handle.subscribe({ snapshot: (s) => seen.push(`late ${s.subscriptionId}`), update: () => {} });
  await expect.poll(() => c.requests.length).toBe(2);
  c.subscriptions.disconnected();
  c.subscriptions.restore();
  c.requests[1]!("lost");
  await expect.poll(() => c.requests.length).toBe(3);
  c.requests[2]!("new");
  expect(seen).toEqual(["first old", "first new", "late new"]);
  await handle.release();
  expect(c.released).toEqual(["new"]);
});

test("a late listener after bounded replay overflow gets a fresh snapshot", async () => {
  const c = connection();
  const handle = c.observe();
  c.requests[0]!("old");
  await handle.ready;
  const first: string[] = [];
  handle.subscribe({ snapshot: (s) => first.push(s.subscriptionId), update: () => {} });
  for (let seq = 0; seq < 129; seq++) c.subscriptions.receive(update("old", seq));
  const late: string[] = [];
  handle.subscribe({
    snapshot: (s) => late.push(s.subscriptionId),
    update: () => late.push("update"),
  });
  await expect.poll(() => c.requests.length).toBe(2);
  expect(c.released).toEqual([]);
  expect(late).toEqual([]);
  c.requests[1]!("fresh");
  expect(c.released).toEqual(["old"]);
  c.subscriptions.receive(update("old", 130));
  c.subscriptions.receive(update("fresh", 131));
  expect(first).toEqual(["old", "fresh"]);
  expect(late).toEqual(["fresh", "update"]);
  await handle.release();
});

test.each(["release", "abort", "refusal"])("closed settles once %s ends it", async (ending) => {
  const c = connection();
  const controller = new AbortController();
  const subscription =
    ending === "refusal"
      ? c.subscriptions.observe<Snapshot>(async () => {
          throw new Error("Refused");
        })
      : c.observe(controller.signal);

  if (ending === "release") void subscription.release();
  if (ending === "abort") controller.abort();
  if (ending !== "refusal") c.requests[0]!("a");

  await expect(subscription.closed).resolves.toBeUndefined();
  expect(c.released).toEqual(ending === "refusal" ? [] : ["a"]);
});

test("closed settles even when the host refuses the release", async () => {
  const subscriptions = new OwnedSubscriptions({
    release: async () => {
      throw new Error("Release refused");
    },
    failed: () => {},
  });
  subscriptions.restore();
  const subscription = subscriptions.observe<Snapshot>(async (accept) => {
    const snapshot = { subscriptionId: "a", requestId: "r" };
    accept(snapshot);
    return snapshot;
  });
  await subscription.ready;

  await expect(subscription.release()).rejects.toThrow("Release refused");
  await expect(subscription.closed).resolves.toBeUndefined();
});
