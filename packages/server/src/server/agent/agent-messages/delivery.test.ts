import {
  AgentModeUnavailableError,
  AgentTurnBusyError,
  AgentTurnChangedError,
} from "../agent-prompt.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { writeUploadedImage } from "../../file-upload/index.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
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

test("dispatch failures retry non-human messages with bounded backoff without holding them", async () => {
  const clock = createClock();
  const failed = new Error("provider rejected");
  const errors: unknown[] = [];
  const failures: Array<{ recipientId: string; ids: string[]; attempts: number }> = [];
  let shouldFail = true;
  const sent: string[][] = [];
  const store = createMemoryAgentMessageQueueStore();
  const delivery = createAgentMessageDelivery({
    store,
    schedule: clock.schedule,
    dispatch: async (request) => {
      if (shouldFail && request.messageIds.includes("bad")) throw failed;
      sent.push([...request.messageIds]);
      return "steered";
    },
    onError: (error) => {
      errors.push(error);
    },
    onDeliveryFailed: (report) => {
      failures.push({
        recipientId: report.recipientId,
        ids: report.messages.map((m) => m.id),
        attempts: report.attempts,
      });
    },
  });
  const message = {
    recipientId: "parent",
    source: { kind: "agent-message" as const, agentId: "worker" },
    text: "report",
  };
  const bad = await delivery.enqueue({ ...message, messageId: "bad" });
  clock.advance(2000);
  await vi.waitFor(() => {
    expect(errors).toEqual([failed]);
  });
  // Failed non-human message stays unheld and enters backoff rather than stranding behind a hold.
  expect(failures).toEqual([]);
  expect(await delivery.list("parent")).toMatchObject({
    held: false,
    items: [{ id: "bad", state: "queued", held: false }],
  });

  // Does not retry before the 5s backoff expires, then retries automatically and succeeds.
  shouldFail = false;
  clock.advance(4999);
  await Promise.resolve();
  expect(sent).toEqual([]);
  clock.advance(1);
  await expect(bad.dispatched).resolves.toBe("steered");
  expect(sent).toEqual([["bad"]]);
  expect(failures).toEqual([]);
  await delivery.close();
});

test("dispatch failures drop non-human messages after bounded backoff retries, report failure, and unblock later items", async () => {
  const clock = createClock();
  const failed = new Error("provider stuck");
  const errors: unknown[] = [];
  const failures: Array<{ recipientId: string; ids: string[]; attempts: number; error: unknown }> =
    [];
  const sent: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    dispatch: async (request) => {
      if (request.messageIds.includes("bad")) throw failed;
      sent.push([...request.messageIds]);
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
    onDeliveryFailed: (report) => {
      failures.push({
        recipientId: report.recipientId,
        ids: report.messages.map((m) => m.id),
        attempts: report.attempts,
        error: report.error,
      });
    },
  });
  const source = { kind: "agent-message" as const, agentId: "worker" };
  const bad = await delivery.enqueue({
    recipientId: "parent",
    source,
    text: "broken",
    messageId: "bad",
  });
  // Initial attempt (t=2s) fails -> retry 1 at +5s, retry 2 at +15s, retry 3 at +45s.
  clock.advance(2000);
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  expect(failures).toHaveLength(0);

  clock.advance(5000);
  await vi.waitFor(() => expect(errors).toHaveLength(2));
  expect(failures).toHaveLength(0);

  clock.advance(15_000);
  await vi.waitFor(() => expect(errors).toHaveLength(3));
  expect(failures).toHaveLength(0);

  // Enqueue a follow-up item in a different sessionMode group so it stays behind `bad`.
  const good = await delivery.enqueue({
    recipientId: "parent",
    source,
    text: "follow-up",
    messageId: "good",
    sessionMode: "auto",
  });

  // Final retry (+45s) exhausts budget: `bad` is discarded, sender failure reported, `good` delivers.
  clock.advance(45_000);
  await expect(bad.dispatched).rejects.toBe(failed);
  expect(errors).toHaveLength(4);
  await vi.waitFor(() =>
    expect(failures).toEqual([{ recipientId: "parent", ids: ["bad"], attempts: 4, error: failed }]),
  );

  clock.advance(2000);
  await expect(good.dispatched).resolves.toBe("turn_started");
  expect(sent).toEqual([["good"]]);
  await delivery.close();
});

test("dispatch failures retry both human prompts and non-human peers with bounded backoff without holding either", async () => {
  const clock = createClock();
  const failed = new Error("transient rpc error");
  let running = true;
  let failOnce = true;
  const listeners = new Set<(id: string) => void>();
  const errors: unknown[] = [];
  const sent: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      if (failOnce) {
        failOnce = false;
        throw failed;
      }
      sent.push([...request.messageIds]);
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
  });

  // Queue a human prompt and a peer message while a turn is running so they drain together on idle.
  const human = await delivery.enqueue({
    recipientId: "lead",
    text: "human instruction",
    messageId: "human-1",
    activeTurnBehavior: "queue",
  });
  const peer = await delivery.enqueue({
    recipientId: "lead",
    source: { kind: "agent-message", agentId: "worker" },
    text: "peer report",
    messageId: "peer-1",
  });

  // Turn finishes -> combined dispatch fails once.
  running = false;
  for (const listener of listeners) listener("lead");
  await vi.waitFor(() => expect(errors).toHaveLength(1));

  // Neither human prompt nor peer message is held; both retry together after backoff.
  const afterFailure = await delivery.list("lead");
  expect(afterFailure.held).toBe(false);
  const humanItem = afterFailure.items.find((item) => item.id === "human-1");
  const peerItem = afterFailure.items.find((item) => item.id === "peer-1");
  expect(humanItem?.held).toBe(false);
  expect(peerItem?.held).toBe(false);

  clock.advance(5000);
  await expect(Promise.all([human.dispatched, peer.dispatched])).resolves.toEqual([
    "turn_started",
    "turn_started",
  ]);
  expect(sent).toEqual([["human-1", "peer-1"]]);
  expect(await delivery.list("lead")).toEqual({ held: false, items: [] });
  await delivery.close();
});

test("promote ahead of a cooling-down peer preserves the peer retry timer, hasReadyFollowUp respects head backoff, and uninvolved human prompts are not held", async () => {
  const clock = createClock();
  let running = true;
  let failPeerOnce = true;
  const listeners = new Set<(id: string) => void>();
  const errors: unknown[] = [];
  const sent: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      if (failPeerOnce && request.messageIds.includes("peer-1")) {
        failPeerOnce = false;
        throw new Error("transient peer failure");
      }
      sent.push([...request.messageIds]);
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
  });

  // 1. Human prompt waits while a peer steer fails -> uninvolved human prompt stays unheld!
  const human = await delivery.enqueue({
    recipientId: "lead",
    text: "human waiting",
    messageId: "human-1",
    activeTurnBehavior: "queue",
  });
  const peer = await delivery.enqueue({
    recipientId: "lead",
    source: { kind: "agent-message", agentId: "worker" },
    text: "peer steer",
    messageId: "peer-1",
    activeTurnBehavior: "steer",
  });
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  const afterPeerFail = await delivery.list("lead");
  expect(afterPeerFail.items.find((i) => i.id === "human-1")?.held).toBe(false);
  expect(afterPeerFail.items.find((i) => i.id === "peer-1")?.held).toBe(false);

  // 2. Promote human-1 ahead of cooling-down peer-1 -> human-1 delivers and peer-1's retry timer is NOT stranded!
  await delivery.promote("lead", "human-1", "steer");
  await expect(human.dispatched).resolves.toBe("turn_started");
  expect(sent).toEqual([["human-1"]]);

  // 3. While peer-1 is cooling down at the head, even with a newer peer-2 behind it, hasReadyFollowUp stays false.
  running = false;
  const peer2 = await delivery.enqueue({
    recipientId: "lead",
    source: { kind: "agent-message", agentId: "worker" },
    text: "peer follow-up",
    messageId: "peer-2",
    sessionMode: "auto",
  });
  clock.advance(2000);
  await Promise.resolve();
  expect(delivery.hasReadyFollowUp("lead")).toBe(false);

  // After remaining 3s of the 5s backoff, peer-1 retries and succeeds, then peer-2 drains.
  clock.advance(3000);
  await expect(peer.dispatched).resolves.toBe("turn_started");
  // Wait for peer-1's post-dispatch store removal & rest() to arm peer-2's follow-up timer.
  await vi.waitFor(async () =>
    expect((await delivery.list("lead")).items.map((i) => i.id)).toEqual(["peer-2"]),
  );
  delivery.notifyTurnEnded("lead");
  await expect(peer2.dispatched).resolves.toBe("turn_started");
  expect(sent).toEqual([["human-1"], ["peer-1"], ["peer-2"]]);
  await delivery.close();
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

