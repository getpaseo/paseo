import { AgentTurnBusyError, AgentTurnChangedError } from "../agent-prompt.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { writeUploadedImage } from "../../file-upload/index.js";
import { openDaemonDatabase } from "../../database/index.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
  createSqliteAgentMessageQueueStore,
  parseAgentMessages,
  type AgentMessageQueueStore,
} from "./index.js";
import type { AgentPromptInput } from "../agent-sdk-types.js";

function createClock() {
  let now = 0;
  const jobs = new Map<() => void, number>();
  return {
    schedule(delayMs: number, callback: () => void) {
      jobs.set(callback, now + delayMs);
      return () => {
        jobs.delete(callback);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const [callback, deadline] of jobs) {
        if (deadline > now) continue;
        jobs.delete(callback);
        callback();
      }
    },
  };
}

test("a queued child report and completion reach the recipient in one prompt after two quiet seconds", async () => {
  const clock = createClock();
  const sent: Array<{ recipientId: string; prompt: AgentPromptInput }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    dispatch: async (batch) => {
      sent.push(batch);
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const receipt = await delivery.enqueue({
    recipientId: "parent",
    messageId: "report",
    text: "Results <ready>",
    source: { kind: "agent-message", agentId: "worker" },
  });
  expect(receipt).toMatchObject({ status: "queued", messageId: "report" });
  expect(sent).toEqual([]);
  clock.advance(1000);
  await delivery.enqueue({
    recipientId: "parent",
    messageId: "finish",
    text: "Worker finished",
    source: { kind: "agent-notification", agentId: "worker", event: "finished" },
  });
  clock.advance(1999);
  expect(sent).toEqual([]);
  clock.advance(1);
  await receipt.dispatched;
  await delivery.close();
  expect(
    sent.map((batch) => ({
      recipientId: batch.recipientId,
      messages: parseAgentMessages(String(batch.prompt)),
    })),
  ).toEqual([
    {
      recipientId: "parent",
      messages: [
        {
          id: "report",
          source: { kind: "agent-message", agentId: "worker" },
          text: "Results <ready>",
        },
        {
          id: "finish",
          source: { kind: "agent-notification", agentId: "worker", event: "finished" },
          text: "Worker finished",
        },
      ],
    },
  ]);
});

test("recipient timers are independent, later messages form another batch, and a closed queue refuses more", async () => {
  const clock = createClock();
  const sent: string[] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    dispatch: async (request) => {
      sent.push(`${request.recipientId}:${request.messageIds.join(",")}`);
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const source = { kind: "agent-message" as const, agentId: "worker" };
  const a = await delivery.enqueue({ recipientId: "a", messageId: "first", source, text: "one" });
  clock.advance(1000);
  const b = await delivery.enqueue({
    recipientId: "b",
    messageId: "independent",
    source,
    text: "two",
  });
  clock.advance(1000);
  await a.dispatched;
  expect(sent).toEqual(["a:first"]);
  const later = await delivery.enqueue({
    recipientId: "a",
    messageId: "later",
    source,
    text: "three",
  });
  clock.advance(1000);
  await b.dispatched;
  expect(sent).toEqual(["a:first", "b:independent"]);
  clock.advance(1000);
  await later.dispatched;
  await delivery.close();
  expect(sent).toEqual(["a:first", "b:independent", "a:later"]);
  await expect(delivery.enqueue({ recipientId: "a", source, text: "closed" })).rejects.toThrow(
    "closed",
  );
});

test("explicit interrupt and conflicting session modes retain ordered dispatch boundaries", async () => {
  const clock = createClock();
  const sent: Array<{
    activeTurnBehavior: string;
    sessionMode?: string;
    messageIds: readonly string[];
  }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    dispatch: async (request) => {
      sent.push(request);
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const source = { kind: "agent-message" as const, agentId: "worker" };
  await delivery.enqueue({
    recipientId: "parent",
    source,
    text: "interrupt",
    messageId: "interrupt",
    activeTurnBehavior: "interrupt",
  });
  const review = await delivery.enqueue({
    recipientId: "parent",
    source,
    text: "review",
    messageId: "review",
    sessionMode: "plan",
  });
  await delivery.enqueue({
    recipientId: "parent",
    source,
    text: "execute",
    messageId: "execute",
    sessionMode: "full-access",
  });
  const finished = await delivery.enqueue({
    recipientId: "parent",
    source: { kind: "agent-notification", agentId: "worker", event: "finished" },
    text: "done",
    messageId: "finished",
  });
  clock.advance(2000);
  await review.dispatched;
  await new Promise((resolve) => setImmediate(resolve));
  clock.advance(2000);
  await finished.dispatched;
  await delivery.close();
  expect(
    sent.map(({ activeTurnBehavior, sessionMode, messageIds }) => ({
      activeTurnBehavior,
      sessionMode,
      messageIds,
    })),
  ).toEqual([
    { activeTurnBehavior: "interrupt", sessionMode: undefined, messageIds: ["interrupt"] },
    { activeTurnBehavior: "steer", sessionMode: "plan", messageIds: ["review"] },
    {
      activeTurnBehavior: "steer",
      sessionMode: "full-access",
      messageIds: ["execute", "finished"],
    },
  ]);
});

test("dispatch failures reject waits before and after flush and do not poison later messages", async () => {
  const clock = createClock();
  const failed = new Error("provider rejected");
  const errors: unknown[] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    dispatch: async (request) => {
      if (request.messageIds.includes("bad")) throw failed;
      return "steered";
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  const message = {
    recipientId: "parent",
    source: { kind: "agent-message" as const, agentId: "worker" },
    text: "report",
  };
  const bad = await delivery.enqueue({ ...message, messageId: "bad" });
  const before = expect(
    delivery.waitForDispatch("parent", new AbortController().signal),
  ).rejects.toBe(failed);
  clock.advance(2000);
  const after = expect(
    delivery.waitForDispatch("parent", new AbortController().signal),
  ).rejects.toBe(failed);
  await Promise.all([before, after, expect(bad.dispatched).rejects.toBe(failed)]);
  const next = await delivery.enqueue({ ...message, messageId: "next" });
  clock.advance(2000);
  await next.dispatched;
  await delivery.close();
  await expect(next.dispatched).resolves.toBe("steered");
  expect(errors).toEqual([failed]);
});

test("canceling a completion wait leaves queued delivery intact", async () => {
  const clock = createClock();
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    dispatch: async () => "steered",
    onError: (error) => {
      throw error;
    },
  });
  const receipt = await delivery.enqueue({
    recipientId: "parent",
    source: { kind: "agent-message", agentId: "worker" },
    text: "report",
  });
  const controller = new AbortController();
  const wait = delivery.waitForDispatch("parent", controller.signal);
  controller.abort();
  await expect(wait).rejects.toMatchObject({ name: "AbortError" });
  clock.advance(2000);
  await expect(receipt.dispatched).resolves.toBe("steered");
  await delivery.close();
});

test("batches retain each sender's attachment context and image order", async () => {
  let prompt: AgentPromptInput = "";
  const clock = createClock();
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-delivery-images-"));
  onTestFinished(() => rm(paseoHome, { recursive: true, force: true }));
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    paseoHome,
    schedule: clock.schedule,
    dispatch: async (request) => {
      prompt = request.prompt;
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const firstImage = { type: "image" as const, data: "Zmlyc3Q=", mimeType: "image/png" };
  const secondImage = { type: "image" as const, data: "c2Vjb25k", mimeType: "image/png" };
  const secondUpload = await writeUploadedImage({ paseoHome, ...secondImage });
  const first = await delivery.enqueue({
    recipientId: "parent",
    messageId: "first",
    source: { kind: "agent-message", agentId: "one" },
    text: "First",
    attachments: [await writeUploadedImage({ paseoHome, ...firstImage })],
  });
  const second = await delivery.enqueue({
    recipientId: "parent",
    messageId: "second",
    source: { kind: "agent-message", agentId: "two" },
    text: "Second",
    attachments: [
      {
        type: "github_issue",
        mimeType: "application/github-issue",
        number: 42,
        title: "Context",
        url: "https://example.com/42",
        body: "Attached",
      },
      secondUpload,
    ],
  });
  clock.advance(2000);
  await Promise.all([first.dispatched, second.dispatched]);
  await delivery.close();
  expect(prompt).toEqual([
    {
      type: "text",
      text: 'First\n\n<paseo-message kind="agent-message" message-id="first" source-agent-id="one" length="5"/>',
    },
    firstImage,
    {
      type: "text",
      text: 'Second\n\nGitHub Issue #42: Context\nhttps://example.com/42\n\nAttached\n\n<paseo-message kind="agent-message" message-id="second" source-agent-id="two" length="66"/>',
    },
    secondImage,
  ]);
  expect(
    parseAgentMessages(
      (prompt as Exclude<AgentPromptInput, string>)
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n"),
    )?.map((message) => message.source?.agentId),
  ).toEqual(["one", "two"]);
});

test("runtime safety sees queued messages until provider dispatch settles", async () => {
  const clock = createClock();
  let release!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    dispatch: async () => {
      await dispatched;
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  expect(delivery.hasPending("parent")).toBe(false);
  const receipt = await delivery.enqueue({
    recipientId: "parent",
    text: "finished",
    source: { kind: "agent-message", agentId: "child" },
  });
  expect(delivery.hasPending("parent")).toBe(true);
  clock.advance(2000);
  expect(delivery.hasPending("parent")).toBe(true);
  release();
  await receipt.dispatched;
  await delivery.close();
  expect(delivery.hasPending("parent")).toBe(false);
});

test("messages wait across quiet windows and batch after the recipient turn ends", async () => {
  const clock = createClock();
  let running = true;
  const sent: Array<readonly string[]> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    dispatch: async (request) => {
      sent.push(request.messageIds);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const source = { kind: "agent-message" as const, agentId: "child" };
  const report = await delivery.enqueue({
    recipientId: "parent",
    messageId: "report",
    source,
    text: "report",
  });
  clock.advance(2000);
  await Promise.resolve();
  expect(sent).toEqual([]);
  clock.advance(13000);
  const finish = await delivery.enqueue({
    recipientId: "parent",
    messageId: "finish",
    source: { kind: "agent-notification", agentId: "child", event: "finished" },
    text: "finished",
    activeTurnBehavior: "queue",
  });
  clock.advance(2000);
  await Promise.resolve();
  expect(sent).toEqual([]);
  running = false;
  clock.advance(2000);
  await Promise.all([report.dispatched, finish.dispatched]);
  expect(sent).toEqual([["report", "finish"]]);
  await delivery.close();
});

test("a turn starting during dispatch preparation keeps receipts queued and joins later arrivals", async () => {
  const clock = createClock();
  let busy = true;
  const sent: Array<readonly string[]> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    dispatch: async (request) => {
      if (busy) throw new AgentTurnBusyError("concurrent turn");
      sent.push(request.messageIds);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const message = {
    recipientId: "parent",
    source: { kind: "agent-message" as const, agentId: "child" },
    text: "report",
  };
  const first = await delivery.enqueue({ ...message, messageId: "first" });
  clock.advance(2000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(delivery.hasPending("parent")).toBe(true);
  const second = await delivery.enqueue({ ...message, messageId: "second" });
  busy = false;
  clock.advance(2000);
  await Promise.all([first.dispatched, second.dispatched]);
  expect(sent).toEqual([["first", "second"]]);
  await delivery.close();
});

test("an interrupt takes the messages queued before it along in one replacing dispatch", async () => {
  const clock = createClock();
  const sent: Array<{ ids: readonly string[]; behavior: string; idleOnly: boolean }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => true,
    dispatch: async (request) => {
      sent.push({
        ids: request.messageIds,
        behavior: request.activeTurnBehavior,
        idleOnly: request.idleOnly,
      });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const message = {
    recipientId: "parent",
    source: { kind: "agent-message" as const, agentId: "child" },
    text: "report",
  };
  await delivery.enqueue({ ...message, messageId: "wait" });
  const interrupt = await delivery.enqueue({
    ...message,
    messageId: "interrupt",
    activeTurnBehavior: "interrupt",
  });
  // No quiet window: the interrupt releases at admission.
  await interrupt.dispatched;
  expect(sent).toEqual([{ ids: ["wait", "interrupt"], behavior: "interrupt", idleOnly: false }]);
  expect(delivery.hasPending("parent")).toBe(false);
  await delivery.close();
  expect(sent).toHaveLength(1);
});

test("shutdown leaves a batch the recipient turned out to be too busy for in the queue", async () => {
  const clock = createClock();
  const store = createMemoryAgentMessageQueueStore();
  let release!: () => void;
  const preparing = new Promise<void>((resolve) => {
    release = resolve;
  });
  const modes: boolean[] = [];
  const delivery = createAgentMessageDelivery({
    store,
    schedule: clock.schedule,
    dispatch: async (request) => {
      modes.push(request.idleOnly);
      await preparing;
      throw new AgentTurnBusyError("busy");
    },
    onError: (error) => {
      throw error;
    },
  });
  await delivery.enqueue({
    recipientId: "parent",
    messageId: "report",
    text: "report",
    source: { kind: "agent-message", agentId: "child" },
  });
  clock.advance(2000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const closing = delivery.close();
  release();
  await closing;
  expect(modes).toEqual([true]);
  expect(await store.listByRecipient("parent")).toMatchObject([{ id: "report", state: "queued" }]);
});

test("conflicting modes dispatch on separate turn ends without changing the active turn mode", async () => {
  const clock = createClock();
  let busy = false;
  let mode = "initial";
  let wake!: (recipientId: string) => void;
  const sent: Array<{ ids: readonly string[]; mode?: string }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => busy,
    subscribe: (listener) => {
      wake = listener;
      return () => {};
    },
    dispatch: async (request) => {
      // Mode preparation precedes run admission in the real dispatcher.
      mode = request.sessionMode ?? mode;
      if (busy) throw new AgentTurnBusyError("concurrent turn");
      sent.push({ ids: request.messageIds, mode });
      busy = true;
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const message = {
    recipientId: "parent",
    source: { kind: "agent-message" as const, agentId: "child" },
    text: "message",
  };
  const a = await delivery.enqueue({ ...message, messageId: "A", sessionMode: "plan" });
  const b = await delivery.enqueue({ ...message, messageId: "B", sessionMode: "default" });
  clock.advance(2000);
  await a.dispatched;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(mode).toBe("plan");
  expect(sent).toEqual([{ ids: ["A"], mode: "plan" }]);
  busy = false;
  wake("parent");
  await b.dispatched;
  expect(mode).toBe("default");
  expect(sent).toEqual([
    { ids: ["A"], mode: "plan" },
    { ids: ["B"], mode: "default" },
  ]);
  await delivery.close();
});

test("each interrupt releases at admission and keeps its own mode choice", async () => {
  const clock = createClock();
  const sent: Array<{ ids: readonly string[]; mode?: string }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => true,
    dispatch: async (request) => {
      sent.push({ ids: request.messageIds, mode: request.sessionMode });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const message = {
    recipientId: "parent",
    source: { kind: "agent-message" as const, agentId: "child" },
    text: "message",
    activeTurnBehavior: "interrupt" as const,
  };
  await (
    await delivery.enqueue({ ...message, messageId: "A", sessionMode: "plan" })
  ).dispatched;
  await (
    await delivery.enqueue({ ...message, messageId: "B", sessionMode: "default" })
  ).dispatched;

  // Sent back to back, the second still goes after the first, as its own prompt.
  const c = await delivery.enqueue({ ...message, messageId: "C", sessionMode: "plan" });
  const d = await delivery.enqueue({ ...message, messageId: "D", sessionMode: "default" });
  await Promise.all([c.dispatched, d.dispatched]);

  expect(sent).toEqual([
    { ids: ["A"], mode: "plan" },
    { ids: ["B"], mode: "default" },
    { ids: ["C"], mode: "plan" },
    { ids: ["D"], mode: "default" },
  ]);
  await delivery.close();
});

test("a settled-turn event releases a ready batch without waiting for the next timer sample", async () => {
  const clock = createClock();
  let running = true;
  let settled: (id: string) => void = () => {};
  let subscribed = true;
  const sent: string[] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      settled = listener;
      return () => {
        subscribed = false;
      };
    },
    dispatch: async (request) => {
      sent.push(request.recipientId);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  await delivery.enqueue({
    recipientId: "parent",
    text: "report",
    source: { kind: "agent-message", agentId: "child" },
  });
  clock.advance(2000);
  expect(sent).toEqual([]);
  running = false;
  settled("parent");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sent).toEqual(["parent"]);
  running = true;
  await delivery.close();
  expect(subscribed).toBe(false);
});

test.each([false, true])(
  "completion waits report permission checkpoints without draining messages (initial: %s)",
  async (initial) => {
    const clock = createClock();
    let permission = initial;
    let changed: (id: string) => void = () => {};
    let reported = false;
    let sent = 0;
    const delivery = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      schedule: clock.schedule,
      isRunning: () => true,
      hasPendingPermission: () => permission,
      subscribe: (listener) => {
        changed = listener;
        return () => {};
      },
      dispatch: async () => {
        sent++;
        return "turn_started";
      },
      onError: (error) => {
        throw error;
      },
    });
    await delivery.enqueue({
      recipientId: "child",
      text: "follow up",
      source: { kind: "agent-message", agentId: "parent" },
    });
    const wait = delivery.waitForDispatch("child", new AbortController().signal).then(() => {
      reported = true;
      return undefined;
    });
    permission = true;
    changed("child");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reported).toBe(true);
    expect(sent).toBe(0);
    expect(delivery.hasPending("child")).toBe(true);
    await wait;
    await delivery.close();
  },
);

test("a busy admission retry stays ready for the next settled-turn event", async () => {
  const clock = createClock();
  let running = false;
  let raced = true;
  let notify: (id: string) => void = () => {};
  const sent: string[] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      notify = listener;
      return () => {};
    },
    dispatch: async (request) => {
      if (raced) {
        running = true;
        throw new AgentTurnBusyError("next turn started");
      }
      sent.push(request.recipientId);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  await delivery.enqueue({
    recipientId: "parent",
    text: "report",
    source: { kind: "agent-message", agentId: "child" },
  });
  clock.advance(2000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  raced = false;
  running = false;
  notify("parent");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sent).toEqual(["parent"]);
  await delivery.close();
});

test("out-of-band acceptance owns callbacks and receipts; a failed attempt does not block waiting messages", async () => {
  const clock = createClock();
  let running = true;
  let wake!: (recipientId: string) => void;
  const callbacks: string[] = [];
  const sent: string[] = [];
  const errors: unknown[] = [];
  const failure = new Error("recipient could not load");
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      wake = listener;
      return () => {};
    },
    tryRunOutOfBand: async (request, onAccepted) => {
      const text = parseAgentMessages(String(request.prompt))[0]!.text;
      if (text === "failure") throw failure;
      if (text !== "/handled") return false;
      onAccepted();
      callbacks.push("command ran");
      return true;
    },
    dispatch: async (request) => {
      sent.push(...parseAgentMessages(String(request.prompt)).map((message) => message.text));
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  const message = {
    recipientId: "parent",
    source: { kind: "agent-message" as const, agentId: "child" },
  };
  const ordinary = await delivery.enqueue({
    ...message,
    text: "ordinary",
    beforeDispatch: () => {
      callbacks.push("ordinary");
    },
  });
  const failed = await delivery.enqueue({
    ...message,
    text: "failure",
    beforeDispatch: () => {
      callbacks.push("failure");
    },
  });
  const command = await delivery.enqueue({
    ...message,
    text: "/handled",
    beforeDispatch: () => {
      callbacks.push("command accepted");
    },
    onDispatch: (disposition) => {
      callbacks.push(disposition);
    },
  });
  clock.advance(2000);
  await expect(failed.dispatched).rejects.toBe(failure);
  await expect(command.dispatched).resolves.toBe("out_of_band");
  expect(errors).toEqual([failure]);
  expect(callbacks).toEqual(["command accepted", "command ran", "out_of_band"]);
  expect(sent).toEqual([]);
  running = false;
  wake("parent");
  await ordinary.dispatched;
  expect(callbacks.at(-1)).toBe("ordinary");
  expect(sent).toEqual(["ordinary"]);
  await delivery.close();
});

test("shutdown waits for an in-flight out-of-band attempt and keeps its unhandled message", async () => {
  const clock = createClock();
  let release!: () => void;
  let attempted!: () => void;
  const started = new Promise<void>((resolve) => {
    attempted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = createMemoryAgentMessageQueueStore();
  const dispatched: boolean[] = [];
  const delivery = createAgentMessageDelivery({
    store,
    schedule: clock.schedule,
    isRunning: () => true,
    tryRunOutOfBand: async () => {
      attempted();
      await gate;
      return false;
    },
    dispatch: async (request) => {
      dispatched.push(request.idleOnly);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  await delivery.enqueue({
    recipientId: "parent",
    messageId: "ordinary",
    text: "ordinary",
    source: { kind: "agent-message", agentId: "child" },
  });
  clock.advance(2000);
  await started;
  const closing = delivery.close();
  release();
  await closing;
  expect(dispatched).toEqual([]);
  expect(await store.listByRecipient("parent")).toMatchObject([
    { id: "ordinary", state: "queued" },
  ]);
});

test("a declined out-of-band message is offered once across running-turn retries", async () => {
  const clock = createClock();
  let running = true;
  let accepts = false;
  let offers = 0;
  let dispatched = 0;
  let wake!: (recipientId: string) => void;
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      wake = listener;
      return () => {};
    },
    tryRunOutOfBand: async (_request, onAccepted) => {
      offers++;
      if (accepts) onAccepted();
      return accepts;
    },
    dispatch: async () => {
      dispatched++;
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const receipt = await delivery.enqueue({
    recipientId: "parent",
    text: "message",
    source: { kind: "agent-message", agentId: "child" },
  });
  clock.advance(2000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(offers).toBe(1);
  // A later provider state change does not reinterpret a declined message.
  accepts = true;
  for (let retry = 0; retry < 3; retry++) {
    clock.advance(2000);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(offers).toBe(1);
  expect(dispatched).toBe(0);
  running = false;
  wake("parent");
  await receipt.dispatched;
  expect(dispatched).toBe(1);
  await delivery.close();
});

test("a command with an explicit mode waits for turn end without an out-of-band offer", async () => {
  const clock = createClock();
  let running = true;
  let offers = 0;
  let wake!: (recipientId: string) => void;
  const dispatched: Array<{ prompt: AgentPromptInput; sessionMode?: string }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      wake = listener;
      return () => {};
    },
    tryRunOutOfBand: async (_request, onAccepted) => {
      offers++;
      onAccepted();
      return true;
    },
    dispatch: async (request) => {
      dispatched.push(request);
      return "out_of_band";
    },
    onError: (error) => {
      throw error;
    },
  });
  const receipt = await delivery.enqueue({
    recipientId: "parent",
    text: "/handled",
    sessionMode: "plan",
    source: { kind: "agent-message", agentId: "child" },
  });
  clock.advance(2000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(offers).toBe(0);
  expect(dispatched).toEqual([]);
  running = false;
  wake("parent");
  await receipt.dispatched;
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]!.sessionMode).toBe("plan");
  expect(parseAgentMessages(String(dispatched[0]!.prompt))![0]!.text).toBe("/handled");
  await delivery.close();
});

test.each([false, true])(
  "withdraws during dispatch preparation and retries the peer when busy is %s",
  async (rejectBusy) => {
    const clock = createClock();
    const preparing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const starts: string[][] = [];
    let attempts = 0;
    const delivery = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      schedule: clock.schedule,
      async dispatch(batch) {
        if (++attempts === 1) {
          preparing.resolve();
          await release.promise;
          if (rejectBusy) throw new AgentTurnBusyError("parent already has a turn");
        }
        if (!batch.admit()) {
          throw new Error("batch was withdrawn");
        }
        starts.push(parseAgentMessages(String(batch.prompt))!.map(({ text }) => text));
        return "turn_started";
      },
      onError(error) {
        throw error;
      },
    });
    const peer = await delivery.enqueue({
      recipientId: "parent",
      text: "Child report",
      source: { kind: "agent-message", agentId: "child" },
    });
    const update = await delivery.enqueue({
      recipientId: "parent",
      text: "PR digest",
      source: { kind: "change-request-update", url: "https://github.com/owner/repo/pull/1" },
      unarchive: false,
    });
    try {
      clock.advance(2_000);
      await preparing.promise;
      expect(
        delivery.withdrawPending("parent", ({ kind }) => kind === "change-request-update"),
      ).toBe(1);
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      clock.advance(2_000);
      await expect(peer.dispatched).resolves.toBe("turn_started");
      await expect(update.dispatched).rejects.toMatchObject({ name: "AbortError" });
      expect(starts).toEqual([["Child report"]]);
    } finally {
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await delivery.close();
    }
  },
);

test("a declined child command offer cannot bring back a withdrawn digest", async () => {
  const clock = createClock();
  const offer = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const starts: string[][] = [];
  let busy = true;
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => busy,
    async tryRunOutOfBand(batch) {
      if (String(batch.prompt).includes("Child report")) {
        offer.resolve();
        await release.promise;
      }
      return false;
    },
    async dispatch(batch) {
      if (!batch.admit()) throw new Error("batch was withdrawn");
      starts.push(parseAgentMessages(String(batch.prompt))!.map(({ text }) => text));
      return "turn_started";
    },
    onError(error) {
      throw error;
    },
  });
  const update = await delivery.enqueue({
    recipientId: "parent",
    text: "PR digest",
    source: { kind: "change-request-update", url: "https://github.com/owner/repo/pull/1" },
  });
  const peer = await delivery.enqueue({
    recipientId: "parent",
    text: "Child report",
    source: { kind: "agent-message", agentId: "child" },
  });
  try {
    clock.advance(2_000);
    await offer.promise;
    expect(delivery.withdrawPending("parent", ({ kind }) => kind === "change-request-update")).toBe(
      1,
    );
    release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    busy = false;
    clock.advance(2_000);
    await expect(peer.dispatched).resolves.toBe("turn_started");
    await expect(update.dispatched).rejects.toMatchObject({ name: "AbortError" });
    expect(starts).toEqual([["Child report"]]);
  } finally {
    release.resolve();
    await delivery.close();
  }
});

interface Dispatched {
  ids: readonly string[];
  behavior: string;
  idleOnly: boolean;
  mode?: string;
  /** The provider a queued switch moves the recipient to. */
  switchTo?: string;
}

/** One recipient with a running turn, observed the way the daemon wires the queue. */
function createRecipient(
  options: {
    running?: boolean;
    canSteer?: boolean;
    outOfBand?: (prompt: AgentPromptInput) => boolean;
    store?: AgentMessageQueueStore;
    recipientStatus?: Parameters<typeof createAgentMessageDelivery>[0]["recipientStatus"];
  } = {},
) {
  const clock = createClock();
  const sent: Dispatched[] = [];
  /** Message ids in the order the provider received them, whoever sent the prompt. */
  const received: string[] = [];
  const settleListeners = new Set<(recipientId: string) => void>();
  const stopListeners = new Set<(recipientId: string) => void>();
  let running = options.running ?? true;
  const answered = Promise.resolve();
  let providerAnswer: Promise<void> = answered;
  let managerReady: Promise<void> = answered;
  const outOfBand = options.outOfBand;
  const delivery = createAgentMessageDelivery({
    store: options.store ?? createMemoryAgentMessageQueueStore(),
    recipientStatus: options.recipientStatus,
    schedule: clock.schedule,
    isRunning: () => running,
    canSteer: () => options.canSteer ?? true,
    subscribe: (listener) => {
      settleListeners.add(listener);
      return () => settleListeners.delete(listener);
    },
    onStop: (listener) => {
      stopListeners.add(listener);
      return () => stopListeners.delete(listener);
    },
    tryRunOutOfBand: outOfBand
      ? async (request, onAccepted) => {
          const [message] = parseAgentMessages(String(request.prompt)) ?? [];
          if (!message || !outOfBand(message.text)) return false;
          onAccepted();
          return true;
        }
      : undefined,
    dispatch: async (request) => {
      // The manager admits the prompt, the provider gets it, and the provider answers.
      await managerReady;
      if (!request.admit()) throw new Error("The prompt was not admitted");
      received.push(...request.messageIds);
      sent.push({
        ids: request.messageIds,
        behavior: request.activeTurnBehavior,
        idleOnly: request.idleOnly,
        mode: request.sessionMode,
        ...(request.providerSwitch ? { switchTo: request.providerSwitch.provider } : {}),
      });
      // An accepted dispatch leaves the recipient with a running turn.
      running = true;
      await providerAnswer;
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  let next = 0;
  return {
    clock,
    sent,
    received,
    delivery,
    settle,
    ids: () => sent.flatMap((dispatch) => dispatch.ids),
    send(
      activeTurnBehavior: "queue" | "steer" | "interrupt",
      messageId = `m${next++}`,
      agentId = "sender",
    ) {
      void delivery.enqueue({
        recipientId: "recipient",
        source: { kind: "agent-message", agentId },
        messageId,
        text: messageId,
        activeTurnBehavior,
      });
      return messageId;
    },
    /** A person's queued message that first moves the recipient to another provider. */
    async queueSwitch(messageId: string, provider = "codex") {
      await delivery.enqueue({
        recipientId: "recipient",
        messageId,
        text: messageId,
        providerSwitch: { provider },
      });
      await settle();
    },
    /** The manager waits, as it does for a turn that is still starting, before it admits a prompt. */
    holdAdmission() {
      let ready!: () => void;
      managerReady = new Promise<void>((resolve) => {
        ready = resolve;
      });
      return {
        async release() {
          ready();
          managerReady = answered;
          await settle();
        },
      };
    },
    /** The provider takes its time to answer the dispatches that follow. */
    holdProviderAnswer() {
      let accept!: () => void;
      let refuse!: (error: Error) => void;
      providerAnswer = new Promise<void>((resolve, reject) => {
        accept = resolve;
        refuse = reject;
      });
      void providerAnswer.catch(() => undefined);
      return {
        async accept() {
          accept();
          providerAnswer = answered;
          await settle();
        },
        /** The turn never started, so the recipient is idle again. */
        async refuse(error: Error) {
          running = false;
          refuse(error);
          providerAnswer = answered;
          await settle();
        },
      };
    },
    /** A person's prompt: the provider turn it starts is running afterwards. */
    async person(
      prompt: string,
      messageId: string,
      outcome: { fail?: Error; started?: Promise<void>; sessionMode?: string } = {},
    ) {
      const prompts: AgentPromptInput[] = [];
      const modes: Array<string | undefined> = [];
      const result = await delivery
        .sendDirect(
          {
            recipientId: "recipient",
            prompt,
            messageId,
            sessionMode: outcome.sessionMode,
          },
          async (joined) => {
            prompts.push(joined.prompt);
            modes.push(joined.sessionMode);
            if (outcome.fail) throw outcome.fail;
            const joinedIds =
              typeof joined.prompt === "string"
                ? parseAgentMessages(joined.prompt)?.map((message) => message.id)
                : undefined;
            received.push(...(joinedIds ?? [messageId]));
            running = true;
            return {
              disposition: "turn_started" as const,
              started: outcome.started ?? Promise.resolve(),
            };
          },
        )
        .catch((error: unknown) => error);
      const [sentPrompt] = prompts;
      return {
        prompt: sentPrompt,
        sessionMode: modes[0],
        result,
        ids:
          typeof sentPrompt === "string"
            ? (parseAgentMessages(sentPrompt)?.map((message) => message.id) ?? null)
            : null,
      };
    },
    async endTurn() {
      running = false;
      for (const listener of settleListeners) listener("recipient");
      await settle();
    },
    /** Stop / cancel_agent: the manager announces the stop, then the turn settles. */
    async stop() {
      for (const listener of stopListeners) listener("recipient");
      running = false;
      for (const listener of settleListeners) listener("recipient");
      await settle();
    },
    async tick(ms = 2000) {
      clock.advance(ms);
      await settle();
    },
  };
}

test.each(["sender", "another-sender"])(
  "a queued message that waited ten minutes is delivered ahead of a later interrupt from %s, never after it",
  async (interrupter) => {
    const recipient = createRecipient();
    recipient.send("queue", "go-ahead", "sender");
    for (let elapsed = 0; elapsed < 600_000; elapsed += 2000) await recipient.tick();
    expect(recipient.sent).toEqual([]);

    recipient.send("interrupt", "pause", interrupter);
    await recipient.settle();
    expect(recipient.sent).toEqual([
      { ids: ["go-ahead", "pause"], behavior: "interrupt", idleOnly: false, mode: undefined },
    ]);

    await recipient.endTurn();
    await recipient.tick();
    expect(recipient.sent).toHaveLength(1);
    expect(recipient.delivery.hasPending("recipient")).toBe(false);
    await recipient.delivery.close();
  },
);

test("a queued message admitted after an interrupt waits for the replacement turn to end", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "A");
  recipient.send("interrupt", "B");
  recipient.send("queue", "C");
  await recipient.tick();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["A", "B"]]);

  await recipient.endTurn();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["A", "B"], ["C"]]);
  expect(recipient.sent[1]).toMatchObject({ behavior: "steer", idleOnly: true });
  await recipient.delivery.close();
});

test("a steer enters the running turn at admission and carries the messages queued before it", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "report");
  recipient.send("steer", "course-correction");
  await recipient.settle();
  expect(recipient.sent).toEqual([
    {
      ids: ["report", "course-correction"],
      behavior: "steer",
      idleOnly: false,
      mode: undefined,
    },
  ]);

  await recipient.endTurn();
  await recipient.tick();
  expect(recipient.sent).toHaveLength(1);
  await recipient.delivery.close();
});

test("a steer that misses the turn's end goes again with the messages it carries", async () => {
  const clock = createClock();
  let running = true;
  const sent: Array<{ ids: readonly string[]; behavior: string }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    dispatch: async (request) => {
      if (running) {
        // The turn ended before the provider took the steer.
        running = false;
        throw new AgentTurnChangedError("Active turn changed before steering could be delivered");
      }
      sent.push({ ids: request.messageIds, behavior: request.activeTurnBehavior });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const message = {
    recipientId: "recipient",
    source: { kind: "agent-message" as const, agentId: "sender" },
    text: "message",
  };
  const report = await delivery.enqueue({
    ...message,
    messageId: "report",
    activeTurnBehavior: "queue",
  });
  const steer = await delivery.enqueue({
    ...message,
    messageId: "steer",
    activeTurnBehavior: "steer",
  });
  await expect(Promise.all([report.dispatched, steer.dispatched])).resolves.toEqual([
    "turn_started",
    "turn_started",
  ]);
  expect(sent).toEqual([{ ids: ["report", "steer"], behavior: "steer" }]);
  await delivery.close();
});

test("a queued message sent after a steer waits for the turn to end", async () => {
  const recipient = createRecipient();
  recipient.send("steer", "now");
  recipient.send("queue", "later");
  await recipient.tick();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["now"]]);

  await recipient.endTurn();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["now"], ["later"]]);
  expect(recipient.sent[1]).toMatchObject({ idleOnly: true });
  await recipient.delivery.close();
});

