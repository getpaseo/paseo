import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { MessageReceipts, fingerprintRequest } from "../../message-receipts/index.js";
import { AgentTurnStartRejectedError } from "../agent-prompt.js";
import type { AgentPromptInput, AgentTimelineItem } from "../agent-sdk-types.js";
import {
  createAgentMessageDelivery,
  createJsonAgentMessageQueueStore,
  MAX_AGENT_QUEUE_DEPTH,
  projectAgentMessages,
  type AgentMessageDelivery,
  type AgentMessageQueueStore,
} from "./index.js";

const peer = { kind: "agent-message" as const, agentId: "worker" };

async function createHome(): Promise<string> {
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-queue-durability-"));
  onTestFinished(() => rm(paseoHome, { recursive: true, force: true }));
  return paseoHome;
}

interface DaemonOptions {
  running?: boolean;
  awaitStart?: (recipientId: string, started: Promise<void>) => Promise<void>;
  wasDelivered?: (message: {
    recipientId: string;
    id: string;
    fingerprint?: string;
  }) => Promise<boolean>;
  onDelivered?: (message: {
    recipientId: string;
    id: string;
    fingerprint?: string;
  }) => Promise<void>;
  /** The provider takes the prompt and the daemon dies before hearing back. */
  neverAnswers?: boolean;
  refuseStart?: () => boolean;
  history?: Record<string, AgentTimelineItem[]>;
  status?: Record<string, "active" | "archived" | "deleted">;
}