test("a deferred turn that resumes before admission leaves its message queued", async () => {
  const clock = createClock();
  let passive = true;
  let attempts = 0;
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => true,
    canSteerDeferredTurn: () => passive,
    dispatch: async (request) => {
      expect(request.idleOnly).toBe(true);
      expect(request.admit()).toBe(true);
      if (++attempts === 1) {
        passive = false;
        throw new AgentTurnBusyError("model resumed before admission");
      }
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const receipt = await delivery.enqueue({ recipientId: "parent", text: "wake up" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  clock.advance(2000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(attempts).toBe(1);
  expect(delivery.hasPending("parent")).toBe(true);

  passive = true;
  clock.advance(2000);
  await expect(receipt.dispatched).resolves.toBe("steered");
  expect(attempts).toBe(2);
  await delivery.close();
});

test("a mode change waits behind a passive deferred turn without dispatch attempts", async () => {
  const clock = createClock();
  let running = true;
  const sent: Array<{ ids: readonly string[]; sessionMode?: string }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    canSteerDeferredTurn: () => running,
    dispatch: async (request) => {
      sent.push({ ids: request.messageIds, sessionMode: request.sessionMode });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const receipt = await delivery.enqueue({
    recipientId: "parent",
    messageId: "review",
    text: "review",
    sessionMode: "plan",
  });
  // A later message without a mode keeps its place behind the one that asks for a mode.
  const later = await delivery.enqueue({
    recipientId: "parent",
    messageId: "later",
    text: "later",
  });
  for (let poll = 0; poll < 3; poll++) {
    await settle();
    clock.advance(2000);
  }
  await settle();
  expect(sent).toEqual([]);
  expect(delivery.hasPending("parent")).toBe(true);

  running = false;
  clock.advance(2000);
  await Promise.all([receipt.dispatched, later.dispatched]);
  expect(sent).toEqual([{ ids: ["review", "later"], sessionMode: "plan" }]);
  await delivery.close();
});

test("Stop during a passive wait rejects the pre-Stop admission and then auto-drains once idle", async () => {
  const clock = createClock();
  let running = true;
  let stop = (_recipientId: string) => {};
  const preparing = Promise.withResolvers<void>();
  const admitted: boolean[] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    canSteerDeferredTurn: () => running,
    onStop: (listener) => {
      stop = listener;
      return () => {};
    },
    dispatch: async (request) => {
      await preparing.promise;
      admitted.push(request.admit());
      if (!admitted.at(-1)) throw new Error("Queued agent message was withdrawn");
      return "steered";
    },
    onError: (error) => {
      throw error;
    },
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  let outcome = "pending";
  const receipt = await delivery.enqueue({ recipientId: "parent", text: "wake up" });
  void receipt.dispatched.then(
    (disposition) => (outcome = disposition),
    () => (outcome = "rejected"),
  );
  await settle();
  clock.advance(2000);
  await settle();

  // The Stop lands while the dispatch is in flight, voiding the pre-Stop step, then the turn settles.
  stop("parent");
  running = false;
  preparing.resolve();
  await settle();
  expect(admitted).toEqual([false]);
  expect(outcome).toBe("pending");
  expect(delivery.hasPending("parent")).toBe(true);

  // Once idle after Stop, the queued prompt auto-drains in a fresh post-Stop dispatch.
  clock.advance(2000);
  await settle();
  expect(admitted).toEqual([false, true]);
  expect(outcome).toBe("steered");
  expect(delivery.hasPending("parent")).toBe(false);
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

test("a queued message whose session mode the agent rejects is dropped alone and later messages still deliver", async () => {
  const clock = createClock();
  const store = createMemoryAgentMessageQueueStore();
  const sent: Array<{ ids: readonly string[]; mode?: string }> = [];
  const reported: unknown[] = [];
  const delivery = createAgentMessageDelivery({
    store,
    schedule: clock.schedule,
    dispatch: async (request) => {
      if (request.sessionMode === "code") {
        throw new AgentModeUnavailableError('Invalid Codex mode "code"');
      }
      sent.push({ ids: request.messageIds, mode: request.sessionMode });
      return "turn_started";
    },
    onError: (error) => {
      reported.push(error);
    },
  });
  const message = {
    recipientId: "agent",
    source: { kind: "agent-message" as const, agentId: "sender" },
    activeTurnBehavior: "queue" as const,
  };
  const bad = await delivery.enqueue({
    ...message,
    messageId: "bad",
    text: "bad",
    sessionMode: "code",
  });
  const rejection = expect(bad.dispatched).rejects.toBeInstanceOf(AgentModeUnavailableError);
  const good = await delivery.enqueue({ ...message, messageId: "good", text: "good" });
  clock.advance(2000);
  await rejection;
  clock.advance(2000);
  await good.dispatched;

  await delivery.close();
  expect(sent).toEqual([{ ids: ["good"], mode: undefined }]);
  expect(await store.listByRecipient("agent")).toEqual([]);
  expect(reported).toHaveLength(1);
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
      const admitted = await onAccepted();
      if (admitted === false) return false;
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
    canSteerDeferred?: boolean;
    outOfBand?: (prompt: AgentPromptInput) => boolean;
    store?: AgentMessageQueueStore;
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
    schedule: clock.schedule,
    isRunning: () => running,
    canSteer: () => options.canSteer ?? true,
    canSteerDeferredTurn: () => options.canSteerDeferred === true && running,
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
    sendHuman(activeTurnBehavior: "queue" | "steer" | "interrupt", messageId = `m${next++}`) {
      void delivery.enqueue({
        recipientId: "recipient",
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
    expectedBehavior: "queue",
    guidance:
      'Queued, not delivered yet. The agent is working and reads your message when its current turn ends. If the message cannot wait, send a short follow-up with activeTurnBehavior "interrupt" (it stops the turn and starts a new one). This agent\'s provider cannot steer, so "steer" also waits until the current turn ends. The follow-up carries this message ahead of it, so do not send this message again.',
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
    expectedBehavior: "queue",
    guidance:
      'Queued, not delivered yet. The agent is working and reads your message when its current turn ends. If the message cannot wait, send a short follow-up with activeTurnBehavior "interrupt" (it stops the turn and starts a new one). This agent\'s provider cannot steer, so "steer" also waits until the current turn ends. The follow-up carries this message ahead of it, so do not send this message again.',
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
  async (scenario) => {
    const { behavior, running, canSteer, guidance } = scenario;
    const expectedBehavior = "expectedBehavior" in scenario ? scenario.expectedBehavior : behavior;
    const recipient = createRecipient({ running, canSteer });
    const receipt = await recipient.delivery.enqueue({
      recipientId: "recipient",
      source: { kind: "agent-message", agentId: "sender" },
      text: "report",
      activeTurnBehavior: behavior,
    });
    expect({ behavior: receipt.activeTurnBehavior, guidance: receipt.guidance }).toEqual({
      behavior: expectedBehavior,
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

test("the provider receives every queued message in admission order while direct prompts run alone", async () => {
  const actions = ["queue", "steer", "interrupt", "person", "stop", "end-turn", "tick"] as const;
  const length = 5;
  for (let scenario = 0; scenario < actions.length ** length; scenario++) {
    const recipient = createRecipient();
    const queuedAdmitted: string[] = [];
    const personPrompts: string[] = [];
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
        personPrompts.push(`person-${step}`);
        await recipient.person(`person-${step}`, `person-${step}`);
      } else queuedAdmitted.push(recipient.send(action));
      await recipient.settle();
    }
    // Let every remaining message out: windows close, turns end, and a last prompt releases
    // whatever a Stop still holds.
    for (let i = 0; i < 4; i++) {
      await recipient.tick();
      await recipient.endTurn();
    }
    await recipient.person("last", "last");
    await recipient.endTurn();
    await recipient.tick();
    const personSet = new Set([...personPrompts, "last"]);
    expect(
      recipient.received.filter((id) => !personSet.has(id)),
      script.join(" → "),
    ).toEqual(queuedAdmitted);
    expect(
      recipient.received.filter((id) => personSet.has(id)),
      script.join(" → "),
    ).toEqual([...personPrompts, "last"]);
    expect(recipient.delivery.hasPending("recipient"), script.join(" → ")).toBe(false);
    await recipient.delivery.close();
  }
});

test("order and Stop auto-drain for every short interleaving while the provider is slow to answer", async () => {
  const actions = ["queue", "interrupt", "person", "stop", "tick", "hold", "answer"] as const;
  const length = 5;
  for (let scenario = 0; scenario < actions.length ** length; scenario++) {
    // The provider is offered waiting messages as commands, so closed windows line up queue
    // steps behind a dispatch the provider has not answered yet.
    const recipient = createRecipient({ outOfBand: () => false });
    const queuedAdmitted: string[] = [];
    const personPrompts: string[] = [];
    const script: string[] = [];
    let provider: ReturnType<typeof recipient.holdProviderAnswer> | undefined;
    let stoppedWhileHeld = false;
    const answer = async () => {
      // A turn that Stop canceled while it was starting never starts.
      if (stoppedWhileHeld) await provider?.refuse(new Error("run was canceled"));
      else await provider?.accept();
      provider = undefined;
      stoppedWhileHeld = false;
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
        stoppedWhileHeld = provider !== undefined;
        await recipient.stop();
      } else if (action === "person") {
        personPrompts.push(`person-${step}`);
        void recipient.person(`person-${step}`, `person-${step}`);
      } else {
        const id = recipient.sendHuman(action);
        queuedAdmitted.push(id);
      }
      await recipient.settle();
    }
    await answer();
    // Every remaining message must auto-drain on idle without any reopening human prompt.
    for (let i = 0; i < 6; i++) {
      await recipient.tick();
      await recipient.endTurn();
    }
    // A turn the provider refused is sent again, so each prompt counts where it last arrived.
    const arrived = recipient.received.filter(
      (id, index) => recipient.received.lastIndexOf(id) === index,
    );
    const personSet = new Set(personPrompts);
    expect(
      arrived.filter((id) => !personSet.has(id)),
      script.join(" → "),
    ).toEqual(queuedAdmitted);
    expect(
      arrived.filter((id) => personSet.has(id)),
      script.join(" → "),
    ).toEqual(personPrompts);
    expect(recipient.delivery.hasPending("recipient"), script.join(" → ")).toBe(false);
    expect((await recipient.delivery.list("recipient")).held, script.join(" → ")).toBe(false);
    await recipient.delivery.close();
  }
});

test("a person's prompt runs alone without sweeping the queued messages ahead of it", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "go-ahead");
  await recipient.tick();

  const { prompt, result } = await recipient.person("pause it", "person-1");
  expect(result).toMatchObject({ disposition: "turn_started" });
  expect(prompt).toBe("pause it");
  expect(recipient.delivery.hasPending("recipient")).toBe(true);

  await recipient.endTurn();
  expect(recipient.sent).toEqual([
    { ids: ["go-ahead"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);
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

test("Stop halts only the current turn and auto-drains queued human messages on idle", async () => {
  const recipient = createRecipient();
  recipient.sendHuman("queue", "go-ahead");
  await recipient.tick();

  // Stop settles the running turn to idle -> queued human prompt auto-drains without GUI action.
  await recipient.stop();
  expect(recipient.sent).toEqual([
    { ids: ["go-ahead"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);
  expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });

  // A subsequent human message admitted while the drained turn runs waits and drains on idle.
  recipient.sendHuman("queue", "later");
  await recipient.endTurn();
  expect(recipient.sent).toEqual([
    { ids: ["go-ahead"], behavior: "steer", idleOnly: true, mode: undefined },
    { ids: ["later"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);
  await recipient.delivery.close();
});

test("Stop auto-drains all queued messages (human, peer, notification, and change-request) in FIFO order on idle", async () => {
  const store = createMemoryAgentMessageQueueStore();
  const recipient = createRecipient({ store });
  const human = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "human-1",
    text: "Drain me after stop",
    activeTurnBehavior: "queue",
  });
  const peer = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "peer-1" },
    messageId: "peer-1",
    text: "Peer update",
    activeTurnBehavior: "queue",
  });
  const notif = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-notification", agentId: "child-1", title: "Child", event: "finished" },
    messageId: "notif-1",
    text: "Child finished",
    activeTurnBehavior: "queue",
  });
  const prUpdate = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "change-request-update", url: "https://github.com/frdminc/paseo/pull/16" },
    messageId: "pr-1",
    text: "CI passed",
    activeTurnBehavior: "queue",
  });

  // Stop halts only the active turn; once idle, all queued messages drain in FIFO order.
  await recipient.stop();
  await expect(
    Promise.all([human.dispatched, peer.dispatched, notif.dispatched, prUpdate.dispatched]),
  ).resolves.toEqual(["turn_started", "turn_started", "turn_started", "turn_started"]);
  expect(recipient.sent).toEqual([
    {
      ids: ["human-1", "peer-1", "notif-1", "pr-1"],
      behavior: "steer",
      idleOnly: true,
      mode: undefined,
    },
  ]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);
  expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });

  // A later peer message drains normally when the turn ends.
  const peerAfter = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "peer-2" },
    messageId: "peer-2",
    text: "Later peer message",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();
  await recipient.endTurn();
  await expect(peerAfter.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.at(-1)).toEqual({
    ids: ["peer-2"],
    behavior: "steer",
    idleOnly: true,
    mode: undefined,
  });
  await recipient.delivery.close();
});

test("Stop clears urgency on a peer interrupt and drains it passively on idle (#12576)", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  const first = recipient.send("interrupt", "first");
  await recipient.settle();
  recipient.send("interrupt", "second");
  await recipient.settle();
  expect(recipient.ids()).toEqual([first]);

  await recipient.stop();
  await provider.refuse(new Error("run was canceled before its turn started"));
  await recipient.tick();
  expect(recipient.sent.at(-1)).toEqual({
    ids: ["first", "second"],
    behavior: "steer",
    idleOnly: true,
    mode: undefined,
  });
  await recipient.delivery.close();
});

test("a queued human message auto-drains on Stop and a subsequent person's prompt runs alone", async () => {
  const recipient = createRecipient();
  recipient.sendHuman("queue", "go-ahead");
  await recipient.stop();
  expect(recipient.sent).toEqual([
    { ids: ["go-ahead"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);

  const { prompt } = await recipient.person("continue", "person-1");
  expect(prompt).toBe("continue");
  await recipient.endTurn();
  expect(recipient.sent).toEqual([
    { ids: ["go-ahead"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);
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

test("a person's direct prompt leaves older queued messages intact while preserving operation serialization", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  recipient.send("interrupt", "first");
  await recipient.settle();

  // older stays queued; the person's direct prompt runs after first starts without sweeping older.
  recipient.send("queue", "older");
  const person = recipient.person("stop and wait", "person-1");
  recipient.send("queue", "newer");
  await provider.accept();

  expect((await person).prompt).toBe("stop and wait");
  await recipient.tick();
  await recipient.endTurn();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["first"], ["older", "newer"]]);
  await recipient.delivery.close();
});

test("an interrupt sent after a person's prompt carries queued messages ahead of it", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  recipient.send("interrupt", "first");
  await recipient.settle();

  recipient.send("queue", "older");
  const person = recipient.person("stop and wait", "person-1");
  recipient.send("interrupt", "newer");
  await provider.accept();

  expect((await person).prompt).toBe("stop and wait");
  await recipient.settle();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["first"], ["older", "newer"]]);
  expect(recipient.sent[1]).toMatchObject({ behavior: "interrupt", idleOnly: false });
  await recipient.delivery.close();
});

test("a queue step already in line picks up an interrupt sent after a non-sweeping person's prompt", async () => {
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

  expect((await person).prompt).toBe("stop and wait");
  await recipient.settle();
  expect(recipient.received).toEqual(["first", "person-1", "older", "newer"]);
  await recipient.tick();
  await recipient.endTurn();
  expect(recipient.received).toEqual(["first", "person-1", "older", "newer", "newest"]);
  await recipient.delivery.close();
});

test("Stop clears urgency on an interrupt that was waiting for the provider and auto-drains both passively on idle", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  const first = recipient.sendHuman("interrupt", "first");
  await recipient.settle();
  recipient.sendHuman("interrupt", "second");
  await recipient.settle();
  expect(recipient.ids()).toEqual([first]);

  // Stop cancels the turn that was starting and strips urgency; both messages auto-drain passively on idle.
  await recipient.stop();
  await provider.refuse(new Error("run was canceled before its turn started"));
  await recipient.tick();
  expect(recipient.sent.at(-1)).toEqual({
    ids: ["first", "second"],
    behavior: "steer",
    idleOnly: true,
    mode: undefined,
  });
  expect(recipient.delivery.hasPending("recipient")).toBe(false);
  expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });
  await recipient.delivery.close();
});

test("an interrupt cleared by Stop drains passively on idle and a subsequent message follows in FIFO order", async () => {
  const recipient = createRecipient();
  const provider = recipient.holdProviderAnswer();
  recipient.sendHuman("interrupt", "first");
  await recipient.settle();
  recipient.sendHuman("interrupt", "second");
  await recipient.stop();
  await provider.refuse(new Error("run was canceled before its turn started"));
  await recipient.tick();
  expect(recipient.sent.at(-1)).toEqual({
    ids: ["first", "second"],
    behavior: "steer",
    idleOnly: true,
    mode: undefined,
  });

  recipient.sendHuman("queue", "later");
  await recipient.endTurn();
  expect(recipient.sent.at(-1)).toEqual({
    ids: ["later"],
    behavior: "steer",
    idleOnly: true,
    mode: undefined,
  });
  await recipient.delivery.close();
});

test("queued messages remain queued and unheld when the provider rejects a direct prompt, and drain on idle", async () => {
  const recipient = createRecipient();
  const report = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "report",
    text: "report",
  });

  let rejectStart!: (error: Error) => void;
  const started = new Promise<void>((_resolve, reject) => {
    rejectStart = reject;
  });
  void started.catch(() => undefined);
  const person = await recipient.person("hello", "person-1", { started });
  expect(person.result).toMatchObject({ disposition: "turn_started" });
  expect(person.prompt).toBe("hello");

  // Direct prompt fails to start while running: `report` stays queued and unheld.
  rejectStart(new Error("provider rejected the turn"));
  await recipient.settle();
  expect(recipient.sent).toEqual([]);
  expect(await recipient.delivery.list("recipient")).toMatchObject({
    held: false,
    items: [{ id: "report", state: "queued", held: false }],
  });

  // A subsequent human interrupt carries the older `report` ahead of it.
  recipient.sendHuman("interrupt", "pause");
  await recipient.settle();
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["report", "pause"]]);
  await expect(report.dispatched).resolves.toBe("turn_started");
  await recipient.delivery.close();
});

