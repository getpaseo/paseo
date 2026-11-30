import { afterEach, expect, test } from "vitest";
import {
  queuedItem,
  queueOf,
  startAgentQueueDaemon,
  type AgentQueueDaemon,
} from "@/test/agent-queue-daemon";
import { createAgentQueueModel } from "./model";

const daemons: AgentQueueDaemon[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

/** An observed queue model over a daemon that already holds the given rows. */
async function observeQueue(
  queue = queueOf("a", "b"),
  options?: Parameters<typeof startAgentQueueDaemon>[0],
) {
  const daemon = await startAgentQueueDaemon(options);
  daemons.push(daemon);
  daemon.publish("agent", queue);
  const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
  model.subscribe(() => {});
  await daemon.settle();
  const rowIds = () => model.getSnapshot().items.map((entry) => entry.id);
  return { daemon, model, rowIds };
}

test("shows the queue the host holds and replaces it with each update", async () => {
  const held = { held: true, items: [queuedItem("a", { held: true })] };
  const { daemon, model, rowIds } = await observeQueue(held);
  expect(model.getSnapshot()).toEqual({ status: "ready", ...held, busy: new Set() });
  expect(model.getSnapshot()).toBe(model.getSnapshot());

  daemon.publish("agent", queueOf("b"));

  expect(rowIds()).toEqual(["b"]);
});

test("releases the host subscription while inactive and keeps its rows", async () => {
  const { daemon, model, rowIds } = await observeQueue();

  model.setActive(false);
  await daemon.settle();
  expect(daemon.liveSubscriptions()).toEqual([]);
  expect(model.getSnapshot().status).toBe("stale");
  expect(rowIds()).toEqual(["a", "b"]);

  model.setActive(true);
  await daemon.settle();
  expect(daemon.listAnswers).toEqual(["snapshot", "unchanged"]);
  expect(model.getSnapshot().status).toBe("ready");
});

test("offers a retry when the queue cannot be read", async () => {
  const daemon = await startAgentQueueDaemon();
  daemons.push(daemon);
  daemon.publish("agent", queueOf("a"));
  daemon.failNextList("timeout");
  const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
  model.subscribe(() => {});
  await daemon.settle();
  expect(model.getSnapshot().status).toBe("error");

  model.retry();
  await daemon.settle();

  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [queuedItem("a")] });
});

test("marks a row busy while it is withdrawn, then hides it ahead of the host update", async () => {
  const { daemon, model, rowIds } = await observeQueue();

  const first = model.withdraw("a");
  const second = model.withdraw("a");
  expect(model.getSnapshot().busy).toEqual(new Set(["a"]));

  expect(await first).toEqual({ withdrawn: true, item: queuedItem("a") });
  expect(await second).toBeNull();
  expect(daemon.commands()).toHaveLength(1);
  expect(model.getSnapshot().busy).toEqual(new Set());
  expect(rowIds()).toEqual(["b"]);
  expect(await model.withdraw("a")).toBeNull();

  // The next queue the host sends is the truth again, even if it holds the same id.
  daemon.publish("agent", queueOf("a", "b"));
  expect(rowIds()).toEqual(["a", "b"]);
});

test("hides a withdrawn row even when an older update overtakes the answer", async () => {
  const { daemon, model, rowIds } = await observeQueue();

  const result = model.withdraw("a");
  daemon.publish("agent", queueOf("a", "b", "c"));
  await result;

  expect(rowIds()).toEqual(["b", "c"]);
});

test("keeps the row when the host already started sending it", async () => {
  const { daemon, model, rowIds } = await observeQueue();
  daemon.refuseWithdrawals("already_dispatching");

  expect(await model.withdraw("a")).toEqual({ withdrawn: false, reason: "already_dispatching" });

  expect(rowIds()).toEqual(["a", "b"]);
  expect(model.getSnapshot().busy).toEqual(new Set());
});

test("takes no command for a dispatching or absent row", async () => {
  const { daemon, model } = await observeQueue({
    held: false,
    items: [queuedItem("a", { state: "dispatching" })],
  });

  expect(await model.withdraw("a")).toBeNull();
  expect(await model.promote("missing", "steer")).toBeNull();
  expect(daemon.commands()).toEqual([]);
});

test("promotes a row with the chosen send behavior", async () => {
  const { daemon, model } = await observeQueue();

  expect(await model.promote("b", "interrupt")).toEqual({ promoted: true });

  expect(daemon.commands()).toMatchObject([
    {
      type: "agent.queue.promote.request",
      agentId: "agent",
      messageId: "b",
      activeTurnBehavior: "interrupt",
    },
  ]);
});

test("rejects a command and releases the row while the host is disconnected", async () => {
  const { daemon, model, rowIds } = await observeQueue();
  daemon.disconnect();

  await expect(model.withdraw("a")).rejects.toThrow("Host disconnected");

  expect(daemon.commands()).toEqual([]);
  expect(model.getSnapshot()).toMatchObject({ status: "stale", busy: new Set() });
  expect(rowIds()).toEqual(["a", "b"]);
});

test("has no queue and asks nothing of a host without the feature", async () => {
  const { daemon, model } = await observeQueue(queueOf("a"), {
    features: { ownedSubscriptions: true },
  });

  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [] });
  expect(daemon.requestCount()).toBe(0);
});