test("a message without a behavior is queued", async () => {
  const recipient = createRecipient();
  const receipt = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "sender" },
    text: "report",
  });
  expect(receipt.activeTurnBehavior).toBe("queue");
  await recipient.tick();
  expect(recipient.sent).toEqual([]);
  await recipient.delivery.close();
});

test.each([
  {
    behavior: "queue",
    running: false,
    canSteer: true,
    guidance: "Queued. The agent is idle, so your message starts a turn in about 2 seconds.",
  },
  {
    behavior: "queue",
    running: true,
    canSteer: true,
    guidance:
      'Queued, not delivered yet. The agent is working and reads your message when its current turn ends. If the message cannot wait, send a short follow-up with activeTurnBehavior "steer" (it joins the running turn) or "interrupt" (it stops the turn and starts a new one). The follow-up carries this message ahead of it, so do not send this message again.',
  },
  {
    behavior: "queue",
    running: true,
    canSteer: false,
    guidance:
      'Queued, not delivered yet. The agent is working and reads your message when its current turn ends. If the message cannot wait, send a short follow-up with activeTurnBehavior "interrupt" (it stops the turn and starts a new one). This agent\'s provider cannot steer, so "steer" also stops the turn. The follow-up carries this message ahead of it, so do not send this message again.',
  },
  {
    behavior: "steer",
    running: true,
    canSteer: true,
    guidance:
      "Steering the running turn. The agent reads your message at its next step and keeps working.",
  },
  {
    behavior: "steer",
    running: true,
    canSteer: false,
    guidance:
      "This agent's provider cannot steer, so your message interrupts the running turn. A new turn starts with your message.",
  },
  {
    behavior: "interrupt",
    running: true,
    canSteer: true,
    guidance: "Interrupting the running turn. A new turn starts with your message.",
  },
  {
    behavior: "steer",
    running: false,
    canSteer: true,
    guidance: "The agent is idle, so your message starts a turn now.",
  },
  {
    behavior: "interrupt",
    running: false,
    canSteer: false,
    guidance: "The agent is idle, so your message starts a turn now.",
  },
] as const)(
  "the receipt for $behavior (running: $running, can steer: $canSteer) tells the sender what happens",
  async ({ behavior, running, canSteer, guidance }) => {
    const recipient = createRecipient({ running, canSteer });
    const receipt = await recipient.delivery.enqueue({
      recipientId: "recipient",
      source: { kind: "agent-message", agentId: "sender" },
      text: "report",
      activeTurnBehavior: behavior,
    });
    expect({ behavior: receipt.activeTurnBehavior, guidance: receipt.guidance }).toEqual({
      behavior,
      guidance,
    });
    await recipient.delivery.close();
  },
);