test("a person's prompt runs alone without sweeping the queue, including path prompts and commands", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "go-ahead");
  await recipient.tick();

  const path = await recipient.person(
    "/tmp/build.log is stale. Wait for my next prompt.",
    "person-1",
  );
  expect(path.prompt).toBe("/tmp/build.log is stale. Wait for my next prompt.");
  expect(recipient.delivery.hasPending("recipient")).toBe(true);

  recipient.send("queue", "report");
  await recipient.tick();
  for (const command of ["/compact", "  /goal pause", "/review focus on tests"]) {
    expect((await recipient.person(command, "person-2")).prompt).toBe(command);
  }
  expect(recipient.delivery.hasPending("recipient")).toBe(true);
  await recipient.endTurn();
  expect(recipient.ids()).toEqual(["go-ahead", "report"]);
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

test("withdrawing a peer message does not hold or stall an earlier human message", async () => {
  const recipient = createRecipient();
  recipient.sendHuman("queue", "older");

  // A later peer message arrives while the turn is running, then is withdrawn before turn end.
  recipient.send("queue", "update", "watcher");
  expect(
    recipient.delivery.withdrawPending(
      "recipient",
      (source) => source.kind === "agent-message" && source.agentId === "watcher",
    ),
  ).toBe(1);
  expect(recipient.delivery.hasPending("recipient")).toBe(true);
  expect((await recipient.delivery.list("recipient")).held).toBe(false);

  // Stop settles the running turn to idle -> `older` auto-drains cleanly without needing another prompt.
  await recipient.stop();
  expect(recipient.sent).toMatchObject([{ ids: ["older"], idleOnly: true }]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);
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

test("a person's direct send does not sweep queued non-agent messages while agent follow-ups stay isolated", async () => {
  const recipient = createRecipient();
  const queued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "queued-user",
    text: "First queued user message",
    activeTurnBehavior: "queue",
  });

  const direct = await recipient.person("Urgent follow-up", "direct-user");
  expect(direct.prompt).toBe("Urgent follow-up");
  expect(direct.prompt).toBe("Urgent follow-up");

  await recipient.endTurn();
  await expect(queued.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["queued-user"]]);
  await recipient.delivery.close();
});

test("Stop auto-drains a queued non-agent message on idle without needing a direct prompt", async () => {
  const recipient = createRecipient();
  const queued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "queued-user",
    text: "Queued before stop",
    activeTurnBehavior: "queue",
  });

  await recipient.stop();
  await expect(queued.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.map((dispatch) => dispatch.ids)).toEqual([["queued-user"]]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);
  expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });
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

test("a queued provider switch waits for idle even when the current turn is passive", async () => {
  const recipient = createRecipient({ canSteerDeferred: true });
  await recipient.queueSwitch("switch");
  recipient.send("queue", "after");
  await recipient.tick();
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  expect(recipient.sent.map(({ ids, switchTo }) => ({ ids, switchTo }))).toEqual([
    { ids: ["switch"], switchTo: "codex" },
  ]);
  await recipient.delivery.close();
});

test("a person's prompt to the running provider leaves both report and a queued switch in queue order", async () => {
  const recipient = createRecipient();
  recipient.send("queue", "report");
  await recipient.queueSwitch("switch");
  recipient.send("queue", "after");
  await recipient.tick();

  const now = await recipient.person("also this", "person-1");

  expect(now.prompt).toBe("also this");
  expect(recipient.sent).toEqual([]);
  await recipient.endTurn();
  await recipient.endTurn();
  await recipient.endTurn();
  expect(recipient.sent.map(({ ids, switchTo }) => ({ ids, switchTo }))).toEqual([
    { ids: ["report"], switchTo: undefined },
    { ids: ["switch"], switchTo: "codex" },
    { ids: ["after"], switchTo: undefined },
  ]);
  await recipient.delivery.close();
});

test("Stop auto-drains a queued provider switch once idle", async () => {
  const recipient = createRecipient();
  await recipient.queueSwitch("switch");
  await recipient.stop();

  expect(recipient.sent.map(({ ids, switchTo }) => ({ ids, switchTo }))).toEqual([
    { ids: ["switch"], switchTo: "codex" },
  ]);
  expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });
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

test("a direct broader-mode send runs alone without disturbing a queued plan-mode message", async () => {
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
  await recipient.settle();

  expect(direct.prompt).toBe("Edit files now");
  expect(direct.sessionMode).toBe("bypassPermissions");
  expect(direct.result).toMatchObject({ disposition: "turn_started" });
  expect(recipient.sent).toEqual([]);

  // Once the direct turn finishes, the queued plan-mode turn runs next.
  await recipient.endTurn();
  await expect(planned.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-1"],
      behavior: "steer",
      idleOnly: true,
      mode: "plan",
    },
  ]);
  expect(recipient.received).toEqual(["direct-1", "plan-1"]);
  expect(recipient.delivery.hasPending("recipient")).toBe(false);
  await recipient.delivery.close();
});

