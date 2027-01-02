import { expect, test } from "vitest";
import { OwnedSubscriptions } from "./owned.js";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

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

test("a terminal disconnect fails pending and not-yet-started handles after transport disposal", async () => {
  const c = connection();
  const pending = c.observe();
  c.subscriptions.disconnected();
  const waiting = c.observe();
  const seen: unknown[] = [];
  for (const handle of [pending, waiting]) {
    handle.subscribe({ snapshot: () => {}, update: () => {}, error: (error) => seen.push(error) });
  }

  const error = new Error("Transport closed");
  c.subscriptions.disconnected(error);
  const late = c.observe();
  late.subscribe({ snapshot: () => {}, update: () => {}, error: (failure) => seen.push(failure) });
  for (const handle of [pending, waiting, late]) {
    await expect(handle.ready).rejects.toBe(error);
    await expect(handle.closed).resolves.toBeUndefined();
    expect(handle.subscriptionId).toBeNull();
    await handle.release();
  }

  c.subscriptions.restore();
  c.requests[0]!("stale");
  await Promise.resolve();
  expect(seen).toEqual([error, error, error]);
  expect(c.requests).toHaveLength(1);
  expect(c.released).toEqual([]);
});

test("an in-flight handle waits for a new acknowledgement across a reconnect", async () => {
  const c = connection();
  const handle = c.observe();
  const failures: unknown[] = [];
  handle.subscribe({
    snapshot: () => {},
    update: () => {},
    error: (error) => failures.push(error),
  });
  c.subscriptions.disconnected();
  c.subscriptions.restore();
  c.requests[0]!("stale");
  await expect.poll(() => c.requests.length).toBe(2);
  expect(handle.subscriptionId).toBeNull();
  c.requests[1]!("restored");

  await expect(handle.ready).resolves.toMatchObject({ subscriptionId: "restored" });
  expect(failures).toEqual([]);
  await handle.release();
  expect(c.released).toEqual(["restored"]);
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
  expect(c.released).toEqual(["old"]);
  expect(late).toEqual([]);
  c.requests[1]!("fresh");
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