test("an interrupt is dispatched at admission while other messages keep arriving", async () => {
  const recipient = createRecipient();
  recipient.send("interrupt", "pause");
  await recipient.settle();
  expect(recipient.ids()).toEqual(["pause"]);
  // Reports that keep the quiet window open cannot hold a later interrupt back either.
  for (let i = 0; i < 5; i++) {
    recipient.send("queue", `report-${i}`);
    await recipient.tick(1900);
  }
  recipient.send("interrupt", "pause-again");
  await recipient.settle();
  expect(recipient.sent.at(-1)).toMatchObject({
    ids: ["report-0", "report-1", "report-2", "report-3", "report-4", "pause-again"],
    behavior: "interrupt",
  });
  await recipient.delivery.close();
});

test("steady arrivals cannot keep an idle recipient's quiet window open past ten seconds", async () => {
  const recipient = createRecipient({ running: false });
  for (let i = 0; i < 6; i++) {
    recipient.send("queue", `report-${i}`);
    await recipient.tick(1900);
  }
  // 11.4 seconds of arrivals under two seconds apart: the window closed at ten.
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([
    ["report-0", "report-1", "report-2", "report-3", "report-4", "report-5"],
  ]);
  await recipient.delivery.close();
});

test("the provider receives every prompt in admission order for every short interleaving", async () => {
  const actions = ["queue", "steer", "interrupt", "person", "stop", "end-turn", "tick"] as const;
  const length = 5;
  for (let scenario = 0; scenario < actions.length ** length; scenario++) {
    const recipient = createRecipient();
    const admitted: string[] = [];
    const script: string[] = [];
    let rest = scenario;
    for (let step = 0; step < length; step++) {
      const action = actions[rest % actions.length]!;
      rest = Math.floor(rest / actions.length);
      script.push(action);
      if (action === "end-turn") await recipient.endTurn();
      else if (action === "tick") await recipient.tick();
      else if (action === "stop") await recipient.stop();
      else if (action === "person") {
        admitted.push(`person-${step}`);
        await recipient.person(`person-${step}`, `person-${step}`);
      } else admitted.push(recipient.send(action));
      await recipient.settle();
    }
    // Let every remaining message out: windows close, turns end, and a last prompt takes
    // whatever a Stop still holds.
    for (let i = 0; i < 4; i++) {
      await recipient.tick();
      await recipient.endTurn();
    }
    await recipient.person("last", "last");
    expect(recipient.received, script.join(" → ")).toEqual([...admitted, "last"]);
    expect(recipient.delivery.hasPending("recipient"), script.join(" → ")).toBe(false);
    await recipient.delivery.close();
  }
});