test("a direct plan-mode send runs alone without disturbing a queued broader-mode message", async () => {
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
  await recipient.settle();

  expect(direct.prompt).toBe("Now review read-only");
  expect(direct.sessionMode).toBe("plan");
  expect(direct.result).toMatchObject({ disposition: "turn_started" });
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  await expect(broad.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    {
      ids: ["broad-1"],
      behavior: "steer",
      idleOnly: true,
      mode: "bypassPermissions",
    },
  ]);
  expect(recipient.received).toEqual(["direct-plan", "broad-1"]);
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
    expectedMode: undefined,
  },
])(
  "a direct send does not coalesce with a queued message even when modes match ($name)",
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
    expect(direct.result).toMatchObject({ disposition: "turn_started" });
    expect(direct.prompt).toBe("Direct follow-up");
    expect(direct.sessionMode).toBe(expectedMode);
    expect(recipient.sent).toEqual([]);
    expect(recipient.delivery.hasPending("recipient")).toBe(true);

    await recipient.endTurn();
    await expect(queued.dispatched).resolves.toBe("turn_started");
    expect(recipient.sent).toEqual([
      { ids: ["queued-1"], behavior: "steer", idleOnly: true, mode: queuedMode },
    ]);
    await recipient.delivery.close();
  },
);

test("multiple queued messages across a mode boundary stay separate after a direct send", async () => {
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
  await recipient.settle();

  expect(direct.prompt).toBe("Edit third");
  expect(direct.sessionMode).toBe("bypassPermissions");
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.endTurn();
  await expect(broad.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    { ids: ["plan-1"], behavior: "steer", idleOnly: true, mode: "plan" },
    { ids: ["broad-1"], behavior: "steer", idleOnly: true, mode: "bypassPermissions" },
  ]);
  expect(recipient.received).toEqual(["direct-broad", "plan-1", "broad-1"]);
  await recipient.delivery.close();
});

test("a direct send with unset mode preserves existing mode boundaries in the queue", async () => {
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

  const direct = await recipient.person("Follow up", "direct-unset");
  await recipient.settle();

  expect(direct.prompt).toBe("Follow up");
  expect(direct.sessionMode).toBeUndefined();
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.endTurn();
  await expect(broad.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.map(({ ids, mode }) => ({ ids, mode }))).toEqual([
    { ids: ["plan-1"], mode: "plan" },
    { ids: ["broad-1"], mode: "bypassPermissions" },
  ]);
  await recipient.delivery.close();
});

test("a direct send behind a queued non-agent slash command runs immediately and leaves the command queued", async () => {
  const recipient = createRecipient();
  const command = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "cmd-1",
    text: "/review",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  const direct = await recipient.person("Summarize findings", "direct-1");
  await recipient.settle();

  expect(direct.prompt).toBe("Summarize findings");
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  await expect(command.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent.map(({ ids }) => ids)).toEqual([["cmd-1"]]);
  await recipient.delivery.close();
});

test("an agent urgent interrupt with a conflicting mode does not merge a queued plan-mode agent message", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "sender" },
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

test("Stop auto-drains a queued plan-mode message without coalescing a later broader-mode direct send", async () => {
  const recipient = createRecipient();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "plan-held",
    text: "Plan before stop",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  await recipient.stop();
  await expect(planned.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    {
      ids: ["plan-held"],
      behavior: "steer",
      idleOnly: true,
      mode: "plan",
    },
  ]);

  const direct = await recipient.person("Edit after stop", "direct-after-stop", {
    sessionMode: "bypassPermissions",
  });
  await recipient.settle();
  expect(direct.prompt).toBe("Edit after stop");
  expect(direct.sessionMode).toBe("bypassPermissions");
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

test("a direct broader-mode send runs alone without disturbing a plan-mode dispatch returned to the queue after busy rejection", async () => {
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
  // A later message admitted while direct-1 runs waits in the queue.
  const later = await delivery.enqueue({
    recipientId: "recipient",
    messageId: "later-1",
    text: "Later message",
    sessionMode: "default",
    activeTurnBehavior: "queue",
  });

  // First attempt fails with AgentTurnBusyError and hands plan-1 back; direct-1 runs alone without coalescing.
  busy = true;
  finishFirstAttempt();
  const directResult = await directPromise;
  expect(directResult).toMatchObject({ disposition: "turn_started" });
  expect(directPrompts).toEqual(["Edit now"]);
  expect(dispatched).toEqual([]);

  busy = false;
  wake("recipient");
  await expect(planned.dispatched).resolves.toBe("turn_started");
  expect(dispatched).toEqual([{ ids: ["plan-1"], mode: "plan" }]);

  busy = false;
  wake("recipient");
  await expect(later.dispatched).resolves.toBe("turn_started");
  expect(dispatched).toEqual([
    { ids: ["plan-1"], mode: "plan" },
    { ids: ["later-1"], mode: "default" },
  ]);
  await delivery.close();
});

test("a direct send runs immediately while keeping queued messages and a queued provider switch in order", async () => {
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
  await recipient.settle();

  expect(direct.prompt).toBe("Edit on current provider");
  expect(direct.sessionMode).toBe("bypassPermissions");
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await recipient.endTurn();
  await recipient.endTurn();
  expect(recipient.sent.map(({ ids, mode, switchTo }) => ({ ids, mode, switchTo }))).toEqual([
    { ids: ["plan-1"], mode: "plan", switchTo: undefined },
    { ids: ["switch"], mode: undefined, switchTo: "codex" },
    { ids: ["after"], mode: undefined, switchTo: undefined },
  ]);
  await recipient.delivery.close();
});

test("retrying a direct provider switch that is already queued returns its queued receipt without duplicating or interrupting", async () => {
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
      providerSwitch: { provider: "codex", modeId: "bypassPermissions" },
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
      providerSwitch: { provider: "codex", modeId: "bypassPermissions" },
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
        providerSwitch: { provider: "codex", modeId: "bypassPermissions" },
        fingerprint: "fp-different",
      },
      async () => ({ disposition: "turn_started", started: Promise.resolve() }),
    ),
  ).rejects.toThrow("agent_request_key_conflict");

  await recipient.endTurn();
  await expect(firstReceipt.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    { ids: ["plan-1"], behavior: "interrupt", idleOnly: false, mode: "plan" },
    {
      ids: ["direct-retry"],
      behavior: "steer",
      idleOnly: true,
      mode: "bypassPermissions",
      switchTo: "codex",
    },
  ]);
  await recipient.delivery.close();
});

test("lazy direct-send attachments resolve only when queued behind a switch target and preserve order ahead of concurrent arrivals", async () => {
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
      providerSwitch: { provider: "codex", modeId: "bypassPermissions" },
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
  expect(recipient.sent.map(({ ids, mode, switchTo }) => ({ ids, mode, switchTo }))).toEqual([
    { ids: ["plan-1"], mode: "plan", switchTo: undefined },
    { ids: ["direct-img"], mode: "bypassPermissions", switchTo: "codex" },
    { ids: ["later-1"], mode: "default", switchTo: undefined },
  ]);
  await recipient.delivery.close();
});

test("a direct provider switch does not coalesce a queued plan-mode message onto the target provider while stopping", async () => {
  const recipient = createRecipient();
  const admission = recipient.holdAdmission();
  const planned = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "claude-plan",
    text: "QUEUED_FOR_CLAUDE_ONLY",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  // Stop settles the running turn while admission is paused, leaving claude-plan queued in FIFO ahead of the switch.
  void recipient.stop();
  await recipient.settle();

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
  await admission.release();
  await expect(planned.dispatched).resolves.toBe("turn_started");
  await expect(queuedSwitch.dispatched).resolves.toBe("turn_started");
  await recipient.settle();

  expect(directSwitchCalls).toBe(0);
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

test("an explicit-mode direct send runs alone while queued implicit-mode items still separate on drain", async () => {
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
  await recipient.settle();

  expect(direct.prompt).toBe("Switch to bypass");
  expect(direct.sessionMode).toBe("bypassPermissions");
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  await expect(implicit.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    { ids: ["implicit-1"], behavior: "steer", idleOnly: true, mode: undefined },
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

test.each(["steer", "interrupt"] as const)(
  "a person's direct %s does not sweep queued finish notices or user-queued items and leaves them to dispatch after the turn settles",
  async (behavior) => {
    const recipient = createRecipient();
    const finishNotice = await recipient.delivery.enqueue({
      recipientId: "recipient",
      messageId: "notif-1",
      source: {
        kind: "agent-notification",
        agentId: "child-1",
        title: "Worker",
        event: "finished",
      },
      text: "Child finished work.",
      activeTurnBehavior: "queue",
    });
    const userQueued = await recipient.delivery.enqueue({
      recipientId: "recipient",
      messageId: "user-q1",
      text: "User follow-up queued",
      activeTurnBehavior: "queue",
    });
    await recipient.tick();

    const prompts: AgentPromptInput[] = [];
    const direct = await recipient.delivery.sendDirect(
      {
        recipientId: "recipient",
        prompt: "Focus on auth.ts first",
        messageId: "direct-1",
        activeTurnBehavior: behavior,
      },
      async (joined) => {
        prompts.push(joined.prompt);
        return behavior === "steer"
          ? { disposition: "steered" as const }
          : { disposition: "turn_started" as const, started: Promise.resolve() };
      },
    );

    expect(direct).toMatchObject({
      disposition: behavior === "steer" ? "steered" : "turn_started",
    });
    expect(prompts).toEqual(["Focus on auth.ts first"]);

    // Both queued items stay intact in the queue and nothing dispatched into the running turn.
    expect(recipient.sent).toEqual([]);
    expect(await recipient.delivery.list("recipient")).toMatchObject({
      held: false,
      items: [
        { id: "notif-1", state: "queued" },
        { id: "user-q1", state: "queued" },
      ],
    });

    // After the turn settles, the queued items dispatch normally in FIFO order.
    await recipient.endTurn();
    await expect(Promise.all([finishNotice.dispatched, userQueued.dispatched])).resolves.toEqual([
      "turn_started",
      "turn_started",
    ]);
    expect(recipient.sent).toEqual([
      {
        ids: ["notif-1", "user-q1"],
        behavior: "steer",
        idleOnly: true,
        mode: undefined,
      },
    ]);
    expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });
    await recipient.delivery.close();
  },
);

test("Stop after an unread direct steer auto-drains both human prompts and agent notifications in FIFO order on idle", async () => {
  const recipient = createRecipient();
  const humanQueued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "human-stop",
    text: "Human follow-up",
    activeTurnBehavior: "queue",
  });
  const finishNotice = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "notif-stop",
    source: {
      kind: "agent-notification",
      agentId: "child-1",
      title: "Worker",
      event: "finished",
    },
    text: "Subagent report",
    activeTurnBehavior: "queue",
  });
  await recipient.tick();

  const prompts: AgentPromptInput[] = [];
  await recipient.delivery.sendDirect(
    {
      recipientId: "recipient",
      prompt: "Unread steer",
      messageId: "direct-steer",
      activeTurnBehavior: "steer",
    },
    async (joined) => {
      prompts.push(joined.prompt);
      return { disposition: "steered" as const };
    },
  );
  expect(prompts).toEqual(["Unread steer"]);

  // Stop settles to idle: both human prompt and finish notice drain automatically in FIFO order.
  await recipient.stop();
  await expect(Promise.all([humanQueued.dispatched, finishNotice.dispatched])).resolves.toEqual([
    "turn_started",
    "turn_started",
  ]);
  expect(recipient.sent).toMatchObject([{ ids: ["human-stop", "notif-stop"], idleOnly: true }]);
  expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });
  await recipient.delivery.close();
});

