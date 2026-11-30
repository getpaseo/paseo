import { expect, test } from "vitest";
import type { PaseoAgentQueueItem } from "@getpaseo/client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { createHostAgentQueueModel } from "./host";

interface Observer {
  snapshot(): void;
  update(message: SessionOutboundMessage): void;
  error(error: unknown): void;
}

function item(id: string): PaseoAgentQueueItem {
  return {
    id,
    seq: 1,
    enqueuedAt: "2026-11-30T00:00:00.000Z",
    text: `message ${id}`,
    sender: { kind: "user" },
    held: false,
    state: "queued",
  };
}

/** A host runtime plus the daemon client it hands out. */
function fakeHost(options: { supportsQueue: boolean }) {
  let connected = false;
  let notify = () => {};
  const observers: Observer[] = [];
  const calls: unknown[][] = [];
  let releases = 0;
  let queue = [item("a")];
  const client = {
    getLastServerInfoMessage: () =>
      connected ? { features: { agentMessageQueue: options.supportsQueue } } : null,
    listAgentQueue: async (agentId: string) => {
      calls.push(["list", agentId]);
      return { held: false, items: queue };
    },
    withdrawAgentQueueItem: async (agentId: string, messageId: string) => {
      calls.push(["withdraw", agentId, messageId]);
      return { withdrawn: true as const, item: item(messageId) };
    },
    promoteAgentQueueItem: async (agentId: string, messageId: string, behavior: string) => {
      calls.push(["promote", agentId, messageId, behavior]);
      return { promoted: true as const };
    },
    observeAgentQueue: () => ({
      subscribe: (observer: Observer) => {
        observers.push(observer);
      },
      release: async () => {
        releases++;
      },
    }),
  };
  return {
    host: {
      getClient: () => client,
      subscribe: (listener: () => void) => {
        notify = listener;
        return () => {};
      },
    },
    observers,
    calls,
    releases: () => releases,
    setQueue: (next: PaseoAgentQueueItem[]) => {
      queue = next;
    },
    connect: () => {
      connected = true;
      notify();
    },
    disconnect: () => {
      connected = false;
      notify();
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function queueUpdate(agentId: string, items: PaseoAgentQueueItem[]): SessionOutboundMessage {
  return { type: "agent.queue.update", payload: { agentId, held: false, items } };
}

test("lists on connect, follows its own agent's updates, and lists again on reconnect", async () => {
  const runtime = fakeHost({ supportsQueue: true });
  const model = createHostAgentQueueModel("host", "agent", runtime.host);
  const unsubscribe = model.subscribe(() => {});
  expect(runtime.observers).toHaveLength(0);

  runtime.connect();
  runtime.observers[0].snapshot();
  await settle();
  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [item("a")] });

  runtime.observers[0].update(queueUpdate("other-agent", []));
  expect(model.getSnapshot().items).toEqual([item("a")]);
  runtime.observers[0].update(queueUpdate("agent", [item("a"), item("b")]));
  expect(model.getSnapshot().items).toEqual([item("a"), item("b")]);

  runtime.disconnect();
  expect(model.getSnapshot()).toMatchObject({ status: "stale", items: [item("a"), item("b")] });
  expect(runtime.releases()).toBe(1);

  runtime.setQueue([]);
  runtime.connect();
  runtime.observers[1].snapshot();
  await settle();
  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [] });
  runtime.observers[0].update(queueUpdate("agent", [item("late")]));
  expect(model.getSnapshot().items).toEqual([]);
  unsubscribe();
});

test("sends withdraw and promote for the observed agent", async () => {
  const runtime = fakeHost({ supportsQueue: true });
  const model = createHostAgentQueueModel("host", "agent", runtime.host);
  const unsubscribe = model.subscribe(() => {});
  runtime.connect();
  runtime.observers[0].update(queueUpdate("agent", [item("a"), item("b")]));

  await model.promote("b", "interrupt");
  await model.withdraw("a");

  expect(runtime.calls).toEqual([
    ["promote", "agent", "b", "interrupt"],
    ["withdraw", "agent", "a"],
  ]);
  unsubscribe();
});

test("rejects a command while the host is disconnected", async () => {
  const runtime = fakeHost({ supportsQueue: true });
  const model = createHostAgentQueueModel("host", "agent", runtime.host);
  const unsubscribe = model.subscribe(() => {});
  runtime.connect();
  runtime.observers[0].update(queueUpdate("agent", [item("a")]));
  runtime.disconnect();

  await expect(model.withdraw("a")).rejects.toThrow("Host disconnected");
  expect(runtime.calls).toEqual([]);
  unsubscribe();
});

test("has no queue and asks nothing of a host without the feature", async () => {
  const runtime = fakeHost({ supportsQueue: false });
  const model = createHostAgentQueueModel("host", "agent", runtime.host);
  const unsubscribe = model.subscribe(() => {});

  runtime.connect();
  await settle();

  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [] });
  expect(runtime.observers).toHaveLength(0);
  expect(runtime.calls).toEqual([]);
  unsubscribe();
});