test("order and Stop hold for every short interleaving while the provider is slow to answer", async () => {
  const actions = ["queue", "interrupt", "person", "stop", "tick", "hold", "answer"] as const;
  const length = 5;
  for (let scenario = 0; scenario < actions.length ** length; scenario++) {
    // The provider is offered waiting messages as commands, so closed windows line up queue
    // steps behind a dispatch the provider has not answered yet.
    const recipient = createRecipient({ outOfBand: () => false });
    const admitted: string[] = [];
    const admittedAt = new Map<string, number>();
    const script: string[] = [];
    let provider: ReturnType<typeof recipient.holdProviderAnswer> | undefined;
    let stoppedWhileHeld = false;
    let lastStop = -1;
    let checked = 0;
    const answer = async () => {
      // A turn that Stop canceled while it was starting never starts.
      if (stoppedWhileHeld) await provider?.refuse(new Error("run was canceled"));
      else await provider?.accept();
      provider = undefined;
      stoppedWhileHeld = false;
    };
    /** After a Stop, no queue dispatch carries only messages from before it. */
    const checkStop = () => {
      for (const dispatch of recipient.sent.slice(checked)) {
        const newest = Math.max(...dispatch.ids.map((id) => admittedAt.get(id) ?? -1));
        expect(newest, `${script.join(" → ")}: ${dispatch.ids.join(",")}`).toBeGreaterThan(
          lastStop,
        );
      }
      checked = recipient.sent.length;
    };
    let rest = scenario;
    for (let step = 0; step < length; step++) {
      const action = actions[rest % actions.length]!;
      rest = Math.floor(rest / actions.length);
      script.push(action);
      if (action === "tick") await recipient.tick();
      else if (action === "hold") provider ??= recipient.holdProviderAnswer();
      else if (action === "answer") await answer();
      else if (action === "stop") {
        lastStop = step;
        stoppedWhileHeld = provider !== undefined;
        await recipient.stop();
      } else if (action === "person") {
        admitted.push(`person-${step}`);
        admittedAt.set(`person-${step}`, step);
        void recipient.person(`person-${step}`, `person-${step}`);
      } else {
        const id = recipient.send(action);
        admitted.push(id);
        admittedAt.set(id, step);
      }
      await recipient.settle();
      checkStop();
    }
    await answer();
    checkStop();
    // Let every remaining message out: windows close, turns end, and a last prompt takes
    // whatever a Stop still holds.
    for (let i = 0; i < 4; i++) {
      await recipient.tick();
      await recipient.endTurn();
    }
    await recipient.person("last", "last");
    // A turn the provider refused is sent again, so each prompt counts where it last arrived.
    const arrived = recipient.received.filter(
      (id, index) => recipient.received.lastIndexOf(id) === index,
    );
    expect(arrived, script.join(" → ")).toEqual([...admitted, "last"]);
    expect(recipient.delivery.hasPending("recipient"), script.join(" → ")).toBe(false);
    await recipient.delivery.close();
  }
});

test("a person's prompt carries the queued messages ahead of it in the same prompt", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "go-ahead");
  await recipient.tick();

  const { prompt, result } = await recipient.person("pause it", "person-1");
  expect(result).toMatchObject({ disposition: "turn_started" });
  expect(typeof prompt === "string" ? parseAgentMessages(prompt) : null).toEqual([
    { id: "go-ahead", source: { kind: "agent-message", agentId: "sender" }, text: "go-ahead" },
    { id: "person-1", source: null, text: "pause it" },
  ]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);

  // Nothing is left to start a turn of its own when the person's turn ends.
  await recipient.endTurn();
  await recipient.tick();
  expect(recipient.sent).toEqual([]);
  await recipient.delivery.close();
});

test("a person's prompt is untouched when nothing is queued, and a command travels alone", async () => {
  const recipient = createRecipient();
  expect((await recipient.person("hello", "person-1")).prompt).toBe("hello");

  recipient.send("queue", "report");
  await recipient.tick();
  // Providers parse commands from raw text, so the queue stays where it is.
  expect((await recipient.person("/compact", "person-2")).prompt).toBe("/compact");
  expect(recipient.delivery.hasPending("recipient")).toBe(true);
  await recipient.endTurn();
  expect(recipient.ids()).toEqual(["report"]);
  await recipient.delivery.close();
});

test("queued messages survive a person's prompt that fails to send", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "report");
  await recipient.tick();
  const failure = new Error("provider refused the prompt");
  expect((await recipient.person("hello", "person-1", { fail: failure })).result).toBe(failure);
  expect(recipient.delivery.hasPending("recipient")).toBe(true);
  await recipient.endTurn();
  expect(recipient.ids()).toEqual(["report"]);
  await recipient.delivery.close();
});