test("a queued human prompt after Stop auto-drains on idle without leaving held=true", async () => {
  const store = createMemoryAgentMessageQueueStore();
  const recipient = createRecipient({ store });
  const queued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "held-human",
    text: "Queued human prompt",
    activeTurnBehavior: "queue",
  });
  await recipient.stop();
  await expect(queued.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    { ids: ["held-human"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);
  expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });
  await recipient.delivery.close();
});

test("parallel finish notifications with activeTurnBehavior steer batch within the 2-second quiet window into one steer", async () => {
  const recipient = createRecipient();
  const child1 = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "finish-1",
    source: { kind: "agent-notification", agentId: "c1", title: "Child 1", event: "finished" },
    text: "Child 1 finished",
    activeTurnBehavior: "steer",
  });
  await recipient.tick(1000);
  expect(recipient.sent).toEqual([]);

  const child2 = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "finish-2",
    source: { kind: "agent-notification", agentId: "c2", title: "Child 2", event: "finished" },
    text: "Child 2 finished",
    activeTurnBehavior: "steer",
  });
  await recipient.tick(1999);
  expect(recipient.sent).toEqual([]);

  await recipient.tick(1);
  await Promise.all([
    expect(child1.dispatched).resolves.toBe("turn_started"),
    expect(child2.dispatched).resolves.toBe("turn_started"),
  ]);
  expect(recipient.sent).toEqual([
    { ids: ["finish-1", "finish-2"], behavior: "steer", idleOnly: false, mode: undefined },
  ]);
  await recipient.delivery.close();
});

test("agent and finish steers never sweep human-queued items ahead of them while still carrying earlier agent-queued items", async () => {
  const recipient = createRecipient();
  const humanQueued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "human-q1",
    text: "Wait until turn finishes",
    activeTurnBehavior: "queue",
  });
  const agentQueued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "agent-q1",
    source: { kind: "agent-message", agentId: "worker" },
    text: "Prior agent note",
    activeTurnBehavior: "queue",
  });
  const finishSteer = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "finish-1",
    source: { kind: "agent-notification", agentId: "worker", event: "finished" },
    text: "Worker finished",
    activeTurnBehavior: "steer",
  });

  await recipient.tick(2000);
  await Promise.all([
    expect(agentQueued.dispatched).resolves.toBe("turn_started"),
    expect(finishSteer.dispatched).resolves.toBe("turn_started"),
  ]);
  // Human-queued item stayed intact while the agent/finish batch steered.
  expect(recipient.sent).toEqual([
    { ids: ["agent-q1", "finish-1"], behavior: "steer", idleOnly: false, mode: undefined },
  ]);
  expect(await recipient.delivery.list("recipient")).toMatchObject({
    held: false,
    items: [{ id: "human-q1", state: "queued" }],
  });

  await recipient.endTurn();
  await expect(humanQueued.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent[1]).toEqual({
    ids: ["human-q1"],
    behavior: "steer",
    idleOnly: true,
    mode: undefined,
  });
  await recipient.delivery.close();
});

test("a non-steering provider keeps agent and finish steers queued until turn end instead of interrupting", async () => {
  const recipient = createRecipient({ running: true, canSteer: false });
  const finish = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "finish-acp",
    source: { kind: "agent-notification", agentId: "c1", event: "finished" },
    text: "Finished",
    activeTurnBehavior: "steer",
  });
  expect(finish.activeTurnBehavior).toBe("queue");

  await recipient.tick(10_000);
  expect(recipient.sent).toEqual([]);

  await recipient.endTurn();
  await expect(finish.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    { ids: ["finish-acp"], behavior: "steer", idleOnly: true, mode: undefined },
  ]);
  await recipient.delivery.close();
});

test("deliver preserves queued batches across AgentTurnBusyError on steer and transient AbortError / RPC errors", async () => {
  const clock = createClock();
  let running = true;
  const listeners = new Set<(id: string) => void>();
  const errors: unknown[] = [];
  const store = createMemoryAgentMessageQueueStore();
  let mode: "busy_steer" | "abort_timeout" | "rpc_error" | "ok" = "busy_steer";
  const sent: Array<{ ids: readonly string[]; idleOnly: boolean }> = [];
  const delivery = createAgentMessageDelivery({
    store,
    schedule: clock.schedule,
    isRunning: () => running,
    canSteer: () => true,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      if (mode === "busy_steer") throw new AgentTurnBusyError("Codex compacting");
      if (mode === "abort_timeout")
        throw Object.assign(new Error("codex run did not start within 120 seconds"), {
          name: "AbortError",
        });
      if (mode === "rpc_error") throw new Error("turn/steer RPC rejected");
      if (!request.admit()) throw new Error("not admitted");
      sent.push({ ids: request.messageIds, idleOnly: request.idleOnly });
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
  });

  // 1. AgentTurnBusyError while idleOnly=false downgrades steer to queue cleanly without holding.
  const first = await delivery.enqueue({
    recipientId: "agent",
    messageId: "steer-1",
    source: { kind: "agent-message", agentId: "worker" },
    text: "Check this",
    activeTurnBehavior: "steer",
  });
  await vi.waitFor(async () => {
    expect(await delivery.list("agent")).toMatchObject({
      held: false,
      items: [{ id: "steer-1", state: "queued", urgency: null }],
    });
  });

  // 2. AbortError (120s timeout) preserves non-human batch without holding and enters backoff.
  running = false;
  mode = "abort_timeout";
  for (const listener of listeners) listener("agent");
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  expect(await delivery.list("agent")).toMatchObject({
    held: false,
    items: [{ id: "steer-1", state: "queued", held: false }],
  });

  // 3. RPC error on retry also preserves batch unheld instead of discarding immediately.
  mode = "rpc_error";
  const second = await delivery.enqueue({
    recipientId: "agent",
    messageId: "msg-2",
    source: { kind: "agent-message", agentId: "worker" },
    text: "Follow-up",
    activeTurnBehavior: "steer",
  });
  await vi.waitFor(() => expect(errors).toHaveLength(2));
  expect(await delivery.list("agent")).toMatchObject({
    held: false,
    items: [
      { id: "steer-1", state: "queued", held: false },
      { id: "msg-2", state: "queued", held: false },
    ],
  });

  // 4. Explicit promote (Send now) overrides backoff and delivers all preserved messages cleanly.
  mode = "ok";
  await delivery.promote("agent", "msg-2", "steer");
  await Promise.all([
    expect(first.dispatched).resolves.toBe("turn_started"),
    expect(second.dispatched).resolves.toBe("turn_started"),
  ]);
  expect(sent).toEqual([{ ids: ["steer-1", "msg-2"], idleOnly: false }]);
  await delivery.close();
});

test("promote (Send now) with steer on a non-steering provider still replaces the running turn", async () => {
  const sent: Array<{ ids: readonly string[]; behavior: string; replaceRunning: boolean }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    isRunning: () => true,
    canSteer: () => false,
    dispatch: async (request) => {
      sent.push({
        ids: request.messageIds,
        behavior: request.activeTurnBehavior,
        replaceRunning: request.replaceRunning,
      });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const userQueued = await delivery.enqueue({
    recipientId: "acp-agent",
    messageId: "human-q1",
    text: "User queued prompt",
    activeTurnBehavior: "queue",
  });
  const finishQueued = await delivery.enqueue({
    recipientId: "acp-agent",
    messageId: "finish-q1",
    source: { kind: "agent-notification", agentId: "worker", event: "finished" },
    text: "Worker finished",
    activeTurnBehavior: "steer",
  });

  // Auto finish steer fell back to queue on non-steering ACP; nothing sent yet.
  expect(sent).toEqual([]);

  // Human clicks "Send now" (promote with composer default "steer") on human-q1 and later finish-q1.
  await expect(delivery.promote("acp-agent", "human-q1", "steer")).resolves.toMatchObject({
    status: "promoted",
  });
  await expect(userQueued.dispatched).resolves.toBe("turn_started");
  expect(sent[0]).toEqual({ ids: ["human-q1"], behavior: "steer", replaceRunning: true });

  await expect(delivery.promote("acp-agent", "finish-q1", "steer")).resolves.toMatchObject({
    status: "promoted",
  });
  await expect(finishQueued.dispatched).resolves.toBe("turn_started");
  expect(sent[1]).toEqual({ ids: ["finish-q1"], behavior: "steer", replaceRunning: true });

  await delivery.close();
});

test("agent interrupt leaves human-queued messages intact while interrupting the running turn", async () => {
  const recipient = createRecipient({ running: true });
  const humanQueued = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "human-q1",
    text: "Wait for turn end",
    activeTurnBehavior: "queue",
  });
  const agentInterrupt = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "agent-int",
    source: { kind: "agent-message", agentId: "lead", title: "Lead" },
    text: "Stop and switch now",
    activeTurnBehavior: "interrupt",
  });

  await expect(agentInterrupt.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent).toEqual([
    { ids: ["agent-int"], behavior: "interrupt", idleOnly: false, mode: undefined },
  ]);
  expect((await recipient.delivery.list("recipient")).items.map((item) => item.id)).toEqual([
    "human-q1",
  ]);

  await recipient.endTurn();
  await expect(humanQueued.dispatched).resolves.toBe("turn_started");
  expect(recipient.sent[1]).toEqual({
    ids: ["human-q1"],
    behavior: "steer",
    idleOnly: true,
    mode: undefined,
  });
  await recipient.delivery.close();
});

