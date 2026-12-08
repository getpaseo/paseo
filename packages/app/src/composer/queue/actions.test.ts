import type { PaseoAgentQueueItem } from "@getpaseo/client";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentQueueModel } from "@/agent-queue/model";
import { startAgentQueueDaemon, type AgentQueueDaemon } from "@/test/agent-queue-daemon";
import {
  cancelQueuedMessage,
  editQueuedMessage,
  selectPromotedDispatchBatch,
  sendQueuedMessageNow,
} from "./actions";
import type { MessageSubmissionWriter } from "@/composer/actions";
import type { ProviderSwitchItem, UserMessageItem } from "@/types/stream";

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

describe("selectPromotedDispatchBatch", () => {
  it("returns the FIFO prefix up to the promoted item and stops at provider switches or slash commands", () => {
    const a: PaseoAgentQueueItem = { ...queued, id: "a", seq: 1, text: "first" };
    const b: PaseoAgentQueueItem = { ...queued, id: "b", seq: 2, text: "second" };
    const slash: PaseoAgentQueueItem = { ...queued, id: "slash", seq: 3, text: "/compact" };
    const sw: PaseoAgentQueueItem = {
      ...queued,
      id: "sw",
      seq: 4,
      text: "switch",
      providerSwitch: { provider: "codex" },
    };

    expect(selectPromotedDispatchBatch([a, b, slash], "b").map((i) => i.id)).toEqual(["a", "b"]);
    expect(selectPromotedDispatchBatch([a, slash, b], "b").map((i) => i.id)).toEqual(["a"]);
    expect(selectPromotedDispatchBatch([slash, b], "b").map((i) => i.id)).toEqual(["slash"]);
    expect(selectPromotedDispatchBatch([sw, a], "a").map((i) => i.id)).toEqual([]);
    expect(selectPromotedDispatchBatch([sw, a], "sw").map((i) => i.id)).toEqual(["sw"]);
    expect(selectPromotedDispatchBatch([a, sw], "sw").map((i) => i.id)).toEqual(["a"]);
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

  it("synchronously hands off optimistic user rows with per-row attachments, notifies onMessageSent, and accepts on success", async () => {
    const daemon = await startAgentQueueDaemon();
    daemons.push(daemon);
    const second: PaseoAgentQueueItem = {
      ...queued,
      id: "b",
      seq: 2,
      text: "text-only follow-up",
      attachments: undefined,
    };
    await daemon.publish("agent", {
      held: true,
      items: [
        { ...queued, held: true },
        { ...second, held: true },
      ],
    });
    const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
    model.subscribe(() => {});
    await daemon.settle();

    const begun: Array<{ message: UserMessageItem; providerSwitch?: ProviderSwitchItem }> = [];
    const accepted: string[] = [];
    const rejected: string[] = [];
    const submission: MessageSubmissionWriter = {
      begin: (_agentId, message, options) => {
        begun.push({ message, providerSwitch: options?.providerSwitch });
      },
      accept: (_agentId, id) => {
        accepted.push(id);
      },
      reject: (_agentId, id) => {
        rejected.push(id);
        return "rejected";
      },
    };
    let sentCalls = 0;

    daemon.holdCommands();
    const pending = sendQueuedMessageNow({
      model,
      agentId: "agent",
      messageId: "b",
      sendBehavior: "queue",
      submission,
      onMessageSent: () => {
        sentCalls += 1;
      },
    });

    // Synchronously before the RPC resolves: queue rows removed, optimistic user rows inserted with
    // per-row image ownership (no leaking onto row b), and onMessageSent called once.
    expect(model.getSnapshot().items).toEqual([]);
    expect(model.getSnapshot().held).toBe(false);
    expect(sentCalls).toBe(1);
    expect(begun).toHaveLength(2);
    expect(begun[0]?.message.clientMessageId).toBe("a");
    expect(begun[0]?.message.images).toHaveLength(1);
    expect(begun[1]?.message.clientMessageId).toBe("b");
    expect(begun[1]?.message.images ?? []).toHaveLength(0);

    daemon.releaseCommands();
    await pending;
    expect(accepted).toEqual(["a", "b"]);
    expect(rejected).toEqual([]);
  });

  it("rolls back both optimistic queue removal and timeline submissions when promotion is refused", async () => {
    const daemon = await startAgentQueueDaemon();
    daemons.push(daemon);
    await daemon.publish("agent", { held: true, items: [{ ...queued, held: true }] });
    daemon.refusePromotions("already_dispatching");
    const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
    model.subscribe(() => {});
    await daemon.settle();

    const rejected: string[] = [];
    const submission: MessageSubmissionWriter = {
      begin: () => {},
      accept: () => {},
      reject: (_agentId, id) => {
        rejected.push(id);
        return "rejected";
      },
    };

    await sendQueuedMessageNow({
      model,
      agentId: "agent",
      messageId: "a",
      sendBehavior: "steer",
      submission,
    });

    expect(rejected).toEqual(["a"]);
    expect(model.getSnapshot().held).toBe(true);
    expect(model.getSnapshot().items.map((item) => item.id)).toEqual(["a"]);
  });

  it("rejects optimistic submissions if the host later returns rows to a held queue after promote", async () => {
    const daemon = await startAgentQueueDaemon();
    daemons.push(daemon);
    await daemon.publish("agent", { held: true, items: [{ ...queued, held: true }] });
    const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
    model.subscribe(() => {});
    await daemon.settle();

    const accepted: string[] = [];
    const rejected: string[] = [];
    const submission: MessageSubmissionWriter = {
      begin: () => {},
      accept: (_agentId, id) => {
        accepted.push(id);
      },
      reject: (_agentId, id) => {
        rejected.push(id);
        return "rejected";
      },
    };

    await sendQueuedMessageNow({
      model,
      agentId: "agent",
      messageId: "a",
      sendBehavior: "steer",
      submission,
    });
    expect(accepted).toEqual(["a"]);
    expect(rejected).toEqual([]);

    // Provider load fails after promote scheduled delivery; host returns the row to the held queue.
    await daemon.publish("agent", { held: true, items: [{ ...queued, held: true }] });
    await daemon.settle();

    expect(rejected).toEqual(["a"]);
    expect(model.getSnapshot().held).toBe(true);
    expect(model.getSnapshot().items.map((item) => item.id)).toEqual(["a"]);
  });

  it("rejects only the trailing optimistic row when the host dispatches an earlier subgroup first", async () => {
    const daemon = await startAgentQueueDaemon();
    daemons.push(daemon);
    const second: PaseoAgentQueueItem = {
      ...queued,
      id: "b",
      seq: 2,
      text: "second with conflicting session mode on host",
      attachments: undefined,
    };
    await daemon.publish("agent", {
      held: true,
      items: [
        { ...queued, held: true },
        { ...second, held: true },
      ],
    });
    const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
    model.subscribe(() => {});
    await daemon.settle();

    const rejected: string[] = [];
    const submission: MessageSubmissionWriter = {
      begin: () => {},
      accept: () => {},
      reject: (_agentId, id) => {
        rejected.push(id);
        return "rejected";
      },
    };

    await sendQueuedMessageNow({
      model,
      agentId: "agent",
      messageId: "b",
      sendBehavior: "steer",
      submission,
    });
    expect(rejected).toEqual([]);

    // Host dispatches row a first and leaves row b queued (e.g. server-side sessionMode boundary).
    await daemon.publish("agent", {
      held: false,
      items: [
        { ...queued, state: "dispatching", held: false },
        { ...second, state: "queued", held: false },
      ],
    });
    await daemon.settle();

    expect(rejected).toEqual(["b"]);
  });
});