test("Stop holds the messages queued before it until the recipient's next prompt", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "go-ahead");
  await recipient.tick();

  await recipient.stop();
  await recipient.tick();
  await recipient.tick(60_000);
  // The stopped recipient stays stopped: no queued message starts a turn.
  expect(recipient.sent).toEqual([]);
  // Held messages need a prompt, so neither completion waits nor runtime guards wait for them.
  expect(recipient.delivery.hasPending("recipient")).toBe(false);
  await recipient.delivery.waitForDispatch("recipient", new AbortController().signal);

  // A message admitted after the Stop is a new prompt: the held one goes ahead of it.
  recipient.send("queue", "later");
  await recipient.tick();
  expect(recipient.sent).toEqual([
    { ids: ["go-ahead", "later"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);
  await recipient.delivery.close();
});

test("a person's prompt after Stop carries the held messages", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "go-ahead");
  await recipient.stop();

  const { prompt } = await recipient.person("continue", "person-1");
  expect(
    typeof prompt === "string" ? parseAgentMessages(prompt)?.map((message) => message.id) : null,
  ).toEqual(["go-ahead", "person-1"]);
  await recipient.endTurn();
  expect(recipient.sent).toEqual([]);
  await recipient.delivery.close();
});

test("a turn that ends on its own still releases the queue", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "report");
  await recipient.tick();
  await recipient.endTurn();
  expect(recipient.ids()).toEqual(["report"]);
  await recipient.delivery.close();
});

test("a prompt's place in line is decided when it is sent, not when the provider gets to it", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  recipient.send("interrupt", "first");
  await recipient.settle();

  // All three arrive while the provider has not answered the first dispatch yet.
  recipient.send("queue", "older");
  const person = recipient.person("stop and wait", "person-1");
  recipient.send("queue", "newer");
  await provider.accept();

  expect((await person).ids).toEqual(["older", "person-1"]);
  await recipient.tick();
  await recipient.endTurn();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["first"], ["newer"]]);
  await recipient.delivery.close();
});

test("an interrupt sent after a person's prompt does not take older messages past that prompt", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  recipient.send("interrupt", "first");
  await recipient.settle();

  recipient.send("queue", "older");
  const person = recipient.person("stop and wait", "person-1");
  recipient.send("interrupt", "newer");
  await provider.accept();

  expect((await person).ids).toEqual(["older", "person-1"]);
  await recipient.settle();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["first"], ["newer"]]);
  expect(recipient.sent[1]).toMatchObject({ behavior: "interrupt", idleOnly: false });
  await recipient.delivery.close();
});

test("a queue step already in line does not pick up an interrupt sent after a person's prompt", async () => {
  // The provider is offered waiting messages as commands, so a closed window lines up a
  // queue step behind the dispatch in flight.
  const recipient = createRecipient({ outOfBand: () => false });
  const provider = recipient.holdProviderAnswer();
  recipient.send("interrupt", "first");
  await recipient.settle();
  recipient.send("queue", "older");
  await recipient.tick();

  const person = recipient.person("stop and wait", "person-1");
  recipient.send("interrupt", "newer");
  recipient.send("queue", "newest");
  await provider.accept();

  expect((await person).ids).toEqual(["older", "person-1"]);
  await recipient.settle();
  expect(recipient.received).toEqual(["first", "older", "person-1", "newer"]);
  await recipient.tick();
  await recipient.endTurn();
  expect(recipient.received).toEqual(["first", "older", "person-1", "newer", "newest"]);
  await recipient.delivery.close();
});

test("Stop holds an interrupt that was still waiting for the provider", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  const first = recipient.send("interrupt", "first");
  await recipient.settle();
  recipient.send("interrupt", "second");
  await recipient.settle();
  expect(recipient.ids()).toEqual([first]);

  // Stop cancels the turn that was starting. The interrupt behind it must not start another.
  await recipient.stop();
  await provider.refuse(new Error("run was canceled before its turn started"));
  await recipient.tick();
  await recipient.tick(60_000);
  expect(recipient.ids()).toEqual(["first"]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);

  // Neither message is lost: both go with the recipient's next prompt, in order.
  expect((await recipient.person("continue", "person-1")).ids).toEqual([
    "first",
    "second",
    "person-1",
  ]);
  await recipient.delivery.close();
});

test("a held interrupt waits like any other message once a later message releases it", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  recipient.send("interrupt", "first");
  await recipient.settle();
  recipient.send("interrupt", "second");
  await recipient.stop();
  await provider.refuse(new Error("run was canceled before its turn started"));

  recipient.send("queue", "later");
  await recipient.settle();
  expect(recipient.ids()).toEqual(["first"]);
  await recipient.tick();
  expect(recipient.sent.at(-1)).toEqual({
    ids: ["first", "second", "later"],
    behavior: "steer",
    idleOnly: true,
    mode: undefined,
  });
  await recipient.delivery.close();
});

test("queued messages return to the queue when the provider rejects the person's turn", async () => {
  const recipient = createRecipient();
  const report = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "sender" },
    messageId: "report",
    text: "report",
  });
  await recipient.tick();

  let rejectStart!: (error: Error) => void;
  const started = new Promise<void>((_resolve, reject) => {
    rejectStart = reject;
  });
  void started.catch(() => undefined);
  const person = await recipient.person("hello", "person-1", { started });
  expect(person.result).toMatchObject({ disposition: "turn_started" });
  expect(person.ids).toEqual(["report", "person-1"]);

  // An interrupt sent while the provider decides must not overtake the older report.
  recipient.send("interrupt", "pause");
  await recipient.settle();
  expect(recipient.sent).toEqual([]);

  rejectStart(new Error("provider rejected the turn"));
  await recipient.settle();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["report", "pause"]]);
  await expect(report.dispatched).resolves.toBe("turn_started");
  await recipient.delivery.close();
});

test("a person's prompt that begins with a path is plain text and carries the queue", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "go-ahead");
  await recipient.tick();

  const path = await recipient.person(
    "/tmp/build.log is stale. Wait for my next prompt.",
    "person-1",
  );
  expect(path.ids).toEqual(["go-ahead", "person-1"]);

  recipient.send("queue", "report");
  await recipient.tick();
  for (const command of ["/compact", "  /goal pause", "/review focus on tests"]) {
    expect((await recipient.person(command, "person-2")).prompt).toBe(command);
  }
  expect(recipient.delivery.hasPending("recipient")).toBe(true);
  await recipient.delivery.close();
});

test("an interrupt the provider runs as a command beside the turn takes no queued message along", async () => {
  const recipient = createRecipient({ outOfBand: (prompt) => prompt === "/compact" });
  recipient.send("queue", "report");
  await recipient.tick();

  const compact = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "sender" },
    messageId: "compact",
    text: "/compact",
    activeTurnBehavior: "interrupt",
  });
  await expect(compact.dispatched).resolves.toBe("out_of_band");
  // The command replaced nothing, so the report still waits for the turn to end.
  expect(recipient.sent).toEqual([]);
  await recipient.endTurn();
  expect(recipient.ids()).toEqual(["report"]);

  // An interrupt the provider declines to run beside the turn replaces it, queue first.
  recipient.send("queue", "another-report");
  const plain = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "sender" },
    messageId: "pause",
    text: "pause",
    activeTurnBehavior: "interrupt",
  });
  await expect(plain.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.at(-1)).toMatchObject({
    ids: ["another-report", "pause"],
    behavior: "interrupt",
  });
  await recipient.delivery.close();
});

test("an interrupt keeps its place ahead of a later person's prompt when a queue step is already in line", async () => {
  // The provider is offered waiting messages as commands, so a closed window lines up a
  // queue step behind the dispatch in flight.
  const recipient = createRecipient({ outOfBand: () => false });
  const provider = recipient.holdProviderAnswer();
  recipient.send("interrupt", "first");
  await recipient.settle();
  recipient.send("queue", "older");
  await recipient.tick();

  recipient.send("interrupt", "pause");
  const person = recipient.person("carry on", "person-1");
  await provider.accept();

  // The interrupt replaces the turn itself; the person's prompt follows it and carries nothing.
  expect((await person).prompt).toBe("carry on");
  expect(recipient.sent.at(-1)).toEqual({
    ids: ["older", "pause"],
    behavior: "interrupt",
    idleOnly: false,
    mode: undefined,
  });
  expect(recipient.received).toEqual(["first", "older", "pause", "person-1"]);
  await recipient.delivery.close();
});

test("an interrupt that was waiting when Stop arrived stays held when a later message reopens the queue", async () => {
  const recipient = createRecipient();
  const manager = recipient.holdAdmission();
  recipient.send("interrupt", "pause");
  await recipient.settle();

  // The later steer arrives before the manager gets back to the interrupt.
  await recipient.stop();
  recipient.send("queue", "later");
  await manager.release();
  expect(recipient.sent).toEqual([]);

  // The held interrupt goes with the later message, as a steer.
  await recipient.tick();
  expect(recipient.sent).toEqual([
    { ids: ["pause", "later"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);
  await recipient.delivery.close();
});

test("messages whose starting turn Stop canceled are kept when a later message reopens the queue", async () => {
  const recipient = createRecipient({ running: false });
  const provider = recipient.holdProviderAnswer();
  const report = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "sender" },
    messageId: "report",
    text: "report",
  });
  await recipient.tick();
  expect(recipient.ids()).toEqual(["report"]);

  await recipient.stop();
  recipient.send("queue", "later");
  await provider.refuse(new Error("run was canceled before its turn started"));

  await recipient.tick();
  expect(recipient.sent.at(-1)).toMatchObject({ ids: ["report", "later"] });
  await expect(report.dispatched).resolves.toBe("turn_started");
  await recipient.delivery.close();
});

test("shutdown waits for a rejected person's turn and keeps the messages it carried", async () => {
  const store = createMemoryAgentMessageQueueStore();
  const recipient = createRecipient({ store });
  await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "sender" },
    messageId: "report",
    text: "report",
  });
  await recipient.tick();
  let rejectStart!: (error: Error) => void;
  const started = new Promise<void>((_resolve, reject) => {
    rejectStart = reject;
  });
  void started.catch(() => undefined);
  await recipient.person("hello", "person-1", { started });

  // Shutdown begins while the provider is still deciding, then the provider rejects the turn.
  let closed = false;
  const closing = recipient.delivery.close().then(() => {
    closed = true;
    return undefined;
  });
  rejectStart(new Error("provider rejected the turn"));
  await recipient.settle();
  await recipient.settle();

  expect(closed).toBe(true);
  await closing;
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([]);
  expect(await store.listByRecipient("recipient")).toMatchObject([
    { id: "report", state: "queued" },
  ]);
});

test("a queue step reserved before Stop releases nothing once the queue reopens", async () => {
  // The provider is offered waiting messages as commands, so a closed window lines up a
  // queue step behind the dispatch in flight.
  const recipient = createRecipient({ outOfBand: () => false });
  const provider = recipient.holdProviderAnswer();
  recipient.send("interrupt", "first");
  await recipient.settle();
  recipient.send("queue", "older");
  await recipient.tick();

  // The new interrupt arrives before the provider has finished stopping.
  await recipient.stop();
  recipient.send("interrupt", "newer");
  await provider.refuse(new Error("run was canceled before its turn started"));
  await recipient.settle();

  // One turn after the Stop: the held messages, then the interrupt that follows them.
  expect(recipient.sent.slice(1)).toEqual([
    { ids: ["first", "older", "newer"], behavior: "interrupt", idleOnly: false, mode: undefined },
  ]);
  await recipient.delivery.close();
});

test("held messages stay held when the message that reopened the queue is withdrawn", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "older");
  await recipient.stop();

  // A later message reopens the queue, then its sender takes it back before the window closes.
  recipient.send("queue", "update", "watcher");
  expect(
    recipient.delivery.withdrawPending(
      "recipient",
      (source) => source.kind === "agent-message" && source.agentId === "watcher",
    ),
  ).toBe(1);
  await recipient.tick();
  await recipient.tick(60_000);
  expect(recipient.sent).toEqual([]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);

  expect((await recipient.person("continue", "person-1")).ids).toEqual(["older", "person-1"]);
  await recipient.delivery.close();
});