test("finish notice after waiting human message does not demote phase to collecting or overtake human order on idle", async () => {
  const clock = createClock();
  let running = true;
  let notifyTurnEnd: ((recipientId: string) => void) | undefined;
  const sent: Array<{ ids: readonly string[]; idleOnly: boolean }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    canSteer: () => true,
    subscribe: (listener) => {
      notifyTurnEnd = listener;
      return () => {
        notifyTurnEnd = undefined;
      };
    },
    dispatch: async (request) => {
      sent.push({ ids: request.messageIds, idleOnly: request.idleOnly });
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const humanQueued = await delivery.enqueue({
    recipientId: "parent",
    messageId: "human-q1",
    sessionMode: "plan",
    text: "Human waits in plan mode",
    activeTurnBehavior: "queue",
  });
  const finishNotice = await delivery.enqueue({
    recipientId: "parent",
    messageId: "finish-1",
    source: { kind: "agent-notification", agentId: "worker", event: "finished" },
    text: "Worker finished",
    sessionMode: "bypassPermissions",
    activeTurnBehavior: "steer",
  });

  // Turn ends 200ms later (well before the 2s quiet window): human-q1 dispatches immediately,
  // before finish-1, without waiting for the quiet timer or getting overtaken.
  clock.advance(200);
  expect(sent).toEqual([]);
  running = false;
  notifyTurnEnd?.("parent");
  await expect(humanQueued.dispatched).resolves.toBe("turn_started");
  expect(sent[0]).toEqual({ ids: ["human-q1"], idleOnly: true });

  // finish-1 follows after human-q1 settles (not ahead of it).
  notifyTurnEnd?.("parent");
  await expect(finishNotice.dispatched).resolves.toBe("turn_started");
  expect(sent[1]).toEqual({ ids: ["finish-1"], idleOnly: true });

  await delivery.close();
});

test("unheld sendDirect does not block a rescue interrupt behind a stalled turn start", async () => {
  let resolveStart!: () => void;
  const stalledStart = new Promise<void>((resolve) => {
    resolveStart = resolve;
  });
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    isRunning: () => false,
    awaitStart: async (_recipientId, started) => await started,
    dispatch: async () => "turn_started",
    onError: (error) => {
      throw error;
    },
  });

  const first = await delivery.sendDirect(
    {
      recipientId: "agent",
      messageId: "direct-1",
      prompt: "First turn",
      text: "First turn",
      fingerprint: "human:direct-1",
    },
    async () => ({ disposition: "turn_started" as const, started: stalledStart }),
  );
  expect(first.disposition).toBe("turn_started");

  // Even while the first direct send's `started` promise is still stalled, a rescue interrupt
  // runs immediately instead of deadlocking behind `awaitStart`.
  const rescue = await delivery.sendDirect(
    {
      recipientId: "agent",
      messageId: "rescue-2",
      prompt: "Rescue interrupt",
      text: "Rescue interrupt",
      fingerprint: "human:rescue-2",
      activeTurnBehavior: "interrupt",
    },
    async () => ({ disposition: "turn_started" as const, started: Promise.resolve() }),
  );
  expect(rescue.disposition).toBe("turn_started");

  resolveStart();
  await delivery.close();
});

test("Stop never leaves lingering held flags on pre-Stop human or post-Stop agent messages", async () => {
  const recipient = createRecipient({ running: true });
  const preStop = recipient.sendHuman("queue", "pre-stop");
  await recipient.stop();
  // `pre-stop` auto-drains on idle and starts a fresh turn without ever setting held=true.
  expect((await recipient.delivery.list("recipient")).held).toBe(false);
  expect(recipient.ids()).toEqual([preStop]);

  // Post-Stop agent message drains cleanly once that turn finishes.
  const postStop = recipient.send("queue", "post-stop");
  await recipient.tick();
  await recipient.endTurn();
  expect(recipient.ids()).toEqual([preStop, postStop]);
  expect(await recipient.delivery.list("recipient")).toEqual({ held: false, items: [] });
  await recipient.delivery.close();
});

test("finish notices under a waiting human message still honor the 10-second collecting cap", async () => {
  const clock = createClock();
  const sent: Array<{ ids: readonly string[]; behavior: string; idleOnly: boolean }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => true,
    canSteer: () => true,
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

  await delivery.enqueue({
    recipientId: "parent",
    messageId: "human-q1",
    text: "Human waits",
    activeTurnBehavior: "queue",
  });

  // Enqueue finish notices every 1.5s while the turn stays running: the 2s quiet timer keeps
  // resetting, so only the 10s collecting cap releases them into the running turn.
  const finishIds: string[] = [];
  for (let i = 0; i < 7; i++) {
    const id = `finish-${i + 1}`;
    finishIds.push(id);
    await delivery.enqueue({
      recipientId: "parent",
      messageId: id,
      source: { kind: "agent-notification", agentId: `worker-${i + 1}`, event: "finished" },
      text: `Worker ${i + 1} finished`,
      activeTurnBehavior: "steer",
    });
    clock.advance(1500);
  }
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(sent).toEqual([
    {
      ids: finishIds,
      behavior: "steer",
      idleOnly: false,
    },
  ]);
  expect((await delivery.list("parent")).items.map((item) => item.id)).toEqual(["human-q1"]);

  await delivery.close();
});

test("hasPending excludes agent-notification items only when includeNotifications is false", async () => {
  const recipient = createRecipient({ running: true });
  await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "notice-1",
    source: { kind: "agent-notification", agentId: "child", event: "finished" },
    text: "Child finished.",
    activeTurnBehavior: "queue",
  });
  await recipient.settle();

  expect(recipient.delivery.hasPending("recipient")).toBe(true);
  expect(recipient.delivery.hasPending("recipient", { includeNotifications: true })).toBe(true);
  expect(recipient.delivery.hasPending("recipient", { includeNotifications: false })).toBe(false);

  // Adding a real prompt alongside the notification makes includeNotifications: false true.
  await recipient.send("queue", "Real work");
  await recipient.settle();
  expect(recipient.delivery.hasPending("recipient")).toBe(true);
  expect(recipient.delivery.hasPending("recipient", { includeNotifications: false })).toBe(true);

  await recipient.delivery.close();
});

test("offerOutOfBand asks before marking dispatching, awaits markDispatching before running, and aborts on store failure", async () => {
  const clock = createClock();
  const baseStore = createMemoryAgentMessageQueueStore();
  let markDispatchingCalls = 0;
  let failNextMark = false;
  let slowMarkGate: Promise<void> | null = null;
  let releaseSlowMark: (() => void) | null = null;
  const order: string[] = [];
  const store = {
    ...baseStore,
    markDispatching: async (...args: Parameters<typeof baseStore.markDispatching>) => {
      markDispatchingCalls += 1;
      order.push("mark:start");
      if (failNextMark) {
        failNextMark = false;
        throw new Error("disk full");
      }
      if (slowMarkGate) {
        const gate = slowMarkGate;
        slowMarkGate = null;
        await gate;
      }
      const result = await baseStore.markDispatching(...args);
      order.push("mark:done");
      return result;
    },
  };
  const changes: string[] = [];
  const errors: unknown[] = [];
  let declinedOfferDone!: () => void;
  const declinedOfferSeen = new Promise<void>((resolve) => {
    declinedOfferDone = resolve;
  });
  let handlerRunCalls = 0;

  let running = true;
  const dispatched: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store,
    schedule: clock.schedule,
    isRunning: () => running,
    tryRunOutOfBand: async (request, onAccepted) => {
      const text = String(request.prompt).trim();
      if (text !== "/handled") {
        declinedOfferDone();
        return false;
      }
      const admitted = await onAccepted();
      if (admitted === false) return false;
      handlerRunCalls += 1;
      order.push("handler:run");
      return true;
    },
    dispatch: async (request) => {
      dispatched.push([...request.messageIds]);
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  delivery.onChange((recipientId) => {
    changes.push(recipientId);
  });

  // 1. Declined offer never marks dispatching and emits no extra change event.
  await delivery.enqueue({
    recipientId: "parent",
    messageId: "normal-1",
    text: "Normal user follow-up",
    activeTurnBehavior: "queue",
  });
  await declinedOfferSeen;
  expect(markDispatchingCalls).toBe(0);
  expect(changes).toHaveLength(1);
  expect((await delivery.list("parent")).items).toMatchObject([
    { id: "normal-1", state: "queued" },
  ]);

  // 2. Store failure during markDispatching aborts before handler runs and keeps the item queued,
  //    so it still dispatches cleanly at the next turn end.
  failNextMark = true;
  const failedOobReceipt = await delivery.enqueue({
    recipientId: "parent-fail",
    messageId: "oob-fail",
    text: "/handled",
    activeTurnBehavior: "queue",
  });
  await vi.waitFor(() => expect(errors.length).toBeGreaterThanOrEqual(1));
  expect(handlerRunCalls).toBe(0);
  expect((await delivery.list("parent-fail")).items).toMatchObject([
    { id: "oob-fail", state: "queued" },
  ]);

  running = false;
  delivery.notifyTurnEnded("parent-fail");
  await expect(failedOobReceipt.dispatched).resolves.toBe("turn_started");
  expect(dispatched).toContainEqual(["oob-fail"]);
  running = true;

  // 3. Accepted offer strictly finishes awaiting markDispatching BEFORE running the provider handler.
  order.length = 0;
  slowMarkGate = new Promise<void>((resolve) => {
    releaseSlowMark = resolve;
  });
  const acceptedReceipt = await delivery.enqueue({
    recipientId: "parent-ok",
    messageId: "oob-ok",
    text: "/handled",
    activeTurnBehavior: "queue",
  });
  await vi.waitFor(() => expect(order).toContain("mark:start"));
  expect(handlerRunCalls).toBe(0);
  releaseSlowMark!();
  await expect(acceptedReceipt.dispatched).resolves.toBe("out_of_band");
  expect(order).toEqual(["mark:start", "mark:done", "handler:run"]);

  await delivery.close();
});

test("promote reports only the host-determined dispatched batch when sessionMode splits a promoted prefix", async () => {
  const recipient = createRecipient({ running: true });
  const first = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "mode-a",
    text: "Plan first",
    sessionMode: "plan",
    activeTurnBehavior: "queue",
  });
  const second = await recipient.delivery.enqueue({
    recipientId: "recipient",
    messageId: "mode-b",
    text: "Build second",
    sessionMode: "bypassPermissions",
    activeTurnBehavior: "queue",
  });

  const promoted = await recipient.delivery.promote("recipient", "mode-b", "steer");
  expect(promoted.status).toBe("promoted");
  if (promoted.status !== "promoted") throw new Error("expected promoted");
  await expect(promoted.dispatched).resolves.toEqual(["mode-a"]);
  await expect(first.dispatched).resolves.toBe("turn_started");

  // Row 2 remains queued on the host until Turn 1 finishes.
  expect((await recipient.delivery.list("recipient")).items).toMatchObject([
    { id: "mode-b", state: "queued" },
  ]);

  await recipient.endTurn();
  await expect(second.dispatched).resolves.toBe("turn_started");
  await recipient.delivery.close();
});

