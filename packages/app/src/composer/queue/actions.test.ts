import type { PaseoAgentQueueItem } from "@getpaseo/client";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentQueueModel } from "@/agent-queue/model";
import { startAgentQueueDaemon, type AgentQueueDaemon } from "@/test/agent-queue-daemon";
import { cancelQueuedMessage, editQueuedMessage, sendQueuedMessageNow } from "./actions";

const upload = {
  type: "uploaded_file" as const,
  id: "upload-1",
  fileName: "photo.png",
  mimeType: "image/png",
  size: 1,
  path: "/tmp/photo.png",
  role: "image" as const,
};

const queued: PaseoAgentQueueItem = {
  id: "a",
  seq: 1,
  enqueuedAt: "2026-11-30T00:00:00.000Z",
  text: "look at this",
  attachments: [upload],
  sender: { kind: "user" },
  held: false,
  state: "queued",
};

const daemons: AgentQueueDaemon[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

/** A real queue model over a host that already holds one message. */
async function queueHolding(
  message: PaseoAgentQueueItem,
  options: { refuse?: "already_dispatching" } = {},
) {
  const daemon = await startAgentQueueDaemon();
  daemons.push(daemon);
  await daemon.publish("agent", { held: false, items: [message] });
  if (options.refuse) daemon.refuseWithdrawals(options.refuse);
  const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
  model.subscribe(() => {});
  await daemon.settle();

  const restored: Array<{ text: string; attachments: unknown[] }> = [];
  let alreadySending = 0;
  return {
    model,
    promoted: () =>
      daemon.commands().map((command) => `${command.messageId}:${command.activeTurnBehavior}`),
    restored,
    alreadySendingCount: () => alreadySending,
    composer: {
      restore: (value: { text: string; attachments: unknown[] }) => restored.push(value),
      alreadySending: () => {
        alreadySending += 1;
      },
    },
  };
}

describe("editQueuedMessage", () => {
  it("puts the withdrawn text and attachments back in the composer", async () => {
    const queue = await queueHolding(queued);

    await editQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.restored).toEqual([
      {
        text: "look at this",
        attachments: [{ kind: "agent_attachment", attachment: upload }],
        providerSwitch: null,
      },
    ]);
    expect(queue.alreadySendingCount()).toBe(0);
    expect(queue.model.getSnapshot().items).toEqual([]);
  });

  it("gives back the provider switch the message was queued with", async () => {
    const queue = await queueHolding({
      ...queued,
      providerSwitch: { provider: "codex", model: "gpt-5.4" },
    });

    await editQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.restored).toMatchObject([
      {
        providerSwitch: {
          provider: "codex",
          model: "gpt-5.4",
          modeId: null,
          thinkingOptionId: null,
          providerOptions: {},
        },
      },
    ]);
  });

  it("leaves the composer alone when the message already started sending", async () => {
    const queue = await queueHolding(queued, { refuse: "already_dispatching" });

    await editQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.restored).toEqual([]);
    expect(queue.alreadySendingCount()).toBe(1);
  });
});

describe("cancelQueuedMessage", () => {
  it("withdraws the message without touching the composer", async () => {
    const queue = await queueHolding(queued);

    await cancelQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.model.getSnapshot().items).toEqual([]);
    expect(queue.restored).toEqual([]);
    expect(queue.alreadySendingCount()).toBe(0);
  });

  it("says so when the message already started sending", async () => {
    const queue = await queueHolding(queued, { refuse: "already_dispatching" });

    await cancelQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.alreadySendingCount()).toBe(1);
  });
});

describe("sendQueuedMessageNow", () => {
  it.each([
    ["steer", "a:steer"],
    ["interrupt", "a:interrupt"],
    ["queue", "a:steer"],
  ] as const)("with the %s send behavior promotes as %s", async (sendBehavior, expected) => {
    const queue = await queueHolding(queued);

    await sendQueuedMessageNow({ model: queue.model, messageId: "a", sendBehavior });

    expect(queue.promoted()).toEqual([expected]);
  });

  it("notifies onMessageSent once when the promoted row lands in the live stream", async () => {
    const daemon = await startAgentQueueDaemon();
    daemons.push(daemon);
    await daemon.publish("agent", { held: true, items: [{ ...queued, held: true }] });
    daemon.setPromoteDispatchedIds(["a"]);
    const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
    model.subscribe(() => {});
    await daemon.settle();

    let triggerDelivered: (() => void) | null = null;
    let unsubscribed = false;
    let sentCalls = 0;

    daemon.holdCommands();
    const pending = sendQueuedMessageNow({
      model,
      messageId: "a",
      sendBehavior: "queue",
      subscribeDelivered: (onDelivered) => {
        triggerDelivered = onDelivered;
        return () => {
          unsubscribed = true;
        };
      },
      onMessageSent: () => {
        sentCalls += 1;
      },
    });

    // Does not scroll early on click; scrolls on the exact commit the prompt lands.
    expect(sentCalls).toBe(0);
    triggerDelivered!();
    expect(sentCalls).toBe(1);

    daemon.releaseCommands();
    await pending;
    expect(sentCalls).toBe(1);
    expect(unsubscribed).toBe(true);
  });

  it("does not notify onMessageSent for a pending promotion until the row lands in the live stream", async () => {
    const daemon = await startAgentQueueDaemon();
    daemons.push(daemon);
    await daemon.publish("agent", { held: false, items: [queued] });
    daemon.setPromotePending(true);
    const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
    model.subscribe(() => {});
    await daemon.settle();

    let triggerDelivered: (() => void) | null = null;
    let sentCalls = 0;
    let finished = false;
    const pending = sendQueuedMessageNow({
      model,
      messageId: "a",
      sendBehavior: "steer",
      subscribeDelivered: (onDelivered) => {
        triggerDelivered = onDelivered;
        return () => {};
      },
      onMessageSent: () => {
        sentCalls += 1;
      },
    }).then(() => (finished = true));

    // The host accepted the promotion (pending) but nothing has landed yet, so the
    // message is not sent and the action is still waiting on the queue stream.
    await daemon.settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      daemon.commands().map((command) => `${command.messageId}:${command.activeTurnBehavior}`),
    ).toEqual(["a:steer"]);
    expect(sentCalls).toBe(0);
    expect(finished).toBe(false);

    triggerDelivered!();
    await pending;
    expect(sentCalls).toBe(1);
    expect(finished).toBe(true);
  });

  it("does not notify onMessageSent when promotion is refused or stopped before admission (empty dispatchedIds)", async () => {
    const daemon = await startAgentQueueDaemon();
    daemons.push(daemon);
    await daemon.publish("agent", { held: true, items: [{ ...queued, held: true }] });
    const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
    model.subscribe(() => {});
    await daemon.settle();

    let sentCalls = 0;
    daemon.setPromoteDispatchedIds([]);
    await sendQueuedMessageNow({
      model,
      messageId: "a",
      sendBehavior: "steer",
      onMessageSent: () => {
        sentCalls += 1;
      },
    });
    expect(sentCalls).toBe(0);
    expect(model.getSnapshot().held).toBe(true);
    expect(model.getSnapshot().items.map((item) => item.id)).toEqual(["a"]);

    daemon.setPromoteDispatchedIds(null);
    daemon.refusePromotions("already_dispatching");
    await sendQueuedMessageNow({
      model,
      messageId: "a",
      sendBehavior: "steer",
      onMessageSent: () => {
        sentCalls += 1;
      },
    });
    expect(sentCalls).toBe(0);
  });
});