test("a non-agent queued message starts immediately on an idle recipient as a raw user prompt", async () => {
  const clock = createClock();
  const sent: Array<{
    prompt: AgentPromptInput;
    idleOnly: boolean;
    clearPendingPermissions: boolean;
  }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => false,
    dispatch: async (request) => {
      sent.push({
        prompt: request.prompt,
        idleOnly: request.idleOnly,
        clearPendingPermissions: request.clearPendingPermissions,
      });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const receipt = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "user-1",
    text: "Approve decision D4",
    activeTurnBehavior: "queue",
    clearPendingPermissions: false,
  });

  expect(receipt.status).toBe("queued");
  expect(receipt.activeTurnBehavior).toBe("queue");
  expect(receipt.guidance).toBe("The agent is idle, so your message starts a turn now.");
  // Dispatches without waiting for the 2-second agent quiet window.
  await expect(receipt.dispatched).resolves.toBe("turn_started");
  expect(sent).toEqual([
    {
      prompt: "Approve decision D4",
      idleOnly: true,
      clearPendingPermissions: false,
    },
  ]);
  await delivery.close();
});

test("a non-agent queued message waits behind a running turn and delivers unwrapped when the turn ends", async () => {
  const clock = createClock();
  let running = true;
  const listeners = new Set<(id: string) => void>();
  const sent: Array<{
    prompt: AgentPromptInput;
    idleOnly: boolean;
    clearPendingPermissions: boolean;
  }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    canSteer: () => true,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      sent.push({
        prompt: request.prompt,
        idleOnly: request.idleOnly,
        clearPendingPermissions: request.clearPendingPermissions,
      });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const receipt = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "user-1",
    text: "Approve decision D4",
    activeTurnBehavior: "queue",
    clearPendingPermissions: false,
  });

  expect(receipt.guidance).toContain("Queued, not delivered yet.");
  clock.advance(10_000);
  await Promise.resolve();
  expect(sent).toEqual([]);

  running = false;
  for (const listener of listeners) listener("agent-1");
  await expect(receipt.dispatched).resolves.toBe("turn_started");
  expect(sent).toEqual([
    {
      prompt: "Approve decision D4",
      idleOnly: true,
      clearPendingPermissions: false,
    },
  ]);
  expect(String(sent[0]?.prompt)).not.toContain("<paseo-system");
  await delivery.close();
});

test("multiple queued non-agent and agent messages preserve FIFO order and user provenance", async () => {
  const clock = createClock();
  let running = true;
  const listeners = new Set<(id: string) => void>();
  const sent: AgentPromptInput[] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      sent.push(request.prompt);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const first = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "user-1",
    text: "First user decision",
    activeTurnBehavior: "queue",
  });
  const second = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "agent-1-msg",
    source: { kind: "agent-message", agentId: "helper" },
    text: "Helper report",
    activeTurnBehavior: "queue",
  });
  const third = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "user-2",
    text: "Second user decision",
    activeTurnBehavior: "queue",
  });

  // withdrawPending only matches sourced agent messages and leaves non-agent messages queued.
  expect(delivery.withdrawPending("agent-1", () => true)).toBe(1);
  await expect(second.dispatched).rejects.toMatchObject({ name: "AbortError" });

  running = false;
  for (const listener of listeners) listener("agent-1");
  await Promise.all([first.dispatched, third.dispatched]);

  expect(sent).toHaveLength(1);
  expect(String(sent[0])).not.toContain('kind="agent-message"');
  expect(parseAgentMessages(String(sent[0]))).toEqual([
    { id: "user-1", source: null, text: "First user decision" },
    { id: "user-2", source: null, text: "Second user decision" },
  ]);
  await delivery.close();
});

test("a follow-up direct steer or interrupt carries queued non-agent messages in FIFO order without XML leaks", async () => {
  const recipient = createRecipient();
  const queued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "queued-user",
    text: "First queued user message",
    activeTurnBehavior: "queue",
  });

  const direct = await recipient.person("Urgent follow-up", "direct-user");
  await expect(queued.dispatched).resolves.toBe("turn_started");
  expect(direct.ids).toEqual(["queued-user", "direct-user"]);
  expect(String(direct.prompt)).not.toContain('kind="agent-message"');
  expect(parseAgentMessages(String(direct.prompt))).toEqual([
    { id: "queued-user", source: null, text: "First queued user message" },
    { id: "direct-user", source: null, text: "Urgent follow-up" },
  ]);
  await recipient.delivery.close();
});

test("Stop holds a queued non-agent message and delivers it ahead of the next prompt", async () => {
  const recipient = createRecipient();
  const queued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "queued-user",
    text: "Queued before stop",
    activeTurnBehavior: "queue",
  });

  await recipient.stop();
  await recipient.endTurn();
  await recipient.tick(10_000);
  expect(recipient.sent).toEqual([]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);

  const next = await recipient.person("Resume now", "person-after-stop");
  await expect(queued.dispatched).resolves.toBe("turn_started");
  expect(next.ids).toEqual(["queued-user", "person-after-stop"]);
  await recipient.delivery.close();
});

test("a queued non-agent slash command dispatches raw and alone in FIFO order", async () => {
  const clock = createClock();
  let running = true;
  const listeners = new Set<(id: string) => void>();
  const sent: AgentPromptInput[] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      sent.push(request.prompt);
      running = true;
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const first = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "u1",
    text: "First note",
    activeTurnBehavior: "queue",
  });
  const command = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "u2",
    text: "/review",
    activeTurnBehavior: "queue",
  });
  const third = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "u3",
    text: "Third note",
    activeTurnBehavior: "queue",
  });

  running = false;
  for (const listener of listeners) listener("agent-1");
  await first.dispatched;
  expect(sent).toEqual(["First note"]);

  running = false;
  for (const listener of listeners) listener("agent-1");
  await command.dispatched;
  expect(sent).toEqual(["First note", "/review"]);

  running = false;
  for (const listener of listeners) listener("agent-1");
  await third.dispatched;
  expect(sent).toEqual(["First note", "/review", "Third note"]);
  await delivery.close();
});

const peer = { kind: "agent-message" as const, agentId: "worker" };

test("a message is saved before admission resolves, and shutdown leaves it queued", async () => {
  const store = createMemoryAgentMessageQueueStore();
  const sent: string[] = [];
  const delivery = createAgentMessageDelivery({
    store,
    isRunning: () => true,
    dispatch: async (request) => {
      sent.push(...request.messageIds);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  await delivery.enqueue({
    recipientId: "parent",
    messageId: "report",
    source: peer,
    text: "Done",
  });
  expect(await store.listByRecipient("parent")).toMatchObject([
    { id: "report", text: "Done", state: "queued", held: false },
  ]);

  await delivery.close();
  expect(sent).toEqual([]);
  expect(await store.listByRecipient("parent")).toMatchObject([{ id: "report", state: "queued" }]);
});

test("a queued provider switch travels alone, in its place", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "before");
  await recipient.queueSwitch("switch");
  recipient.send("queue", "after");
  await recipient.tick();

  await recipient.endTurn();
  await recipient.endTurn();
  await recipient.endTurn();

  expect(recipient.sent.map(({ ids, switchTo }) => ({ ids, switchTo }))).toEqual([
    { ids: ["before"], switchTo: undefined },
    { ids: ["switch"], switchTo: "codex" },
    { ids: ["after"], switchTo: undefined },
  ]);
  await recipient.delivery.close();
});

test("a person's prompt to the running provider leaves a queued switch for the turn's end", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "report");
  await recipient.queueSwitch("switch");
  recipient.send("queue", "after");
  await recipient.tick();

  const now = await recipient.person("also this", "person-1");

  expect(now.ids).toEqual(["report", "person-1"]);
  expect(recipient.sent).toEqual([]);
  await recipient.endTurn();
  expect(recipient.sent.map(({ ids }) => ids)).toEqual([["switch"]]);
  await recipient.delivery.close();
});

test("a prompt sent after Stop releases the queued switch it does not carry", async () => {
  const recipient = createRecipient();
  await recipient.queueSwitch("switch");
  await recipient.stop();
  await recipient.tick();
  expect(recipient.sent).toEqual([]);

  expect((await recipient.person("continue", "person-1")).prompt).toBe("continue");
  await recipient.endTurn();

  expect(recipient.sent.map(({ ids, switchTo }) => ({ ids, switchTo }))).toEqual([
    { ids: ["switch"], switchTo: "codex" },
  ]);
  await recipient.delivery.close();
});

test("releasing a queued switch replaces the running turn", async () => {
  const recipient = createRecipient();
  await recipient.queueSwitch("switch");

  await recipient.delivery.promote("recipient", "switch", "steer");
  await recipient.settle();

  expect(recipient.sent).toEqual([
    {
      ids: ["switch"],
      behavior: "steer",
      idleOnly: false,
      mode: undefined,
      switchTo: "codex",
    },
  ]);
  await recipient.delivery.close();
});

test("releasing a switch behind another message sends that one first and switches after its turn", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "before");
  await recipient.queueSwitch("switch");

  await recipient.delivery.promote("recipient", "switch", "interrupt");
  await recipient.settle();
  await recipient.tick();
  expect(recipient.sent.map(({ ids }) => ids)).toEqual([["before"]]);

  await recipient.endTurn();
  expect(recipient.sent.map(({ ids, switchTo }) => ({ ids, switchTo }))).toEqual([
    { ids: ["before"], switchTo: undefined },
    { ids: ["switch"], switchTo: "codex" },
  ]);
  await recipient.delivery.close();
});

test("an agent's steer behind a queued switch does not cut the running turn to switch", async () => {
  const recipient = createRecipient();
  await recipient.queueSwitch("switch");

  recipient.send("steer", "nudge");
  await recipient.settle();
  await recipient.tick();
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  expect(recipient.sent.map(({ ids }) => ids)).toEqual([["switch"]]);
  await recipient.delivery.close();
});

test("a direct broader-mode send does not coalesce a queued plan-mode message and preserves FIFO mode order", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-1",
    text: "Inspect files only",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  const direct = await recipient.person("Edit files now", "direct-1", {
    sessionMode: "bypassPermissions",
  });
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  // Direct send did NOT coalesce plan-1 into a bypassPermissions prompt.
  expect(direct.prompt).toBeUndefined();
  expect(direct.result).toMatchObject({ disposition: "queued" });
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "plan",
    },
  ]);

  // Once the plan turn finishes, the direct send runs separately in bypassPermissions.
  await recipient.endTurn();
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "plan",
    },
    {
      ids: ["direct-1"],
      behavior: "steer",
      idleOnly: true,
      mode: "bypassPermissions",
    },
  ]);
  expect(recipient.received).toEqual(["plan-1", "direct-1"]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);
  await recipient.delivery.close();
});