test("multi-message batches carry per-message uploadedImagesByMessageId without leaking images across rows", async () => {
  const clock = createClock();
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-delivery-per-row-images-"));
  onTestFinished(() => rm(paseoHome, { recursive: true, force: true }));
  let running = true;
  let wake!: (recipientId: string) => void;
  const requests: Array<{
    messageIds: readonly string[];
    uploadedImages: readonly { id: string }[];
    uploadedImagesByMessageId?: ReadonlyMap<string, readonly { id: string }[]>;
  }> = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    paseoHome,
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      wake = listener;
      return () => {};
    },
    dispatch: async (request) => {
      requests.push(request);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const uploaded = await writeUploadedImage({
    paseoHome,
    data: "Zmlyc3Q=",
    mimeType: "image/png",
  });
  const first = await delivery.enqueue({
    recipientId: "parent",
    messageId: "with-image",
    text: "Look at this screenshot",
    attachments: [uploaded],
    activeTurnBehavior: "queue",
  });
  const second = await delivery.enqueue({
    recipientId: "parent",
    messageId: "text-only",
    text: "And also check the logs",
    activeTurnBehavior: "queue",
  });

  running = false;
  wake("parent");
  await Promise.all([first.dispatched, second.dispatched]);

  expect(requests).toHaveLength(1);
  expect(requests[0]?.messageIds).toEqual(["with-image", "text-only"]);
  expect(requests[0]?.uploadedImagesByMessageId?.get("with-image")).toMatchObject([
    { id: uploaded.id },
  ]);
  expect(requests[0]?.uploadedImagesByMessageId?.get("text-only")).toEqual([]);

  await delivery.close();
});

test("hasReadyFollowUp ignores collecting notifications, notifyTurnEnded preserves the 2s quiet window, and onFollowUpCleared fires on withdrawPending and clearRecipient", async () => {
  const clock = createClock();
  let running = true;
  const cleared: string[] = [];
  const sent: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    onFollowUpCleared: (recipientId) => cleared.push(recipientId),
    dispatch: async (request) => {
      sent.push([...request.messageIds]);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  // 1. Collecting agent notification is NOT a ready follow-up and keeps its full 2s quiet window.
  await delivery.enqueue({
    recipientId: "collecting-agent",
    messageId: "notif-1",
    source: { kind: "agent-notification", agentId: "worker-1", event: "finished" },
    text: "Worker 1 done",
    activeTurnBehavior: "queue",
  });
  expect(delivery.hasReadyFollowUp("collecting-agent")).toBe(false);

  running = false;
  delivery.notifyTurnEnded("collecting-agent");
  clock.advance(1000);
  expect(sent).toEqual([]);

  // After the full 2s quiet window expires, the notice dispatches.
  clock.advance(1500);
  await vi.waitFor(() => expect(sent).toEqual([["notif-1"]]));

  // 2. Human waiting item IS ready; withdrawPending / clearRecipient deterministically fire onFollowUpCleared.
  running = true;
  await delivery.enqueue({
    recipientId: "withdraw-pending-agent",
    messageId: "agent-msg-1",
    source: { kind: "agent-message", agentId: "peer-1" },
    text: "Peer ping",
    activeTurnBehavior: "queue",
  });
  clock.advance(2500);
  expect(delivery.hasReadyFollowUp("withdraw-pending-agent")).toBe(true);
  cleared.length = 0;
  delivery.withdrawPending(
    "withdraw-pending-agent",
    (source) => source.kind === "agent-message" && source.agentId === "peer-1",
  );
  expect(delivery.hasReadyFollowUp("withdraw-pending-agent")).toBe(false);
  expect(cleared).toContain("withdraw-pending-agent");

  await delivery.enqueue({
    recipientId: "clear-agent",
    messageId: "human-1",
    text: "Human follow-up",
    activeTurnBehavior: "queue",
  });
  expect(delivery.hasReadyFollowUp("clear-agent")).toBe(true);
  cleared.length = 0;
  await delivery.clearRecipient("clear-agent");
  expect(delivery.hasReadyFollowUp("clear-agent")).toBe(false);
  expect(cleared).toContain("clear-agent");

  await delivery.close();
});

test("out-of-band command stays queued and retryable when store.markDispatching fails", async () => {
  const baseStore = createMemoryAgentMessageQueueStore();
  let failNextMark = true;
  const store: AgentMessageQueueStore = {
    ...baseStore,
    async markDispatching(recipientId, messageIds, at) {
      if (failNextMark) {
        failNextMark = false;
        throw new Error("transient store write failure");
      }
      return baseStore.markDispatching(recipientId, messageIds, at);
    },
  };
  let running = true;
  const errors: unknown[] = [];
  const ran: string[] = [];
  const delivery = createAgentMessageDelivery({
    store,
    isRunning: () => running,
    dispatch: async () => "turn_started",
    tryRunOutOfBand: async (request, onAccepted) => {
      const admitted = await onAccepted?.();
      if (admitted === false) return false;
      ran.push(String(request.prompt).trim());
      return true;
    },
    onError: (error) => {
      errors.push(error);
    },
  });

  const receipt = await delivery.enqueue({
    recipientId: "agent-1",
    messageId: "oob-retry-1",
    text: "/status",
    activeTurnBehavior: "queue",
  });

  // First out-of-band offer fails at store.markDispatching; command must NOT run or get stuck claimed.
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  expect(ran).toEqual([]);
  expect(await delivery.list("agent-1")).toMatchObject({
    held: false,
    items: [{ id: "oob-retry-1", state: "queued" }],
  });

  // Promoting later succeeds because the in-memory item is still queued and not marked declined.
  const promoted = await delivery.promote("agent-1", "oob-retry-1", "steer");
  expect(promoted.status).toBe("promoted");
  if (promoted.status === "promoted") {
    await expect(promoted.dispatched).resolves.toEqual(["oob-retry-1"]);
  }
  await expect(receipt.dispatched).resolves.toBe("out_of_band");
  expect(ran).toEqual(["/status"]);
  expect(await delivery.list("agent-1")).toEqual({ held: false, items: [] });

  running = false;
  await delivery.close();
});

test("promote resolves dispatched: [] and keeps the row queued and unheld when Stop or failed start interrupts before admission", async () => {
  // 1. Stop arrives before admission while a promoted dispatch is starting.
  const clock1 = createClock();
  const stopListeners = new Set<(recipientId: string) => void>();
  let running = true;
  let dispatchEntered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    dispatchEntered = resolve;
  });
  let releaseDispatch!: () => void;
  const dispatchGate = new Promise<void>((resolve) => {
    releaseDispatch = resolve;
  });
  const stopDelivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock1.schedule,
    isRunning: () => running,
    onStop: (listener) => {
      stopListeners.add(listener);
      return () => stopListeners.delete(listener);
    },
    dispatch: async (request) => {
      dispatchEntered();
      await dispatchGate;
      if (!request.admit()) throw new Error("Stopped before admission");
      return "turn_started";
    },
    onError: () => undefined,
  });
  await stopDelivery.enqueue({
    recipientId: "recipient",
    messageId: "stop-before-admit",
    text: "Paused prompt",
    activeTurnBehavior: "queue",
  });

  const promotedStop = await stopDelivery.promote("recipient", "stop-before-admit", "interrupt");
  expect(promotedStop.status).toBe("promoted");
  await enteredPromise;
  // Stop arrives before request.admit() runs.
  for (const listener of stopListeners) listener("recipient");
  releaseDispatch();
  if (promotedStop.status === "promoted") {
    await expect(promotedStop.dispatched).resolves.toEqual([]);
  }
  expect(await stopDelivery.list("recipient")).toMatchObject({
    held: false,
    items: [{ id: "stop-before-admit", state: "queued", held: false }],
  });
  await stopDelivery.close();

  // 2. Provider start fails before admission -> dispatched resolves [] and row stays queued + unheld (retries via backoff).
  const clock2 = createClock();
  let failStart = true;
  const errors: unknown[] = [];
  const failDelivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock2.schedule,
    isRunning: () => true,
    dispatch: async () => {
      if (failStart) {
        throw new Error("provider unavailable");
      }
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  const failReceipt = await failDelivery.enqueue({
    recipientId: "recipient",
    messageId: "fail-before-admit",
    text: "Will fail start",
    activeTurnBehavior: "queue",
  });

  const promotedFail = await failDelivery.promote("recipient", "fail-before-admit", "interrupt");
  expect(promotedFail.status).toBe("promoted");
  if (promotedFail.status === "promoted") {
    await expect(promotedFail.dispatched).resolves.toEqual([]);
  }
  expect(await failDelivery.list("recipient")).toMatchObject({
    held: false,
    items: [{ id: "fail-before-admit", state: "queued", held: false }],
  });
  expect(errors.length).toBeGreaterThanOrEqual(1);

  // When the provider recovers and the backoff expires while idle, the prompt delivers automatically.
  failStart = false;
  await failDelivery.promote("recipient", "fail-before-admit", "interrupt");
  await expect(failReceipt.dispatched).resolves.toBe("turn_started");
  await failDelivery.close();
});

test("retains dispatch failures and follow-ups until the provider recovers", async () => {
  const clock = createClock();
  const listeners = new Set<(id: string) => void>();
  const attempts: string[][] = [];
  const delivered: string[] = [];
  let failed = false;
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isProviderFailed: () => failed,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      expect(request.admit()).toBe(true);
      attempts.push([...request.messageIds]);
      if (attempts.length === 1) {
        failed = true;
        for (const listener of listeners) listener("recipient");
        throw new Error("usage_limit_exceeded");
      }
      return "turn_started";
    },
    onDelivered: async ({ id }) => {
      delivered.push(id);
    },
    onError: (error) => {
      throw error;
    },
  });
  try {
    const first = await delivery.enqueue({
      recipientId: "recipient",
      messageId: "first",
      text: "First prompt",
      activeTurnBehavior: "interrupt",
    });
    await expect
      .poll(async () => (await delivery.list("recipient")).items)
      .toMatchObject([{ id: "first", state: "queued", urgency: null }]);
    expect(attempts).toEqual([["first"]]);
    expect(delivered).toEqual([]);

    const followUp = await delivery.enqueue({
      recipientId: "recipient",
      messageId: "follow-up",
      text: "Follow-up",
      activeTurnBehavior: "interrupt",
    });
    clock.advance(120_000);
    await delivery.waitForDispatch("recipient", new AbortController().signal);
    expect(attempts).toEqual([["first"]]);
    expect(delivery.hasReadyFollowUp("recipient")).toBe(false);
    expect(await delivery.list("recipient")).toMatchObject({
      held: false,
      items: [
        { id: "first", state: "queued", urgency: null },
        { id: "follow-up", state: "queued", urgency: null },
      ],
    });

    failed = false;
    for (const listener of listeners) listener("recipient");
    await expect(first.dispatched).resolves.toBe("turn_started");
    await expect(followUp.dispatched).resolves.toBe("turn_started");
    expect(attempts).toEqual([["first"], ["first", "follow-up"]]);
    expect(delivered).toEqual(["first", "follow-up"]);
    expect(await delivery.list("recipient")).toEqual({ held: false, items: [] });
  } finally {
    await delivery.close();
  }
});