/** The real store, with a way to wait until every write the delivery asked for has finished. */
function trackWrites(store: AgentMessageQueueStore) {
  let started = 0;
  const inFlight = new Set<Promise<unknown>>();
  const tracked = new Proxy(store, {
    get: (target, name: keyof AgentMessageQueueStore) => {
      const operation = target[name] as (...args: unknown[]) => Promise<unknown>;
      return (...args: unknown[]) => {
        const result = operation.apply(target, args);
        started++;
        inFlight.add(result);
        void result.finally(() => inFlight.delete(result)).catch(() => undefined);
        return result;
      };
    },
  });
  /** Done once nothing is in flight and nothing new started for a few turns of the event loop. */
  async function settle(): Promise<void> {
    for (let quiet = 0, seen = started; quiet < 5; ) {
      await Promise.allSettled(inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      quiet = inFlight.size === 0 && seen === started ? quiet + 1 : 0;
      seen = started;
    }
  }
  return { store: tracked, settle };
}

/** One daemon process over the queue files in `paseoHome`. Open another to restart it. */
function openDaemon(paseoHome: string, options: DaemonOptions = {}) {
  const { store, settle } = trackWrites(createJsonAgentMessageQueueStore(paseoHome));
  const sent: Array<{ ids: readonly string[]; behavior: string; prompt: AgentPromptInput }> = [];
  const withdrawn: string[] = [];
  const errors: unknown[] = [];
  const timers = new Set<() => void>();
  const settleListeners = new Set<(recipientId: string) => void>();
  const stopListeners = new Set<(recipientId: string) => void>();
  let running = options.running ?? false;
  const delivery = createAgentMessageDelivery({
    store,
    paseoHome,
    schedule: (_delayMs, callback) => {
      timers.add(callback);
      return () => timers.delete(callback);
    },
    isRunning: () => running,
    subscribe: (listener) => {
      settleListeners.add(listener);
      return () => settleListeners.delete(listener);
    },
    onStop: (listener) => {
      stopListeners.add(listener);
      return () => stopListeners.delete(listener);
    },
    recipientStatus: async (recipientId) => options.status?.[recipientId] ?? "active",
    awaitStart: options.awaitStart,
    onDelivered: options.onDelivered,
    wasDelivered: options.wasDelivered,
    readHistory: async (recipientId) => options.history?.[recipientId] ?? [],
    dispatch: async (request) => {
      if (!request.admit()) throw new Error("The prompt was not admitted");
      if (options.refuseStart?.()) throw new AgentTurnStartRejectedError("no turn");
      sent.push({
        ids: request.messageIds,
        behavior: request.activeTurnBehavior,
        prompt: request.prompt,
      });
      if (options.neverAnswers) await new Promise<never>(() => {});
      running = true;
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  delivery.onWithdrawn(({ id }) => {
    withdrawn.push(id);
  });
  return {
    delivery,
    store,
    errors,
    sent,
    withdrawn,
    settle,
    ids: () => sent.map((dispatch) => dispatch.ids),
    saved: async (recipientId: string) =>
      (await store.listByRecipient(recipientId)).map(({ id, state, held }) => ({
        id,
        state,
        held,
      })),
    /** Every scheduled quiet window and retry comes due. */
    async tick() {
      const due = Array.from(timers);
      timers.clear();
      for (const callback of due) callback();
      await settle();
    },
    async stop() {
      for (const listener of stopListeners) listener("parent");
      running = false;
      await settle();
    },
    async endTurn() {
      running = false;
      for (const listener of settleListeners) listener("parent");
      await settle();
    },
  };
}

function queue(
  delivery: AgentMessageDelivery,
  messageId: string,
  extra: Partial<Parameters<AgentMessageDelivery["enqueue"]>[0]> = {},
) {
  return delivery.enqueue({
    recipientId: "parent",
    messageId,
    source: peer,
    text: messageId,
    ...extra,
  });
}

test("admission refuses an empty message and a full queue, and saves neither", async () => {
  const daemon = openDaemon(await createHome(), { running: true });
  await expect(queue(daemon.delivery, "empty", { text: "  " })).rejects.toThrow("empty");
  expect(await daemon.saved("parent")).toEqual([]);

  for (let index = 0; index < MAX_AGENT_QUEUE_DEPTH; index++)
    await queue(daemon.delivery, `m${index}`);
  await expect(queue(daemon.delivery, "overflow")).rejects.toThrow(
    `already has ${MAX_AGENT_QUEUE_DEPTH} queued messages`,
  );
  expect(await daemon.saved("parent")).toHaveLength(MAX_AGENT_QUEUE_DEPTH);
  await daemon.delivery.close();
});

test("a retried admission is the same message, and a reused id for another request is refused", async () => {
  const home = await createHome();
  const first = openDaemon(home, { running: true });
  await queue(first.delivery, "report", { fingerprint: "a" });
  await queue(first.delivery, "report", { fingerprint: "a" });
  await expect(queue(first.delivery, "report", { fingerprint: "b" })).rejects.toThrow(
    "agent_request_key_conflict",
  );
  await first.delivery.close();

  const second = openDaemon(home, { running: true });
  await second.delivery.start();
  await queue(second.delivery, "report", { fingerprint: "a" });
  await expect(queue(second.delivery, "report", { fingerprint: "b" })).rejects.toThrow(
    "agent_request_key_conflict",
  );
  expect(await second.saved("parent")).toMatchObject([{ id: "report" }]);
  await second.endTurn();
  expect(second.ids()).toEqual([["report"]]);
  await second.delivery.close();
});

test("a dispatch the crash interrupted is removed if the history shows it, and sent again if not", async () => {
  const home = await createHome();
  const crashed = openDaemon(home, { neverAnswers: true });
  await queue(crashed.delivery, "seen", { recipientId: "received", activeTurnBehavior: "steer" });
  await queue(crashed.delivery, "unseen", { recipientId: "lost", activeTurnBehavior: "steer" });
  await crashed.settle();
  expect(await crashed.saved("received")).toMatchObject([{ id: "seen", state: "dispatching" }]);
  expect(await crashed.saved("lost")).toMatchObject([{ id: "unseen", state: "dispatching" }]);

  const received = crashed.sent.find((dispatch) => dispatch.ids[0] === "seen")!;
  const restarted = openDaemon(home, {
    history: {
      received: projectAgentMessages({ type: "user_message", text: String(received.prompt) }),
    },
  });
  await restarted.delivery.start();
  await restarted.settle();
  await restarted.tick();

  expect(restarted.ids()).toEqual([["unseen"]]);
  expect(await restarted.saved("received")).toEqual([]);
  expect(await restarted.saved("lost")).toEqual([]);
  await restarted.delivery.close();
});

test("a person's lone prompt counts as received when the history ends with its exact text", async () => {
  const home = await createHome();
  const crashed = openDaemon(home, { neverAnswers: true });
  await queue(crashed.delivery, "decision", { source: undefined, text: "Approve D4" });
  await crashed.settle();

  const restarted = openDaemon(home, {
    history: { parent: [{ type: "user_message", text: "Approve D4" }] },
  });
  await restarted.delivery.start();
  await restarted.settle();
  await restarted.tick();

  expect(restarted.ids()).toEqual([]);
  expect(await restarted.saved("parent")).toEqual([]);
  await restarted.delivery.close();
});

test("a queued message survives a restart and waits for the recipient's restart resume", async () => {
  const home = await createHome();
  const first = openDaemon(home, { running: true });
  await queue(first.delivery, "report");
  await first.delivery.close();

  const second = openDaemon(home);
  let resumed!: () => void;
  const resume = new Promise<void>((resolve) => {
    resumed = resolve;
  });
  await second.delivery.start({ waitForResume: () => resume });
  await second.tick();
  await second.endTurn();
  expect(second.ids()).toEqual([]);
  expect(second.delivery.hasPending("parent")).toBe(true);

  resumed();
  await second.settle();
  expect(second.ids()).toEqual([["report"]]);
  expect(await second.saved("parent")).toEqual([]);
  await second.delivery.close();
});

test("Stop holds the queue across a restart until it is promoted", async () => {
  const home = await createHome();
  const first = openDaemon(home, { running: true });
  await queue(first.delivery, "one");
  await queue(first.delivery, "two", { activeTurnBehavior: "queue" });
  await first.stop();
  await first.delivery.close();
  expect(await first.saved("parent")).toEqual([
    { id: "one", state: "queued", held: true },
    { id: "two", state: "queued", held: true },
  ]);

  const second = openDaemon(home);
  await second.delivery.start();
  await second.tick();
  await second.endTurn();
  expect(second.ids()).toEqual([]);
  expect(await second.delivery.list("parent")).toMatchObject({
    held: true,
    items: [{ id: "one" }, { id: "two" }],
  });

  await expect(second.delivery.promote("parent", "two", "steer")).resolves.toBe("promoted");
  await second.settle();
  expect(second.sent).toMatchObject([{ ids: ["one", "two"], behavior: "steer" }]);
  await second.delivery.close();
});

test("a prompt sent after a restart carries the held messages", async () => {
  const home = await createHome();
  const first = openDaemon(home, { running: true });
  await queue(first.delivery, "held");
  await first.stop();
  await first.delivery.close();

  const second = openDaemon(home);
  await second.delivery.start();
  let prompt: AgentPromptInput = "";
  await second.delivery.sendDirect(
    { recipientId: "parent", prompt: "continue", messageId: "next" },
    async (joined) => {
      prompt = joined.prompt;
      return { disposition: "turn_started" as const, started: Promise.resolve() };
    },
  );
  await second.settle();
  expect(String(prompt)).toContain('message-id="held"');
  expect(await second.saved("parent")).toEqual([]);
  await second.delivery.close();
});

test("promoting releases the message and everything admitted before it, and nothing after", async () => {
  const daemon = openDaemon(await createHome(), { running: true });
  await queue(daemon.delivery, "one");
  await queue(daemon.delivery, "two");
  await queue(daemon.delivery, "three");

  await expect(daemon.delivery.promote("parent", "two", "interrupt")).resolves.toBe("promoted");
  await daemon.settle();

  expect(daemon.sent).toMatchObject([{ ids: ["one", "two"], behavior: "interrupt" }]);
  expect(await daemon.saved("parent")).toMatchObject([{ id: "three", state: "queued" }]);
  await expect(daemon.delivery.promote("parent", "one", "steer")).resolves.toBe("not_found");
  await daemon.delivery.close();
});

test("a withdrawn message is never sent, in this daemon or after a restart", async () => {
  const home = await createHome();
  const first = openDaemon(home, { running: true });
  const live = await queue(first.delivery, "live");
  await queue(first.delivery, "restored");
  await queue(first.delivery, "kept");
  const changes: string[] = [];
  first.delivery.onChange((recipientId) => changes.push(recipientId));

  await expect(first.delivery.withdraw("parent", "live")).resolves.toMatchObject({
    status: "withdrawn",
  });
  await expect(live.dispatched).rejects.toMatchObject({ name: "AbortError" });
  expect(first.withdrawn).toEqual(["live"]);
  expect(changes).toContain("parent");
  await first.delivery.close();

  const second = openDaemon(home, { running: true });
  await second.delivery.start();
  await expect(second.delivery.withdraw("parent", "restored")).resolves.toMatchObject({
    status: "withdrawn",
  });
  expect(second.withdrawn).toEqual(["restored"]);
  await second.endTurn();
  expect(second.ids()).toEqual([["kept"]]);
  await second.delivery.close();
});

test("a message the provider is receiving can no longer be withdrawn or promoted", async () => {
  const daemon = openDaemon(await createHome(), { neverAnswers: true });
  await queue(daemon.delivery, "going", { activeTurnBehavior: "steer" });
  await daemon.settle();

  await expect(daemon.delivery.withdraw("parent", "going")).resolves.toEqual({
    status: "already_dispatching",
  });
  await expect(daemon.delivery.promote("parent", "going", "interrupt")).resolves.toBe(
    "already_dispatching",
  );
  expect(daemon.withdrawn).toEqual([]);
});

test("clearing a recipient drops its queue and rejects whoever is waiting on it", async () => {
  const daemon = openDaemon(await createHome(), { running: true });
  const receipt = await queue(daemon.delivery, "report");
  await queue(daemon.delivery, "other", { recipientId: "sibling" });

  await daemon.delivery.clearRecipient("parent");

  await expect(receipt.dispatched).rejects.toMatchObject({ name: "AbortError" });
  expect(daemon.withdrawn).toEqual(["report"]);
  expect(daemon.delivery.hasPending("parent")).toBe(false);
  expect(await daemon.saved("parent")).toEqual([]);
  expect(await daemon.saved("sibling")).toMatchObject([{ id: "other" }]);
  await daemon.delivery.close();
});

test("startup drops what a deleted agent, or an archived one it may not reopen, had queued", async () => {
  const home = await createHome();
  const first = openDaemon(home, { running: true });
  await queue(first.delivery, "gone", { recipientId: "deleted" });
  await queue(first.delivery, "silent", { recipientId: "archived", unarchive: false });
  await queue(first.delivery, "reopens", { recipientId: "archived" });
  await first.delivery.close();

  const second = openDaemon(home, {
    running: true,
    status: { deleted: "deleted", archived: "archived" },
  });
  await second.delivery.start();

  expect(second.withdrawn.sort()).toEqual(["gone", "silent"]);
  expect(await second.saved("deleted")).toEqual([]);
  expect(await second.saved("archived")).toMatchObject([{ id: "reopens" }]);
  await second.delivery.close();
});

test("a provider that refuses to start the turn leaves the queue held, not retried", async () => {
  let refuse = true;
  const daemon = openDaemon(await createHome(), { refuseStart: () => refuse });
  const receipt = await queue(daemon.delivery, "report", { activeTurnBehavior: "steer" });
  await daemon.settle();
  await daemon.tick();
  await daemon.endTurn();

  expect(await daemon.saved("parent")).toEqual([{ id: "report", state: "queued", held: true }]);
  expect(daemon.errors).toHaveLength(1);
  // A caller waiting for the recipient is not left waiting for a held message.
  await daemon.delivery.waitForDispatch("parent", new AbortController().signal);

  refuse = false;
  await daemon.delivery.promote("parent", "report", "steer");
  await expect(receipt.dispatched).resolves.toBe("turn_started");
  await daemon.delivery.close();
});

test("a message that cannot be read is dropped instead of blocking the ones behind it", async () => {
  const daemon = openDaemon(await createHome(), { running: true });
  const broken = await queue(daemon.delivery, "broken", {
    attachments: [
      {
        type: "uploaded_file",
        role: "image",
        id: "upload_missing",
        fileName: "missing.png",
        mimeType: "image/png",
        size: 1,
        path: "/nowhere/missing.png",
      },
    ],
  });
  await queue(daemon.delivery, "fine");

  await daemon.endTurn();
  await daemon.tick();

  await expect(broken.dispatched).rejects.toThrow("Uploaded image");
  expect(daemon.ids()).toEqual([["fine"]]);
  expect(await daemon.saved("parent")).toEqual([]);
  await daemon.delivery.close();
});

test("a finish receipt persists before retirement and prevents replay after queue removal", async () => {
  const home = await createHome();
  const messageId = "finish-receipt";
  const request = { recipientId: "parent", messageId, text: "Finished the assignment" };
  const receipts = new MessageReceipts(join(home, "receipts"));
  let failures = 1;
  const first = openDaemon(home, {
    onDelivered: async ({ recipientId, id, fingerprint }) => {
      if (failures-- > 0) throw new Error("Receipt storage is temporarily unavailable");
      await receipts.complete({ agentId: recipientId, messageId: id, fingerprint: fingerprint! });
    },
  });
  const receipt = await first.delivery.enqueue({
    ...request,
    source: peer,
    fingerprint: fingerprintRequest(request),
  });
  await first.tick();
  expect(first.ids()).toEqual([[messageId]]);
  expect(await first.saved("parent")).toEqual([
    { id: messageId, state: "dispatching", held: false },
  ]);
  await first.tick();
  await receipt.dispatched;
  expect(first.ids()).toEqual([[messageId]]);
  expect(await first.saved("parent")).toEqual([]);
  await first.delivery.close();

  const restarted = new MessageReceipts(join(home, "receipts"));
  let admitted = false;
  await restarted.accept({
    agentId: "parent",
    messageId,
    request,
    admit: async () => {
      admitted = true;
    },
  });
  expect(admitted).toBe(false);
});

test("startup never resends a dispatching callback with a committed delivery receipt", async () => {
  const home = await createHome();
  const messageId = "already-consumed";
  const recipientId = "parent";
  const fingerprint = "finish";
  const first = openDaemon(home, { neverAnswers: true });
  await queue(first.delivery, messageId, { recipientId, fingerprint });
  await first.tick();
  expect(first.ids()).toEqual([[messageId]]);
  expect(await first.saved(recipientId)).toMatchObject([{ id: messageId, state: "dispatching" }]);

  const receipts = new MessageReceipts(join(home, "receipts"));
  await receipts.complete({ agentId: recipientId, messageId, fingerprint });
  const second = openDaemon(home, {
    wasDelivered: (message) =>
      receipts.wasDelivered({
        agentId: message.recipientId,
        messageId: message.id,
        fingerprint: message.fingerprint!,
      }),
  });
  await second.delivery.start();
  await second.tick();
  expect(second.ids()).toEqual([]);
  expect(await second.saved(recipientId)).toEqual([]);
  await second.delivery.close();
});

test("a timed-out direct start retains its queue riders until actual admission", async () => {
  const home = await createHome();
  const daemon = openDaemon(home, {
    running: true,
    awaitStart: async () => {
      throw new DOMException("Start wait expired", "AbortError");
    },
  });
  const rider = await queue(daemon.delivery, "rider");
  let admit!: () => void;
  const started = new Promise<void>((resolve) => {
    admit = resolve;
  });
  await daemon.delivery.sendDirect({ recipientId: "parent", prompt: "Continue" }, async () => ({
    disposition: "turn_started" as const,
    started,
  }));
  await daemon.settle();
  expect(await daemon.saved("parent")).toMatchObject([{ id: "rider", state: "dispatching" }]);
  await daemon.tick();
  expect(daemon.ids()).toEqual([]);
  admit();
  await rider.dispatched;
  await daemon.settle();
  expect(await daemon.saved("parent")).toEqual([]);
  await daemon.delivery.close();
});

test("a withdrawn finish notice stays withdrawn across restart and replay", async () => {
  const home = await createHome();
  const notice = {
    recipientId: "parent",
    messageId: "withdrawn-notice",
    text: "Finished",
    source: { kind: "agent-notification" as const, agentId: "worker", event: "finished" as const },
    fingerprint: "notice-fingerprint",
  };
  const first = openDaemon(home, { running: true });
  const queued = await first.delivery.enqueue(notice);
  await expect(first.delivery.withdraw("parent", notice.messageId)).resolves.toMatchObject({
    status: "withdrawn",
  });
  await expect(queued.dispatched).rejects.toMatchObject({ name: "AbortError" });
  await first.delivery.close();

  const second = openDaemon(home);
  await second.delivery.start();
  const replay = await second.delivery.enqueue(notice);
  await expect(replay.dispatched).rejects.toMatchObject({ name: "AbortError" });
  await second.tick();
  expect(second.ids()).toEqual([]);
  expect(await second.saved("parent")).toEqual([]);
  await second.delivery.close();
});