test("a direct plan-mode send does not coalesce a queued broader-mode message and preserves FIFO mode order", async () => {
  const recipient = createRecipient();
  const broad = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "broad-1",
    text: "Apply patch",
    sessionMode: "bypassPermissions",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  const direct = await recipient.person("Now review read-only", "direct-plan", {
    sessionMode: "plan",
  });
  await expect(broad.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(direct.prompt).toBeUndefined();
  expect(direct.result).toMatchObject({ disposition: "queued" });
  expect(recipient.sent).toEqual([
    {
      ids: ["broad-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "bypassPermissions",
    },
  ]);

  await recipient.endTurn();
  expect(recipient.sent).toEqual([
    {
      ids: ["broad-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "bypassPermissions",
    },
    {
      ids: ["direct-plan"],
      behavior: "steer",
      idleOnly: true,
      mode: "plan",
    },
  ]);
  expect(recipient.received).toEqual(["broad-1", "direct-plan"]);
  await recipient.delivery.close();
});

test.each([
  {
    name: "same explicit mode",
    queuedMode: "plan",
    directMode: "plan",
    expectedMode: "plan",
  },
  {
    name: "queued explicit mode with unset direct mode",
    queuedMode: "plan",
    directMode: undefined,
    expectedMode: "plan",
  },
])(
  "a direct send still coalesces with a queued message when modes are compatible ($name)",
  async ({ queuedMode, directMode, expectedMode }) => {
    const recipient = createRecipient();
    const queued = await recipient.delivery.enqueue({
      recipientId: "recipient",
      messageId: "queued-1",
      text: "Queued note",
      sessionMode: queuedMode,
      activeTurnBehavior: "queue",
    });
    await recipient.tick();

    const direct = await recipient.person("Direct follow-up", "direct-1", {
      sessionMode: directMode,
    });
    await expect(queued.dispatched).resolves.toBe("turn_started");
    expect(direct.result).toMatchObject({ disposition: "turn_started" });
    expect(direct.ids).toEqual(["queued-1", "direct-1"]);
    expect(direct.sessionMode).toBe(expectedMode);
    expect(recipient.sent).toEqual([]);
    expect(recipient.delivery.hasPending("recipient")).toBe(false);
    await recipient.delivery.close();
  },
);

test("multiple queued messages across a mode boundary followed by a direct send never merge across modes", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-1",
    text: "Plan first",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  const broad = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "broad-1",
    text: "Edit second",
    sessionMode: "bypassPermissions",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  const direct = await recipient.person("Edit third", "direct-broad", {
    sessionMode: "bypassPermissions",
  });
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(direct.prompt).toBeUndefined();
  expect(direct.result).toMatchObject({ disposition: "queued" });
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "plan",
    },
  ]);

  await recipient.endTurn();
  await expect(broad.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "plan",
    },
    {
      ids: ["broad-1", "direct-broad"],
      behavior: "steer",
      idleOnly: true,
      mode: "bypassPermissions",
    },
  ]);
  expect(recipient.received).toEqual(["plan-1", "broad-1", "direct-broad"]);
  await recipient.delivery.close();
});

test("a direct send with unset mode still respects an existing mode boundary in the queue", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-1",
    text: "Plan first",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "broad-1",
    text: "Edit second",
    sessionMode: "bypassPermissions",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  const direct = await recipient.person("Follow up", "direct-unset");
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(direct.prompt).toBeUndefined();
  expect(direct.result).toMatchObject({ disposition: "queued" });
  expect(recipient.sent.map(({ ids, mode }) => ({ ids, mode }))).toEqual([
    { ids: ["plan-1"], mode: "plan" },
  ]);

  await recipient.endTurn();
  expect(recipient.sent.map(({ ids, mode }) => ({ ids, mode }))).toEqual([
    { ids: ["plan-1"], mode: "plan" },
    { ids: ["broad-1", "direct-unset"], mode: "bypassPermissions" },
  ]);
  await recipient.delivery.close();
});

test("a direct send behind a queued non-agent slash command keeps the command raw and alone", async () => {
  const recipient = createRecipient();
  const command = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "cmd-1",
    text: "/review",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  const direct = await recipient.person("Summarize findings", "direct-1");
  await expect(command.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(direct.prompt).toBeUndefined();
  expect(direct.result).toMatchObject({ disposition: "queued" });
  expect(recipient.sent.map(({ ids }) => ids)).toEqual([["cmd-1"]]);

  await recipient.endTurn();
  expect(recipient.sent.map(({ ids }) => ids)).toEqual([["cmd-1"], ["direct-1"]]);
  await recipient.delivery.close();
});

test("an urgent interrupt with a conflicting mode does not coalesce a queued plan-mode message", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-1",
    text: "Inspect only",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  const urgent = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "urgent-broad",
    source: { kind: "agent-message", agentId: "sender" },
    text: "Modify now",
    sessionMode: "bypassPermissions",
    activeTurnBehavior: "interrupt",
  });
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(recipient.sent).toEqual([
    {
      ids: ["plan-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "plan",
    },
  ]);

  await recipient.endTurn();
  await expect(urgent.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "plan",
    },
    {
      ids: ["urgent-broad"],
      behavior: "steer",
      idleOnly: true,
      mode: "bypassPermissions",
    },
  ]);
  await recipient.delivery.close();
});

test("a direct broader-mode send after Stop reopens a held plan-mode message without coalescing across modes", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-held",
    text: "Plan before stop",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.stop();
  await recipient.tick();
  expect(recipient.sent).toEqual([]);

  const direct = await recipient.person("Edit after stop", "direct-after-stop", {
    sessionMode: "bypassPermissions",
  });
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(direct.prompt).toBeUndefined();
  expect(direct.result).toMatchObject({ disposition: "queued" });
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-held"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "plan",
    },
  ]);

  await recipient.endTurn();
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-held"],
      behavior: "interrupt",
      idleOnly: false,
      mode: "plan",
    },
    {
      ids: ["direct-after-stop"],
      behavior: "steer",
      idleOnly: true,
      mode: "bypassPermissions",
    },
  ]);
  await recipient.delivery.close();
});

function expectQueuedReceipt(result: {
  disposition: string;
  receipt?: { dispatched: Promise<unknown> };
}) {
  expect(result.disposition).toBe("queued");
  if (result.disposition !== "queued" || !result.receipt) {
    throw new Error(`Expected queued disposition, received ${result.disposition}`);
  }
  return result.receipt;
}

test("a direct broader-mode send does not coalesce a plan-mode dispatch returned to the queue after busy rejection", async () => {
  const clock = createClock();
  let busy = true;
  let releaseFirstAttempt!: () => void;
  const firstAttemptStarted = new Promise<void>((resolve) => {
    releaseFirstAttempt = resolve;
  });
  let finishFirstAttempt!: () => void;
  const firstAttemptGate = new Promise<void>((resolve) => {
    finishFirstAttempt = resolve;
  });
  let wake!: (recipientId: string) => void;
  let attempts = 0;
  const dispatched: Array<{ ids: readonly string[]; mode?: string }> = [];
  const directPrompts: AgentPromptInput[] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => busy,
    subscribe: (listener) => {
      wake = listener;
      return () => {};
    },
    dispatch: async (request) => {
      attempts++;
      if (attempts === 1) {
        releaseFirstAttempt();
        await firstAttemptGate;
        throw new AgentTurnBusyError("turn started concurrently");
      }
      if (!request.admit()) throw new Error("not admitted");
      dispatched.push({ ids: request.messageIds, mode: request.sessionMode });
      busy = true;
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  busy = false;
  const planned = await delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-1",
    text: "Plan first",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await firstAttemptStarted;

  // plan-1 is currently marked dispatching/claimed in flight when the direct send arrives.
  const directPromise = delivery.sendDirect(
    {
      recipientId: "recipient",
      messageId: "direct-1",
      prompt: "Edit now",
      sessionMode: "bypassPermissions",
    },
    async (joined) => {
      directPrompts.push(joined.prompt);
      return { disposition: "turn_started", started: Promise.resolve() };
    },
  );
  // A later message admitted while direct-1 waits must stay behind direct-1.
  const later = await delivery.enqueue({
    recipientId: "recipient",
    messageId: "later-1",
    text: "Later message",
    sessionMode: "default",
    activeTurnBehavior: "queue",
  });

  // First attempt fails with AgentTurnBusyError and hands plan-1 back to queued before direct runs.
  busy = true;
  finishFirstAttempt();
  const directResult = await directPromise;
  await expect(planned.dispatched).resolves.toBe("turn_started");

  expect(directPrompts).toEqual([]);
  const queuedDirectReceipt = expectQueuedReceipt(directResult);
  expect(dispatched).toEqual([{ ids: ["plan-1"], mode: "plan" }]);

  busy = false;
  wake("recipient");
  await expect(queuedDirectReceipt.dispatched).resolves.toBe("turn_started");
  expect(dispatched).toEqual([
    { ids: ["plan-1"], mode: "plan" },
    { ids: ["direct-1"], mode: "bypassPermissions" },
  ]);

  busy = false;
  wake("recipient");
  await expect(later.dispatched).resolves.toBe("turn_started");
  expect(dispatched).toEqual([
    { ids: ["plan-1"], mode: "plan" },
    { ids: ["direct-1"], mode: "bypassPermissions" },
    { ids: ["later-1"], mode: "default" },
  ]);
  await delivery.close();
});

test("a direct send with a conflicting mode stays ahead of a queued provider switch on the current provider", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-1",
    text: "Plan on current provider",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.queueSwitch("switch", "codex");
  recipient.send("queue", "after");
  await recipient.tick();

  const direct = await recipient.person("Edit on current provider", "direct-1", {
    sessionMode: "bypassPermissions",
  });
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(direct.prompt).toBeUndefined();
  expect(direct.result).toMatchObject({ disposition: "queued" });
  expect(recipient.sent.map(({ ids, mode, switchTo }) => ({ ids, mode, switchTo }))).toEqual([
    { ids: ["plan-1"], mode: "plan", switchTo: undefined },
  ]);

  await recipient.endTurn();
  await recipient.endTurn();
  await recipient.endTurn();
  expect(recipient.sent.map(({ ids, mode, switchTo }) => ({ ids, mode, switchTo }))).toEqual([
    { ids: ["plan-1"], mode: "plan", switchTo: undefined },
    { ids: ["direct-1"], mode: "bypassPermissions", switchTo: undefined },
    { ids: ["switch"], mode: undefined, switchTo: "codex" },
    { ids: ["after"], mode: undefined, switchTo: undefined },
  ]);
  await recipient.delivery.close();
});

test("retrying a direct send that is already queued returns its queued receipt without duplicating or interrupting", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-1",
    text: "Plan first",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  let directCalls = 0;
  const first = await recipient.delivery.sendDirect(
    {
      recipientId: "recipient",
      messageId: "direct-retry",
      prompt: "Edit later",
      sessionMode: "bypassPermissions",
      fingerprint: "fp-1",
    },
    async () => {
      directCalls += 1;
      return { disposition: "turn_started", started: Promise.resolve() };
    },
  );
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  // plan-1 is now running and direct-retry is waiting in the queue.
  const firstReceipt = expectQueuedReceipt(first);
  const retry = await recipient.delivery.sendDirect(
    {
      recipientId: "recipient",
      messageId: "direct-retry",
      prompt: "Edit later",
      sessionMode: "bypassPermissions",
      fingerprint: "fp-1",
    },
    async () => {
      directCalls += 1;
      return { disposition: "turn_started", started: Promise.resolve() };
    },
  );
  expect(expectQueuedReceipt(retry)).toBe(firstReceipt);
  expect(directCalls).toBe(0);
  expect(recipient.sent).toEqual([
    { ids: ["plan-1"], behavior: "interrupt", idleOnly: false, mode: "plan" },
  ]);

  await expect(
    recipient.delivery.sendDirect(
      {
        recipientId: "recipient",
        messageId: "direct-retry",
        prompt: "Different body",
        sessionMode: "bypassPermissions",
        fingerprint: "fp-different",
      },
      async () => ({ disposition: "turn_started", started: Promise.resolve() }),
    ),
  ).rejects.toThrow("agent_request_key_conflict");

  await recipient.endTurn();
  await expect(firstReceipt.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    { ids: ["plan-1"], behavior: "interrupt", idleOnly: false, mode: "plan" },
    { ids: ["direct-retry"], behavior: "steer", idleOnly: true, mode: "bypassPermissions" },
  ]);
  await recipient.delivery.close();
});