test("Stop leaves both human prompts and system-origin messages unheld and drains both in FIFO order on idle", async () => {
  const clock = createClock();
  let running = true;
  const listeners = new Set<(id: string) => void>();
  const stopListeners = new Set<(id: string) => void>();
  const sent: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onStop: (listener) => {
      stopListeners.add(listener);
      return () => stopListeners.delete(listener);
    },
    dispatch: async (request) => {
      if (!request.admit()) throw new Error("not admitted");
      sent.push([...request.messageIds]);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const human = await delivery.enqueue({
    recipientId: "lead",
    messageId: "human-1",
    text: "human prompt",
    activeTurnBehavior: "queue",
  });
  const sys = await delivery.enqueue({
    recipientId: "lead",
    messageId: "sys-1",
    source: { kind: "system", label: "load-watch" },
    text: "load spike alert",
  });

  // User presses Stop while turn is running; turn finishes and goes idle.
  for (const listener of stopListeners) listener("lead");
  running = false;
  for (const listener of listeners) listener("lead");

  await expect(Promise.all([human.dispatched, sys.dispatched])).resolves.toEqual([
    "turn_started",
    "turn_started",
  ]);
  expect(sent).toEqual([["human-1", "sys-1"]]);
  expect(await delivery.list("lead")).toEqual({ held: false, items: [] });
  await delivery.close();
});

test("compacting recipient waits without burning dispatch retries and auto-drains immediately once compaction ends", async () => {
  const clock = createClock();
  let compacting = true;
  const listeners = new Set<(id: string) => void>();
  const sent: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => false,
    isCompacting: () => compacting,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      if (compacting) throw new Error("should not dispatch while compacting");
      sent.push([...request.messageIds]);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  const human = await delivery.enqueue({
    recipientId: "lead",
    messageId: "human-during-compact",
    text: "Continue after compaction",
    activeTurnBehavior: "queue",
  });
  const peerReceipt = await delivery.enqueue({
    recipientId: "lead",
    messageId: "peer-during-compact",
    source: { kind: "agent-message", agentId: "worker" },
    text: "Worker update",
    activeTurnBehavior: "queue",
  });

  // While compacting, hasReadyFollowUp stays false and timer ticks do NOT call dispatch or burn retries.
  expect(delivery.hasReadyFollowUp("lead")).toBe(false);
  clock.advance(20_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sent).toEqual([]);
  expect(await delivery.list("lead")).toMatchObject({
    held: false,
    items: [
      { id: "human-during-compact", held: false, state: "queued" },
      { id: "peer-during-compact", held: false, state: "queued" },
    ],
  });

  // Compaction finishes -> subscribe fires and both items drain immediately in FIFO order.
  compacting = false;
  expect(delivery.hasReadyFollowUp("lead")).toBe(true);
  for (const listener of listeners) listener("lead");
  await expect(Promise.all([human.dispatched, peerReceipt.dispatched])).resolves.toEqual([
    "turn_started",
    "turn_started",
  ]);
  expect(sent).toEqual([["human-during-compact", "peer-during-compact"]]);
  expect(await delivery.list("lead")).toEqual({ held: false, items: [] });
  await delivery.close();
});

test("permanently failing human prompt exhausts bounded retries, fires onDeliveryFailed, and never stays held while idle", async () => {
  const clock = createClock();
  const failure = new Error("provider permanently unavailable");
  const errors: unknown[] = [];
  const reports: Array<{ recipientId: string; ids: string[]; attempts: number }> = [];
  let attempts = 0;
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => false,
    dispatchFailureRetryDelaysMs: [1000, 2000],
    dispatch: async () => {
      attempts += 1;
      throw failure;
    },
    onError: (error) => {
      errors.push(error);
    },
    onDeliveryFailed: ({ recipientId, messages, attempts: reportedAttempts }) => {
      reports.push({
        recipientId,
        ids: messages.map((m) => m.id),
        attempts: reportedAttempts,
      });
    },
  });

  const receipt = await delivery.enqueue({
    recipientId: "lead",
    messageId: "human-fail-forever",
    text: "Will fail permanently",
    activeTurnBehavior: "queue",
  });
  await vi.waitFor(() => expect(attempts).toBe(1));
  expect((await delivery.list("lead")).held).toBe(false);

  clock.advance(1000);
  await vi.waitFor(() => expect(attempts).toBe(2));
  expect((await delivery.list("lead")).held).toBe(false);

  clock.advance(2000);
  await expect(receipt.dispatched).rejects.toThrow("provider permanently unavailable");
  await vi.waitFor(() =>
    expect(reports).toEqual([{ recipientId: "lead", ids: ["human-fail-forever"], attempts: 3 }]),
  );
  expect(attempts).toBe(3);
  expect(errors).toHaveLength(3);
  expect(await delivery.list("lead")).toEqual({ held: false, items: [] });
  await delivery.close();
});

test("compacting recipient blocks urgent steer, agent-notification steer, and promote until compaction finishes", async () => {
  const clock = createClock();
  let compacting = true;
  let running = false;
  const listeners = new Set<(id: string) => void>();
  const sent: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    isCompacting: () => compacting,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: async (request) => {
      if (compacting) throw new Error("must not dispatch while compacting");
      sent.push([...request.messageIds]);
      return "turn_started";
    },
    onError: (error) => {
      throw error;
    },
  });

  // 1. Direct urgent steer while compacting does not dispatch and guidance reflects busy state.
  const urgentSteer = await delivery.enqueue({
    recipientId: "lead",
    messageId: "steer-compact",
    source: { kind: "agent-message", agentId: "worker-1" },
    text: "Urgent steer during compaction",
    activeTurnBehavior: "steer",
  });
  expect(urgentSteer.guidance).not.toContain("idle");

  // 2. agent-notification with activeTurnBehavior: "steer" (finish-subscriptions default) waits too.
  const finishNotice = await delivery.enqueue({
    recipientId: "lead",
    messageId: "notif-compact",
    source: { kind: "agent-notification", agentId: "worker-2", event: "finished" },
    text: "Worker 2 finished",
    activeTurnBehavior: "steer",
  });

  // 3. Explicit promote while compacting also waits without calling dispatch.
  const promoted = await delivery.promote("lead", "notif-compact", "steer");
  expect(promoted.status).toBe("promoted");
  if (promoted.status === "promoted") {
    await expect(promoted.dispatched).resolves.toEqual([]);
  }

  clock.advance(20_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sent).toEqual([]);

  // Compaction finishes while a turn is running -> subscribe wakes waiting urgent items immediately.
  running = true;
  compacting = false;
  for (const listener of listeners) listener("lead");
  await expect(Promise.all([urgentSteer.dispatched, finishNotice.dispatched])).resolves.toEqual([
    "turn_started",
    "turn_started",
  ]);
  expect(sent).toEqual([["steer-compact", "notif-compact"]]);
  expect(await delivery.list("lead")).toEqual({ held: false, items: [] });
  await delivery.close();
});

test("Stop racing with in-flight store.promote clears persisted urgency in the store", async () => {
  const baseStore = createMemoryAgentMessageQueueStore();
  let releasePromote!: () => void;
  const promoteGate = new Promise<void>((resolve) => {
    releasePromote = resolve;
  });
  let promoteEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    promoteEntered = resolve;
  });
  const store: AgentMessageQueueStore = {
    ...baseStore,
    async promote(recipientId, targetId, urgency) {
      const result = await baseStore.promote(recipientId, targetId, urgency);
      promoteEntered();
      await promoteGate;
      return result;
    },
  };
  const stopListeners = new Set<(id: string) => void>();
  const delivery = createAgentMessageDelivery({
    store,
    isRunning: () => true,
    onStop: (listener) => {
      stopListeners.add(listener);
      return () => stopListeners.delete(listener);
    },
    dispatch: async () => "turn_started",
    onError: (error) => {
      throw error;
    },
  });

  await delivery.enqueue({
    recipientId: "lead",
    messageId: "m-race",
    text: "Queued before promote",
    activeTurnBehavior: "queue",
  });

  const promotePromise = delivery.promote("lead", "m-race", "interrupt");
  await entered;
  // Stop arrives after store.promote committed urgency="interrupt", before promote() updates memory.
  for (const listener of stopListeners) listener("lead");
  releasePromote();

  const res = await promotePromise;
  expect(res.status).toBe("promoted");
  if (res.status === "promoted") {
    await expect(res.dispatched).resolves.toEqual([]);
  }
  await delivery.close();

  // Persisted row must have urgency cleared to null so a restart does not resurrect the canceled interrupt.
  expect(await baseStore.listByRecipient("lead")).toMatchObject([
    { id: "m-race", urgency: null, held: false, state: "queued" },
  ]);
});

test("Stop arriving during async clearUrgency in handleDispatchFailure does not re-arm retryCoolingDown", async () => {
  const clock = createClock();
  const baseStore = createMemoryAgentMessageQueueStore();
  let clearEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    clearEntered = resolve;
  });
  let releaseClear!: () => void;
  const clearGate = new Promise<void>((resolve) => {
    releaseClear = resolve;
  });
  let interceptClear = true;
  const store: AgentMessageQueueStore = {
    ...baseStore,
    async clearUrgency(recipientId, ids) {
      await baseStore.clearUrgency(recipientId, ids);
      if (interceptClear) {
        interceptClear = false;
        clearEntered();
        await clearGate;
      }
    },
  };
  const stopListeners = new Set<(id: string) => void>();
  let failOnce = true;
  const sent: string[][] = [];
  const delivery = createAgentMessageDelivery({
    store,
    schedule: clock.schedule,
    isRunning: () => false,
    onStop: (listener) => {
      stopListeners.add(listener);
      return () => stopListeners.delete(listener);
    },
    dispatchFailureRetryDelaysMs: [30_000],
    dispatch: async (request) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient failure");
      }
      sent.push([...request.messageIds]);
      return "turn_started";
    },
    onError: () => undefined,
  });

  const receipt = await delivery.enqueue({
    recipientId: "lead",
    messageId: "m-stop-during-fail",
    text: "Retry after stop",
    activeTurnBehavior: "queue",
  });
  await entered;
  // Stop arrives while handleDispatchFailure is awaiting store.clearUrgency.
  for (const listener of stopListeners) listener("lead");
  releaseClear();
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Should drain at the 2s post-Stop quiet timer, NOT be stuck behind the 30s failure backoff.
  clock.advance(2000);
  await expect(receipt.dispatched).resolves.toBe("turn_started");
  expect(sent).toEqual([["m-stop-during-fail"]]);
  await delivery.close();
});