test("lazy direct-send attachments resolve only when queued and preserve order ahead of concurrent arrivals", async () => {
  const store = createMemoryAgentMessageQueueStore();
  const recipient = createRecipient({ store });

  // Direct send on an empty queue runs immediately without invoking resolveAttachments.
  let emptyResolverCalls = 0;
  await recipient.delivery.sendDirect(
    {
      recipientId: "recipient",
      messageId: "direct-empty",
      prompt: "Look",
      text: "Look",
      resolveAttachments: async () => {
        emptyResolverCalls += 1;
        return [];
      },
    },
    async () => ({ disposition: "turn_started", started: Promise.resolve() }),
  );
  expect(emptyResolverCalls).toBe(0);

  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-1",
    text: "Plan first",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  let finishAttachments!: () => void;
  const attachmentGate = new Promise<void>((resolve) => {
    finishAttachments = resolve;
  });
  let queuedResolverCalls = 0;
  const directPromise = recipient.delivery.sendDirect(
    {
      recipientId: "recipient",
      messageId: "direct-img",
      prompt: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
      text: "",
      sessionMode: "bypassPermissions",
      resolveAttachments: async () => {
        queuedResolverCalls += 1;
        await attachmentGate;
        return [
          {
            type: "github_issue",
            mimeType: "application/github-issue",
            number: 7,
            title: "Attached context",
            url: "https://example.com/7",
          },
        ];
      },
    },
    async () => ({ disposition: "turn_started", started: Promise.resolve() }),
  );

  // Another message arrives while resolveAttachments is still pending.
  const later = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "later-1",
    text: "Later message",
    sessionMode: "default",
    activeTurnBehavior: "queue",
  });

  finishAttachments();
  const directResult = await directPromise;
  const directReceipt = expectQueuedReceipt(directResult);
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(queuedResolverCalls).toBe(1);
  // Store order matches admission order: direct-img stays ahead of later-1 with its attachment.
  expect(await store.listByRecipient("recipient")).toMatchObject([
    { id: "direct-img", attachments: [{ type: "github_issue", number: 7 }] },
    { id: "later-1" },
  ]);

  await recipient.endTurn();
  await expect(directReceipt.dispatched).resolves.toBe("turn_started");
  await recipient.endTurn();
  await expect(later.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.map(({ ids, mode }) => ({ ids, mode }))).toEqual([
    { ids: ["plan-1"], mode: "plan" },
    { ids: ["direct-img"], mode: "bypassPermissions" },
    { ids: ["later-1"], mode: "default" },
  ]);
  await recipient.delivery.close();
});

test("SQLite recovery keeps a lazy human prompt ahead of an unverified peer write", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-inbox-order-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const databaseOptions = {
    path: join(root, "paseo.db"),
    modules: [agentMessageQueueSchema],
    logger: createTestLogger(),
  };
  const database = openDaemonDatabase(databaseOptions);
  const store = createSqliteAgentMessageQueueStore(database);
  const resolvingAttachments = Promise.withResolvers<void>();
  const releaseAttachments = Promise.withResolvers<void>();
  const checkingSavedPeer = Promise.withResolvers<void>();
  const releasePeerCheck = Promise.withResolvers<void>();
  const recipient = createRecipient({
    store,
    recipientStatus: async (id) => {
      const items = await store.listByRecipient(id);
      if (items.some((item) => item.id === "peer")) {
        checkingSavedPeer.resolve();
        await releasePeerCheck.promise;
      }
      return "active";
    },
  });

  try {
    const planned = await recipient.delivery.enqueue({
      recipientId: "recipient",
      messageId: "plan-first",
      text: "Plan first",
      sessionMode: "plan",
    });
    await recipient.tick();

    const earlier = recipient.delivery.sendDirect(
      {
        recipientId: "recipient",
        messageId: "earlier",
        prompt: "Continue",
        text: "Continue",
        sessionMode: "bypassPermissions",
        resolveAttachments: async () => {
          resolvingAttachments.resolve();
          await releaseAttachments.promise;
          return [];
        },
      },
      async () => {
        throw new Error("The earlier prompt must queue behind the plan");
      },
    );
    await Promise.race([
      resolvingAttachments.promise,
      earlier.then(() => {
        throw new Error("The earlier prompt finished before resolving attachments");
      }),
    ]);

    const later = recipient.delivery.enqueue({
      recipientId: "recipient",
      messageId: "peer",
      text: "Peer follow-up",
      source: { kind: "agent-message", agentId: "sender" },
      sessionMode: "default",
      unarchive: false,
    });
    await Promise.race([
      checkingSavedPeer.promise,
      later.then(() => {
        throw new Error("The peer acknowledgment preceded the post-write check");
      }),
    ]);
    const written = await store.listByRecipient("recipient");
    expect(written.filter(({ id }) => id !== "plan-first").map(({ id }) => id)).toEqual(["peer"]);

    releaseAttachments.resolve();
    await expect(earlier).resolves.toMatchObject({ disposition: "queued" });
    await expect(planned.dispatched).resolves.toBe("turn_started");
    releasePeerCheck.resolve();
    await expect(later).resolves.toMatchObject({ status: "queued", messageId: "peer" });
  } finally {
    releaseAttachments.resolve();
    releasePeerCheck.resolve();
    await recipient.delivery.close();
    database.close();
  }

  const reopened = openDaemonDatabase(databaseOptions);
  const recovered = createRecipient({
    store: createSqliteAgentMessageQueueStore(reopened),
    running: false,
  });
  try {
    await recovered.delivery.start();
    await expect.poll(() => recovered.ids()).toEqual(["earlier"]);
    await recovered.endTurn();
    await expect.poll(() => recovered.ids()).toEqual(["earlier", "peer"]);
  } finally {
    await recovered.delivery.close();
    reopened.close();
  }
});

test("clearing the inbox rejects a direct send waiting on lazy attachments", async () => {
  const store = createMemoryAgentMessageQueueStore();
  const recipient = createRecipient({ store });
  const resolving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-first",
    text: "Plan first",
    sessionMode: "plan",
  });
  await recipient.tick();

  const send = recipient.delivery.sendDirect(
    {
      recipientId: "recipient",
      messageId: "withdrawn-direct",
      prompt: "Continue",
      text: "Continue",
      sessionMode: "bypassPermissions",
      resolveAttachments: async () => {
        resolving.resolve();
        await release.promise;
        return [];
      },
    },
    async () => {
      throw new Error("Withdrawn direct send must not dispatch");
    },
  );
  try {
    await Promise.race([
      resolving.promise,
      send.then(() => {
        throw new Error("Direct send finished before resolving attachments");
      }),
    ]);
    await recipient.delivery.clearRecipient("recipient");
    release.resolve();
    await expect(send).rejects.toMatchObject({
      name: "AbortError",
      message: "Agent message withdrawn",
    });
    expect(await store.listByRecipient("recipient")).toEqual([]);
  } finally {
    release.resolve();
    await Promise.allSettled([send]);
    await recipient.delivery.close();
  }
});

test("a direct provider switch does not coalesce a queued or Stop-held plan-mode message onto the target provider", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "claude-plan",
    text: "QUEUED_FOR_CLAUDE_ONLY",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.stop();
  await recipient.tick();

  let directSwitchCalls = 0;
  const result = await recipient.delivery.sendDirect(
    {
      recipientId: "recipient",
      messageId: "switch-codex",
      prompt: "DIRECT_SWITCH_TO_CODEX",
      text: "DIRECT_SWITCH_TO_CODEX",
      sessionMode: "plan",
      providerSwitch: { provider: "codex", modeId: "plan" },
    },
    async () => {
      directSwitchCalls += 1;
      return { disposition: "turn_started", started: Promise.resolve() };
    },
  );
  const queuedSwitch = expectQueuedReceipt(result);
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(directSwitchCalls).toBe(0);
  expect(recipient.sent.map(({ ids, mode, switchTo }) => ({ ids, mode, switchTo }))).toEqual([
    { ids: ["claude-plan"], mode: "plan", switchTo: undefined },
  ]);

  await recipient.endTurn();
  await expect(queuedSwitch.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.map(({ ids, mode, switchTo }) => ({ ids, mode, switchTo }))).toEqual([
    { ids: ["claude-plan"], mode: "plan", switchTo: undefined },
    { ids: ["switch-codex"], mode: "plan", switchTo: "codex" },
  ]);
  await recipient.delivery.close();
});

test("a direct provider switch does not steal an unheld collecting message onto the target provider", async () => {
  const recipient = createRecipient({ running: false });
  const queued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "claude-collecting",
    source: { kind: "agent-message", agentId: "worker" },
    text: "Collecting for current provider",
    activeTurnBehavior: "queue",
  });

  let directSwitchCalls = 0;
  const result = await recipient.delivery.sendDirect(
    {
      recipientId: "recipient",
      messageId: "switch-codex",
      prompt: "Switch now",
      text: "Switch now",
      providerSwitch: { provider: "codex" },
    },
    async () => {
      directSwitchCalls += 1;
      return { disposition: "turn_started", started: Promise.resolve() };
    },
  );
  const queuedSwitch = expectQueuedReceipt(result);
  await expect(queued.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(directSwitchCalls).toBe(0);
  expect(recipient.sent.map(({ ids, switchTo }) => ({ ids, switchTo }))).toEqual([
    { ids: ["claude-collecting"], switchTo: undefined },
  ]);

  await recipient.endTurn();
  await expect(queuedSwitch.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.map(({ ids, switchTo }) => ({ ids, switchTo }))).toEqual([
    { ids: ["claude-collecting"], switchTo: undefined },
    { ids: ["switch-codex"], switchTo: "codex" },
  ]);
  await recipient.delivery.close();
});

test("an explicit-mode direct or queued send does not retroactively promote an earlier implicit-mode queued message", async () => {
  const recipient = createRecipient();
  const implicit = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "implicit-1",
    text: "Run in existing mode",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  const direct = await recipient.person("Switch to bypass", "direct-bypass", {
    sessionMode: "bypassPermissions",
  });
  await expect(implicit.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(direct.prompt).toBeUndefined();
  expect(direct.result).toMatchObject({ disposition: "queued" });
  expect(recipient.sent).toEqual([
    {
      ids: ["implicit-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: undefined,
    },
  ]);

  await recipient.endTurn();
  expect(recipient.sent).toEqual([
    {
      ids: ["implicit-1"],
      behavior: "interrupt",
      idleOnly: false,
      mode: undefined,
    },
    {
      ids: ["direct-bypass"],
      behavior: "steer",
      idleOnly: true,
      mode: "bypassPermissions",
    },
  ]);

  // Ordinary queue draining also refuses to promote an earlier implicit-mode message.
  const implicitQueued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "implicit-2",
    text: "Stay in current mode",
    activeTurnBehavior: "queue",
  });
  const explicitQueued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "explicit-2",
    text: "Now enter plan",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.endTurn();
  await expect(implicitQueued.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.at(-1)).toMatchObject({
    ids: ["implicit-2"],
    idleOnly: true,
    mode: undefined,
  });

  await recipient.endTurn();
  await expect(explicitQueued.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.at(-1)).toMatchObject({
    ids: ["explicit-2"],
    idleOnly: true,
    mode: "plan",
  });
  await recipient.delivery.close();
});
