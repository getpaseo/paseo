import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentPromptSource } from "../agent-messages/index.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { HostObservationError } from "../host-operations/index.js";
import {
  createAgentSubscriptions,
  createMemoryAgentSubscriptionStore,
  type AgentSubscriptions,
  type LocalTargetInfo,
  type SubscriptionMessages,
  type SubscriptionObservationSession,
  type SubscriptionReportTracker,
} from "./index.js";
import type { SubscriptionObservationEvent } from "./internal/observation-buffer.js";
import { openSubscriptionObservation } from "./internal/observation-stream.js";
import { ControllableHostObservation } from "./test-utils/controllable-host.js";
import type { AgentSubscription } from "./store.js";

function makeSnapshot(
  id: string,
  overrides: Partial<AgentSnapshotPayload> = {},
): AgentSnapshotPayload {
  return {
    id,
    provider: "codex",
    cwd: "/tmp/work",
    status: "idle",
    createdAt: "2026-12-14T10:00:00.000Z",
    updatedAt: "2026-12-14T10:00:00.000Z",
    title: id,
    labels: {},
    metadata: {},
    availableModes: [],
    currentModeId: null,
    pendingPermissions: [],
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    ...overrides,
  } as AgentSnapshotPayload;
}

function makeChildSnapshot(
  id: string,
  parentId: string,
  overrides: Partial<AgentSnapshotPayload> = {},
): AgentSnapshotPayload {
  return makeSnapshot(id, {
    ...overrides,
    labels: { "paseo.parent-agent-id": parentId, ...overrides.labels },
  });
}

class FakeObservationStream implements SubscriptionObservationSession {
  private readonly queue: SubscriptionObservationEvent[] = [];
  private waiter: ((value: SubscriptionObservationEvent) => void) | null = null;
  private rejectWaiter: ((error: unknown) => void) | null = null;
  private failure: unknown;
  closed = false;
  replies = new Map<string | null, string | null>();
  readTurnReply: (turnId: string | null, signal: AbortSignal) => Promise<string | null> = async (
    turnId,
  ) => this.replies.get(turnId) ?? null;
  canceledKeys = new Set<string>();
  isCanceled = (turnId: string) => this.canceledKeys.has(turnId);
  resolvedPermissions = new Set<string>();
  isPermissionResolved = (requestId: string) => this.resolvedPermissions.has(requestId);

  push(event: SubscriptionObservationEvent): void {
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      this.rejectWaiter = null;
      resolve(event);
      return;
    }
    this.queue.push(event);
  }

  fail(error: unknown): void {
    if (this.rejectWaiter) {
      const reject = this.rejectWaiter;
      this.waiter = null;
      this.rejectWaiter = null;
      reject(error);
      return;
    }
    this.failure = error;
  }

  async next(): Promise<SubscriptionObservationEvent> {
    if (this.queue.length > 0) return this.queue.shift()!;
    if (this.failure !== undefined) {
      const err = this.failure;
      this.failure = undefined;
      throw err;
    }
    return new Promise<SubscriptionObservationEvent>((resolve, reject) => {
      this.waiter = resolve;
      this.rejectWaiter = reject;
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.fail(new DOMException("Closed", "AbortError"));
  }
}

interface DeliveredNotice {
  recipientId: string;
  messageId?: string;
  text: string;
  source?: AgentPromptSource;
}

function createHarness(options?: {
  serverId?: string;
  retryDelayMs?: number;
  readReplyRetryDelayMs?: number;
  openHook?: (
    record: AgentSubscription,
    attempt: number,
    signal: AbortSignal,
    reportTracker?: SubscriptionReportTracker,
  ) => SubscriptionObservationSession | Promise<SubscriptionObservationSession> | Error;
  beforeEnqueue?: () => void;
}) {
  const store = createMemoryAgentSubscriptionStore();
  const logger = createTestLogger();
  const serverId = options?.serverId ?? "srv_local";

  const delivered: DeliveredNotice[] = [];
  const activeCallers = new Set<string>(["parent", "grandparent", "peer", "a", "b", "c", "child"]);
  const localRootWork = new Map<string, boolean>();
  const notificationOnlyTurnSources = new Map<string, Set<string>>();
  const localInfos = new Map<string, LocalTargetInfo>();
  const streams = new Map<string, FakeObservationStream>();
  const openAttempts = new Map<string, number>();

  const enqueuedListeners = new Set<
    (msg: { recipientId: string; id: string; source: AgentPromptSource | null }) => void
  >();
  const changeListeners = new Set<(recipientId: string) => void>();
  const localActivityListeners = new Set<(agentId: string) => void>();

  const messages: SubscriptionMessages = {
    async enqueue(message) {
      options?.beforeEnqueue?.();
      const id = message.messageId ?? `msg-${delivered.length + 1}`;
      delivered.push({
        recipientId: message.recipientId,
        messageId: id,
        text: message.text,
        source: message.source,
      });
      for (const listener of enqueuedListeners) {
        listener({ recipientId: message.recipientId, id, source: message.source ?? null });
      }
      return {
        status: "queued",
        messageId: id,
        activeTurnBehavior: message.activeTurnBehavior ?? "steer",
        guidance: "Queued",
        dispatched: Promise.resolve("turn_started" as const),
      };
    },
    hasPending() {
      return false;
    },
    onEnqueued(listener) {
      enqueuedListeners.add(listener);
      return () => enqueuedListeners.delete(listener);
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
  };

  function makeSubscriptions(existingStore = store): AgentSubscriptions {
    return createAgentSubscriptions({
      store: existingStore,
      serverId,
      logger,
      retryDelayMs: options?.retryDelayMs ?? 10,
      readReplyRetryDelayMs: options?.readReplyRetryDelayMs ?? 0,
      maxRetryDelayMs: 50,
      messages: () => messages,
      callerIsActive: async (agentId) => activeCallers.has(agentId),
      async open(record, signal, reportTracker) {
        const key = `${record.subscriberAgentId}->${record.targetAgentId}@${record.targetServerId ?? ""}`;
        const attempt = (openAttempts.get(key) ?? 0) + 1;
        openAttempts.set(key, attempt);
        if (options?.openHook) {
          const custom = await options.openHook(record, attempt, signal, reportTracker);
          if (custom instanceof Error) throw custom;
          if (custom instanceof FakeObservationStream) streams.set(key, custom);
          return custom;
        }
        const stream = new FakeObservationStream();
        streams.set(key, stream);
        return stream;
      },
      hasLocalRootWork(agentId) {
        return localRootWork.get(agentId) ?? false;
      },
      wasTurnTriggeredOnlyByNotificationFrom(targetAgentId, turnId, subscriberAgentId) {
        if (!turnId) return false;
        return (
          notificationOnlyTurnSources.get(`${targetAgentId}:${turnId}`)?.has(subscriberAgentId) ??
          false
        );
      },
      async getLocalTargetInfo(agentId) {
        return (
          localInfos.get(agentId) ?? {
            title: agentId,
            status: localRootWork.get(agentId) ? "running" : "idle",
            waitingOn: 0,
            archived: false,
            lastSettledTurnId: null,
          }
        );
      },
      subscribeLocalActivity(listener) {
        localActivityListeners.add(listener);
        return () => localActivityListeners.delete(listener);
      },
    });
  }

  function setRootWork(agentId: string, active: boolean) {
    localRootWork.set(agentId, active);
    for (const listener of localActivityListeners) listener(agentId);
  }

  function streamFor(
    subscriber: string,
    target: string,
    targetServerId = "",
  ): FakeObservationStream {
    const key = `${subscriber}->${target}@${targetServerId}`;
    const stream = streams.get(key);
    if (!stream) throw new Error(`No open stream for ${key}`);
    return stream;
  }

  return {
    store,
    delivered,
    activeCallers,
    localRootWork,
    notificationOnlyTurnSources,
    localInfos,
    streams,
    openAttempts,
    enqueuedListeners,
    setRootWork,
    streamFor,
    makeSubscriptions,
  };
}

describe("AgentSubscriptions durable lifecycle", () => {
  const activeInstances: AgentSubscriptions[] = [];

  afterEach(async () => {
    for (const sub of activeInstances.splice(0)) {
      await sub.close();
    }
  });

  test("durable subscription survives Turn 1 and notifies again on Turn 2, while idle targets do not inflate waitingOn", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    h.setRootWork("child", true);
    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      boundToParent: true,
      initiallyActive: true,
      awaitingInitialRun: true,
    });
    expect(subs.awaitedCount("parent")).toBe(1);

    await vi.waitFor(() => h.streamFor("parent", "child"));
    const stream = h.streamFor("parent", "child");

    // Turn 1 starts and completes with waitingOn === 0.
    stream.push({
      kind: "activity",
      snapshot: makeChildSnapshot("child", "parent", { status: "running" }),
    });
    h.setRootWork("child", false);
    stream.replies.set("t1", "Turn 1 complete");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle" }),
      error: null,
      turnId: "t1",
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(h.delivered[0]?.text).toContain("Turn 1 complete");
    expect(subs.isSubscribed({ subscriberAgentId: "parent", targetAgentId: "child" })).toBe(true);
    // Idle subscribed target must NOT inflate waitingOn!
    expect(subs.awaitedCount("parent")).toBe(0);

    // Later, Turn 2 runs on the same child -> waitingOn flips 0 -> 1 -> 0 and parent is notified again.
    h.setRootWork("child", true);
    stream.push({
      kind: "activity",
      snapshot: makeChildSnapshot("child", "parent", { status: "running" }),
    });
    expect(subs.awaitedCount("parent")).toBe(1);

    h.setRootWork("child", false);
    stream.replies.set("t2", "Turn 2 complete");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle" }),
      error: null,
      turnId: "t2",
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(2));
    expect(h.delivered[1]?.text).toContain("Turn 2 complete");
    expect(subs.awaitedCount("parent")).toBe(0);
  });

  test("child with active PR watch stays waiting after Turn 1, does not notify parent prematurely, and notifies once PR watch clears", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    h.setRootWork("child", true);
    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      boundToParent: true,
      initiallyActive: true,
      awaitingInitialRun: true,
    });
    await vi.waitFor(() => h.streamFor("parent", "child"));
    const stream = h.streamFor("parent", "child");

    // Turn 1 ends, but PR watch keeps localRootWork("child") === true (waitingOn = 1).
    stream.push({
      kind: "activity",
      snapshot: makeChildSnapshot("child", "parent", { status: "running" }),
    });
    stream.replies.set("t1", "Opened PR #42 and subscribed to checks.");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle", waitingOn: 1 }),
      error: null,
      turnId: "t1",
    });

    // Give event loop a chance to settle; parent must NOT be notified and waitingOn stays 1.
    await new Promise((r) => setTimeout(r, 40));
    expect(h.delivered).toHaveLength(0);
    expect(subs.awaitedCount("parent")).toBe(1);
    expect(subs.isSubscribed({ subscriberAgentId: "parent", targetAgentId: "child" })).toBe(true);

    // PR check passes, child wakes for Turn 2, merges PR, unsubscribes PR watch -> localRootWork = false.
    stream.push({
      kind: "activity",
      snapshot: makeChildSnapshot("child", "parent", { status: "running" }),
    });
    h.setRootWork("child", false);
    stream.replies.set("t2", "PR #42 merged.");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle", waitingOn: 0 }),
      error: null,
      turnId: "t2",
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(h.delivered[0]?.text).toContain("PR #42 merged.");
    expect(subs.awaitedCount("parent")).toBe(0);
    expect(subs.isSubscribed({ subscriberAgentId: "parent", targetAgentId: "child" })).toBe(true);
  });

  test("external wait clearing while child has no active turn (waiting -> idle) wakes parent", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    h.setRootWork("child", true);
    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      boundToParent: true,
      initiallyActive: true,
    });
    await vi.waitFor(() => h.streamFor("parent", "child"));
    const stream = h.streamFor("parent", "child");

    stream.push({
      kind: "activity",
      snapshot: makeChildSnapshot("child", "parent", { status: "running" }),
    });
    stream.replies.set("t1", "Waiting on PR watch");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle", waitingOn: 1 }),
      error: null,
      turnId: "t1",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(h.delivered).toHaveLength(0);

    // Human stops PR watch in UI without starting another turn.
    h.setRootWork("child", false);
    stream.push({
      kind: "state_change",
      snapshot: makeChildSnapshot("child", "parent", { status: "idle", waitingOn: 0 }),
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(h.delivered[0]?.text).toContain("Waiting on PR watch");
    expect(subs.awaitedCount("parent")).toBe(0);
  });

  test("human detach eagerly removes boundToParent subscriptions while preserving explicit peer subscriptions", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    h.setRootWork("child", true);
    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      boundToParent: true,
      initiallyActive: true,
    });
    await subs.subscribe({
      subscriberAgentId: "peer",
      targetAgentId: "child",
      boundToParent: false,
      initiallyActive: true,
    });
    expect(subs.awaitedCount("parent")).toBe(1);
    expect(subs.awaitedCount("peer")).toBe(1);

    await subs.onAgentDetached("child");

    expect(subs.isSubscribed({ subscriberAgentId: "parent", targetAgentId: "child" })).toBe(false);
    expect(subs.awaitedCount("parent")).toBe(0);
    // Explicit peer subscription survives detach!
    expect(subs.isSubscribed({ subscriberAgentId: "peer", targetAgentId: "child" })).toBe(true);
    expect(subs.awaitedCount("peer")).toBe(1);
  });

  test("waitingOn prevents mutual-subscription deadlocks (A <-> B) and tracks 3-level trees cleanly", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    // Mutual subscription A <-> B
    await subs.subscribe({ subscriberAgentId: "a", targetAgentId: "b", initiallyActive: false });
    await subs.subscribe({ subscriberAgentId: "b", targetAgentId: "a", initiallyActive: false });
    expect(subs.awaitedCount("a")).toBe(0);
    expect(subs.awaitedCount("b")).toBe(0);

    // When A runs, B awaits A (1), while A does NOT await B (0, because B only reaches A).
    h.setRootWork("a", true);
    expect(subs.awaitedCount("b")).toBe(1);
    expect(subs.awaitedCount("a")).toBe(0);

    h.setRootWork("a", false);
    expect(subs.awaitedCount("b")).toBe(0);
    expect(subs.awaitedCount("a")).toBe(0);

    // 3-level tree: grandparent -> parent -> child
    await subs.subscribe({
      subscriberAgentId: "grandparent",
      targetAgentId: "parent",
      initiallyActive: false,
    });
    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      initiallyActive: false,
    });
    h.setRootWork("child", true);
    expect(subs.awaitedCount("parent")).toBe(1);
    expect(subs.awaitedCount("grandparent")).toBe(1);

    h.setRootWork("child", false);
    expect(subs.awaitedCount("parent")).toBe(0);
    expect(subs.awaitedCount("grandparent")).toBe(0);
  });

  test("loop suppression: turn triggered solely by agent-notification from S never emits idle back to S, while third-party C still hears it and errors still deliver to S", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    await subs.subscribe({ subscriberAgentId: "a", targetAgentId: "b", initiallyActive: false });
    await subs.subscribe({ subscriberAgentId: "c", targetAgentId: "b", initiallyActive: false });
    await vi.waitFor(() => h.streamFor("a", "b") && h.streamFor("c", "b"));

    // B runs a turn triggered solely by an agent-notification from A.
    h.notificationOnlyTurnSources.set("b:t-notif", new Set(["a"]));
    h.setRootWork("b", true);
    h.streamFor("a", "b").push({
      kind: "activity",
      snapshot: makeSnapshot("b", { status: "running" }),
    });
    h.streamFor("c", "b").push({
      kind: "activity",
      snapshot: makeSnapshot("b", { status: "running" }),
    });

    h.setRootWork("b", false);
    const outcome: SubscriptionObservationEvent = {
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("b", { status: "idle" }),
      error: null,
      turnId: "t-notif",
    };
    h.streamFor("a", "b").replies.set("t-notif", "Acked A's notification");
    h.streamFor("c", "b").replies.set("t-notif", "Acked A's notification");
    h.streamFor("a", "b").push(outcome);
    h.streamFor("c", "b").push(outcome);

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    // Third-party C receives it; A does NOT!
    expect(h.delivered[0]?.recipientId).toBe("c");

    // Errors on B still notify A (and include error detail #11105).
    h.setRootWork("b", true);
    h.streamFor("a", "b").push({
      kind: "activity",
      snapshot: makeSnapshot("b", { status: "running" }),
    });
    h.setRootWork("b", false);
    h.streamFor("a", "b").push({
      kind: "outcome",
      status: "error",
      final: makeSnapshot("b", { status: "error", lastError: "Rate limit exceeded (429)" }),
      error: "Rate limit exceeded (429)",
      turnId: "t-err",
    });

    const isErrorNoticeForA = (n: DeliveredNotice) =>
      n.recipientId === "a" &&
      n.source?.kind === "agent-notification" &&
      n.source.event === "errored";
    await vi.waitFor(() => expect(h.delivered.some(isErrorNoticeForA)).toBe(true));
    const errNotice = h.delivered.find((n) => n.recipientId === "a");
    expect(errNotice?.text).toContain("Error: Rate limit exceeded (429)");
  });

  test("ReportTracker suppresses duplicate idle notice while keeping durable subscription alive", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    h.setRootWork("child", true);
    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      boundToParent: true,
      initiallyActive: true,
    });
    await vi.waitFor(() => h.streamFor("parent", "child"));
    const stream = h.streamFor("parent", "child");

    // Child directly messages parent via send_agent_prompt during Turn 1.
    for (const listener of h.enqueuedListeners) {
      listener({
        recipientId: "parent",
        id: "direct-report-1",
        source: { kind: "agent-message", agentId: "child" },
      });
    }

    h.setRootWork("child", false);
    stream.replies.set("t1", "Sent report");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle" }),
      error: null,
      turnId: "t1",
      reportedToCaller: true,
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(h.delivered).toHaveLength(0);
    // Subscription MUST remain alive!
    expect(subs.isSubscribed({ subscriberAgentId: "parent", targetAgentId: "child" })).toBe(true);

    // Turn 2 finishes without direct send_agent_prompt -> parent IS notified.
    h.setRootWork("child", true);
    stream.push({
      kind: "activity",
      snapshot: makeChildSnapshot("child", "parent", { status: "running" }),
    });
    h.setRootWork("child", false);
    stream.replies.set("t2", "Turn 2 reply");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle" }),
      error: null,
      turnId: "t2",
      reportedToCaller: false,
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(h.delivered[0]?.text).toContain("Turn 2 reply");
  });

  test("archive/delete rules: self-archive silent, already-idle silent, active notifies closed, unsubscribed queued prompt gets #13284 receipt", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    // 1. Self-initiated archive of active child -> silent for actor, notifies other subscriber!
    h.setRootWork("child", true);
    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      initiallyActive: true,
    });
    await subs.subscribe({
      subscriberAgentId: "peer",
      targetAgentId: "child",
      initiallyActive: true,
    });
    await subs.onAgentClosed({
      agentId: "child",
      reason: "archived",
      actorAgentId: "parent",
      title: "Child Worker",
      wasActive: true,
    });

    expect(subs.isSubscribed({ subscriberAgentId: "parent", targetAgentId: "child" })).toBe(false);
    expect(subs.isSubscribed({ subscriberAgentId: "peer", targetAgentId: "child" })).toBe(false);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]?.recipientId).toBe("peer");
    expect(h.delivered[0]?.source).toMatchObject({
      kind: "agent-notification",
      event: "closed",
      title: "Child Worker",
    });
    expect(h.delivered[0]?.text).toContain("was archived.");

    // 2. Already-idle target archived by someone else -> silent for durable subscribers!
    h.delivered.length = 0;
    h.setRootWork("b", false);
    await subs.subscribe({ subscriberAgentId: "a", targetAgentId: "b", initiallyActive: false });
    await subs.onAgentClosed({
      agentId: "b",
      reason: "archived",
      title: "Idle B",
      wasActive: false,
    });
    expect(subs.isSubscribed({ subscriberAgentId: "a", targetAgentId: "b" })).toBe(false);
    expect(h.delivered).toHaveLength(0);

    // 3. Unsubscribed queued send_agent_prompt dropped on delete -> #13284 delivery-failure receipt!
    await subs.onQueuedMessageDropped({
      recipientId: "gone-target",
      messageId: "queued-msg-42",
      reason: "deleted",
      source: { kind: "agent-message", agentId: "peer" },
    });
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]?.recipientId).toBe("peer");
    expect(h.delivered[0]?.text).toBe(
      "Agent gone-target was deleted before your queued message (queued-msg-42) was delivered.\n\nServer: srv_local",
    );
  });

  test("daemon restart preserves subscription without replaying already-notified turn, and catches up missed turn", async () => {
    const h = createHarness();
    const first = h.makeSubscriptions();
    activeInstances.push(first);
    await first.start();

    h.setRootWork("child", true);
    await first.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      boundToParent: true,
      initiallyActive: true,
    });
    await vi.waitFor(() => h.streamFor("parent", "child"));
    h.setRootWork("child", false);
    h.localInfos.set("child", {
      title: "Child",
      status: "idle",
      waitingOn: 0,
      archived: false,
      lastSettledTurnId: "t1",
    });
    h.streamFor("parent", "child").replies.set("t1", "Turn 1 done");
    h.streamFor("parent", "child").push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle" }),
      error: null,
      turnId: "t1",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    await first.close();
    activeInstances.pop();

    // Restart 1: same lastSettledTurnId ("t1") -> NO duplicate replay!
    const second = h.makeSubscriptions();
    activeInstances.push(second);
    await second.start();
    await vi.waitFor(() => h.streamFor("parent", "child"));
    h.streamFor("parent", "child").replies.set("t1", "Turn 1 done");
    h.streamFor("parent", "child").push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle" }),
      error: null,
      turnId: "t1",
      fromInitial: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.delivered).toHaveLength(1);
    await second.close();
    activeInstances.pop();

    // Restart 2: a newer turn ("t2") settled before crash without notifying -> catches up once!
    h.localInfos.set("child", {
      title: "Child",
      status: "idle",
      waitingOn: 0,
      archived: false,
      lastSettledTurnId: "t2",
    });
    const third = h.makeSubscriptions();
    activeInstances.push(third);
    await third.start();
    await vi.waitFor(() => h.streamFor("parent", "child"));
    h.streamFor("parent", "child").replies.set("t2", "Missed Turn 2");
    h.streamFor("parent", "child").push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle" }),
      error: null,
      turnId: "t2",
      fromInitial: true,
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(2));
    expect(h.delivered[1]?.text).toContain("Missed Turn 2");
  });

  test("cross-host durable subscription retries past 3 unreachable blips and cleans up only on host removed", async () => {
    let streamAfterReconnect: FakeObservationStream | null = null;
    const h = createHarness({
      retryDelayMs: 5,
      openHook(_record, attempt) {
        if (attempt <= 4) {
          return new HostObservationError("unreachable");
        }
        if (attempt === 5) {
          streamAfterReconnect = new FakeObservationStream();
          return streamAfterReconnect;
        }
        return new HostObservationError("removed");
      },
    });
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "remote-child",
      targetServerId: "srv_remote",
      initiallyActive: true,
    });

    // Must survive 4 consecutive unreachable failures and connect on attempt 5!
    await vi.waitFor(() => expect(streamAfterReconnect).not.toBeNull(), { timeout: 3000 });
    expect(
      subs.isSubscribed({
        subscriberAgentId: "parent",
        targetAgentId: "remote-child",
        targetServerId: "srv_remote",
      }),
    ).toBe(true);

    streamAfterReconnect!.replies.set("rt1", "Remote work done");
    streamAfterReconnect!.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", { status: "idle", waitingOn: 0 }),
      error: null,
      turnId: "rt1",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(h.delivered[0]?.text).toContain("Remote work done");

    // Now simulate permanent host removal -> notifies and removes subscription.
    streamAfterReconnect!.fail(new HostObservationError("removed"));
    await vi.waitFor(() =>
      expect(
        subs.isSubscribed({
          subscriberAgentId: "parent",
          targetAgentId: "remote-child",
          targetServerId: "srv_remote",
        }),
      ).toBe(false),
    );
    await vi.waitFor(() => expect(h.delivered).toHaveLength(2));
    expect(h.delivered[1]?.text).toContain("Host srv_remote was removed.");
  });

  test("delivers live turn_completed even if a fast turn settled before activity was processed", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    await subs.subscribe({
      subscriberAgentId: "peer",
      targetAgentId: "b",
      initiallyActive: false,
      initialSettledTurnId: "t0",
    });
    await vi.waitFor(() => h.streamFor("peer", "b"));
    const stream = h.streamFor("peer", "b");

    // Fast turn already finished before activity frame is processed: hasLocalRootWork("b") is false.
    h.setRootWork("b", false);
    stream.push({
      kind: "activity",
      snapshot: makeSnapshot("b", { status: "running" }),
    });
    stream.replies.set("t1", "Fast reply");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("b", { status: "idle" }),
      error: null,
      turnId: "t1",
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(h.delivered[0]?.text).toContain("Fast reply");
  });

  test("remote turn_started activity (snapshot: null) does not treat target as deleted and delivers Turn 2", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "remote-child",
      targetServerId: "srv_remote",
      initiallyActive: false,
      initialSettledTurnId: "remote:2026-12-14T10:00:00.000Z",
    });
    await vi.waitFor(() => h.streamFor("parent", "remote-child", "srv_remote"));
    const stream = h.streamFor("parent", "remote-child", "srv_remote");

    // turn_started arrives with snapshot: null -> must NOT trigger handleRemoteClosure!
    stream.push({ kind: "activity", snapshot: null });
    stream.replies.set("remote-turn-2", "Remote Turn 2 reply");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        updatedAt: "2026-12-14T10:01:00.000Z",
      }),
      error: null,
      turnId: "remote-turn-2",
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(h.delivered[0]?.text).toContain("Remote Turn 2 reply");
    expect(
      subs.isSubscribed({
        subscriberAgentId: "parent",
        targetAgentId: "remote-child",
        targetServerId: "srv_remote",
      }),
    ).toBe(true);
  });

  test("idempotent subscribe without boundToParent preserves an existing parent-bound subscription across detach", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    const created = await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      boundToParent: true,
      initiallyActive: true,
    });
    expect(created.boundToParent).toBe(true);

    // Re-subscribing explicitly (as subscribe_agent does, omitting boundToParent) must not clear boundToParent.
    const resubscribed = await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      initiallyActive: true,
    });
    expect(resubscribed.boundToParent).toBe(true);

    await subs.onAgentDetached("child");
    expect(subs.isSubscribed({ subscriberAgentId: "parent", targetAgentId: "child" })).toBe(false);
  });

  test("remote finish uses consistent lastSettledTurnId across live completion and restart without replaying", async () => {
    const h = createHarness();
    const first = h.makeSubscriptions();
    activeInstances.push(first);
    await first.start();

    await first.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "remote-child",
      targetServerId: "srv_remote",
      initiallyActive: true,
    });
    await vi.waitFor(() => h.streamFor("parent", "remote-child", "srv_remote"));
    const settledAt = "2026-12-14T11:00:00.000Z";
    const firstStream = h.streamFor("parent", "remote-child", "srv_remote");
    firstStream.replies.set("provider-turn-1", "Remote Turn 1 done");
    firstStream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        updatedAt: settledAt,
        lastSettledTurnId: "provider-turn-1",
      }),
      error: null,
      turnId: "provider-turn-1",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    await first.close();
    activeInstances.pop();

    // Restart: recovered initial snapshot carries the same lastSettledTurnId -> must NOT replay!
    const second = h.makeSubscriptions();
    activeInstances.push(second);
    await second.start();
    await vi.waitFor(() => h.streamFor("parent", "remote-child", "srv_remote"));
    const secondStream = h.streamFor("parent", "remote-child", "srv_remote");
    secondStream.replies.set("provider-turn-1", "Remote Turn 1 done");
    secondStream.replies.set("provider-turn-2", "Remote Turn 2 done");
    secondStream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        updatedAt: settledAt,
        lastSettledTurnId: "provider-turn-1",
      }),
      error: null,
      turnId: "provider-turn-1",
      fromInitial: true,
    });
    // Follow with a distinct Turn 2 so we verify Turn 1 was skipped without a timer sleep.
    secondStream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        updatedAt: settledAt,
        lastSettledTurnId: "provider-turn-2",
      }),
      error: null,
      turnId: "provider-turn-2",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(2));
    expect(h.delivered[1]?.text).toContain("Remote Turn 2 done");
  });

  async function openReadyWatchFixture(options?: {
    targetServerId?: string | null;
    initialSnapshot?: AgentSnapshotPayload | null;
    storedLastNotifiedTurnId?: string | null;
    initiallyActive?: boolean;
    initialSettledTurnId?: string | null;
    isInitialActive?: () => boolean;
    initialLocalRootWork?: boolean;
    holdObserve?: boolean;
    readTurnReply?: (turnId: string | null) => Promise<string | null>;
  }) {
    const sessionReady = Promise.withResolvers<void>();
    let nextCalls = 0;
    const nextWaiters: Array<{ target: number; resolve: () => void }> = [];
    const targetServerId =
      options?.targetServerId !== undefined ? options.targetServerId : "srv_remote";
    const targetId = targetServerId ? "remote-child" : "child";
    const defaultInitial = makeSnapshot(targetId, { status: "running", lastSettledTurnId: null });
    const host = new ControllableHostObservation({
      initialSnapshot:
        options?.initialSnapshot !== undefined ? options.initialSnapshot : defaultInitial,
      holdObserve: options?.holdObserve,
      readTurnReply: options?.readTurnReply,
    });

    const h = createHarness({
      openHook: async (record, _attempt, signal, reportTracker) => {
        const session = await openSubscriptionObservation({
          resolver: { use: async (_server, action) => action(host) },
          record,
          signal,
          reportTracker,
          isInitialActive: options?.isInitialActive,
        });
        sessionReady.resolve();
        return {
          ...session,
          next() {
            nextCalls += 1;
            for (let i = nextWaiters.length - 1; i >= 0; i--) {
              if (nextCalls >= nextWaiters[i]!.target) {
                nextWaiters[i]!.resolve();
                nextWaiters.splice(i, 1);
              }
            }
            return session.next();
          },
        };
      },
    });
    if (options?.initialLocalRootWork && targetServerId === null) {
      h.setRootWork(targetId, true);
    }
    if (options?.storedLastNotifiedTurnId !== undefined) {
      await h.store.upsert({
        subscriberAgentId: "parent",
        targetAgentId: targetId,
        targetServerId,
        boundToParent: false,
        lastNotifiedTurnId: options.storedLastNotifiedTurnId,
      });
    }
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    if (options?.storedLastNotifiedTurnId === undefined) {
      await subs.subscribe({
        subscriberAgentId: "parent",
        targetAgentId: targetId,
        targetServerId,
        initiallyActive: options?.initiallyActive ?? true,
        ...(options?.initialSettledTurnId !== undefined
          ? { initialSettledTurnId: options.initialSettledTurnId }
          : {}),
      });
    }
    await host.observed.promise;
    if (!host.observeGate) await sessionReady.promise;

    return {
      h,
      subs,
      waitForNextPull: (count: number) =>
        nextCalls >= count
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              nextWaiters.push({ target: count, resolve });
            }),
      emit: (snapshot: AgentSnapshotPayload | null, event?: AgentStreamEvent) =>
        host.emitSnapshot(snapshot, event),
      resolveObserve: async (current: AgentSnapshotPayload | null) => {
        host.observeGate?.resolve(current);
        await sessionReady.promise;
      },
      setReadTurnReply: (fn: (turnId: string | null) => Promise<string | null>) => {
        host.readTurnReplyHandler = fn;
      },
    };
  }

  test("slow readTurnReply on turn 1 preserves turn 2 direct report and still notifies turn 3 cleanly", async () => {
    const turn1Read = Promise.withResolvers<string | null>();
    const turn1ReadStarted = Promise.withResolvers<void>();
    const fixture = await openReadyWatchFixture({
      readTurnReply: async (turnId) => {
        if (turnId === "turn-1") {
          turn1ReadStarted.resolve();
          return turn1Read.promise;
        }
        if (turnId === "turn-3") return "Turn 3 reply";
        return null;
      },
    });

    // Turn 1 settles without reporting and blocks on slow enrichment read.
    fixture.emit(
      makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        lastSettledTurnId: "turn-1",
      }),
      { type: "turn_completed", provider: "codex", turnId: "turn-1" },
    );
    await turn1ReadStarted.promise;

    // While turn 1's reply read is blocked, turn 2 starts, sends a direct report, and settles.
    fixture.emit(null, { type: "turn_started", provider: "codex", turnId: "turn-2" });
    for (const listener of fixture.h.enqueuedListeners) {
      listener({
        recipientId: "parent",
        id: "direct-report-turn-2",
        source: { kind: "agent-message", agentId: "remote-child", serverId: "srv_remote" },
      });
    }
    fixture.emit(
      makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        lastSettledTurnId: "turn-2",
      }),
      { type: "turn_completed", provider: "codex", turnId: "turn-2" },
    );

    // Turn 3 then runs and finishes without reporting.
    fixture.emit(null, { type: "turn_started", provider: "codex", turnId: "turn-3" });
    fixture.emit(
      makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        lastSettledTurnId: "turn-3",
      }),
      { type: "turn_completed", provider: "codex", turnId: "turn-3" },
    );

    turn1Read.resolve("Turn 1 reply");
    await vi.waitFor(() => expect(fixture.h.delivered).toHaveLength(2));
    expect(fixture.h.delivered[0]?.text).toContain("Turn 1 reply");
    expect(fixture.h.delivered[1]?.text).toContain("Turn 3 reply");
  });

  test("readTurnReply transient failure retries and exhausted failure still delivers settlement without dropping", async () => {
    let turn1Attempts = 0;
    let turn2Attempts = 0;
    const stream = new FakeObservationStream();
    stream.readTurnReply = async (turnId) => {
      if (turnId === "turn-1") {
        turn1Attempts += 1;
        if (turn1Attempts === 1) throw new Error("Transient timeline RPC timeout");
        return "Recovered Turn 1 reply";
      }
      if (turnId === "turn-2") {
        turn2Attempts += 1;
        throw new Error("Persistent timeline RPC timeout");
      }
      return null;
    };
    const h = createHarness({ openHook: () => stream, readReplyRetryDelayMs: 0 });
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "remote-child",
      targetServerId: "srv_remote",
      initiallyActive: true,
    });
    await vi.waitFor(() => h.streamFor("parent", "remote-child", "srv_remote"));

    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        lastSettledTurnId: "turn-1",
      }),
      error: null,
      turnId: "turn-1",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(turn1Attempts).toBe(2);
    expect(h.delivered[0]?.text).toContain("Recovered Turn 1 reply");

    // Exhausted readTurnReply must STILL deliver Turn 2 (enrichment never gates settlement).
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", {
        status: "idle",
        waitingOn: 0,
        lastSettledTurnId: "turn-2",
      }),
      error: null,
      turnId: "turn-2",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(2));
    expect(turn2Attempts).toBe(3);
    expect(h.delivered[1]?.text).toContain("finished.");
  });

  test("physical link drop, offline catch-up, and subsequent live turn deliver every turn without dropping Turn 4", async () => {
    const streams: FakeObservationStream[] = [];
    const h = createHarness({
      retryDelayMs: 1,
      openHook() {
        const s = new FakeObservationStream();
        streams.push(s);
        return s;
      },
    });
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "remote-child",
      targetServerId: "srv_remote",
      initiallyActive: true,
    });
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    // Turn 1 live
    streams[0]!.replies.set("turn-1", "TURN_1");
    streams[0]!.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-1" }),
      error: null,
      turnId: "turn-1",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));

    // Drop link while idle -> reconnect sees turn-1 (no replay), then Turn 2 runs live.
    streams[0]!.fail(new HostObservationError("unreachable"));
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    streams[1]!.replies.set("turn-1", "TURN_1");
    streams[1]!.replies.set("turn-2", "TURN_2");
    streams[1]!.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-1" }),
      error: null,
      turnId: "turn-1",
      fromInitial: true,
    });
    streams[1]!.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-2" }),
      error: null,
      turnId: "turn-2",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(2));

    // Drop link, Turn 3 completes offline, reconnect catches up Turn 3, then Turn 4 runs live.
    streams[1]!.fail(new HostObservationError("unreachable"));
    await vi.waitFor(() => expect(streams).toHaveLength(3));
    streams[2]!.replies.set("turn-3", "TURN_3_OFFLINE");
    streams[2]!.replies.set("turn-4", "TURN_4_LIVE");
    streams[2]!.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-3" }),
      error: null,
      turnId: "turn-3",
      fromInitial: true,
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(3));
    expect(h.delivered[2]?.text).toContain("TURN_3_OFFLINE");

    streams[2]!.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-4" }),
      error: null,
      turnId: "turn-4",
    });
    await vi.waitFor(() => expect(h.delivered).toHaveLength(4));
    expect(h.delivered[3]?.text).toContain("TURN_4_LIVE");
  });

  test("two distinct remote turns sharing the exact same updatedAt timestamp both deliver once", async () => {
    const h = createHarness();
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "remote-child",
      targetServerId: "srv_remote",
      initiallyActive: true,
    });
    await vi.waitFor(() => h.streamFor("parent", "remote-child", "srv_remote"));
    const stream = h.streamFor("parent", "remote-child", "srv_remote");
    const sameUpdatedAt = "2026-12-14T12:00:00.000Z";

    stream.replies.set("same-ts-1", "First turn");
    stream.replies.set("same-ts-2", "Second turn");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", {
        status: "idle",
        updatedAt: sameUpdatedAt,
        lastSettledTurnId: "same-ts-1",
      }),
      error: null,
      turnId: "same-ts-1",
    });
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("remote-child", {
        status: "idle",
        updatedAt: sameUpdatedAt,
        lastSettledTurnId: "same-ts-2",
      }),
      error: null,
      turnId: "same-ts-2",
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(2));
    expect(h.delivered[0]?.text).toContain("First turn");
    expect(h.delivered[1]?.text).toContain("Second turn");
  });

  test.each(["initial-first", "live-first"] as const)(
    "initial read and live stream arriving %s for the same lastSettledTurnId deliver strictly once",
    async (order) => {
      const h = createHarness();
      const subs = h.makeSubscriptions();
      activeInstances.push(subs);
      await subs.start();

      await subs.subscribe({
        subscriberAgentId: "parent",
        targetAgentId: "remote-child",
        targetServerId: "srv_remote",
        initiallyActive: true,
      });
      await vi.waitFor(() => h.streamFor("parent", "remote-child", "srv_remote"));
      const stream = h.streamFor("parent", "remote-child", "srv_remote");

      const initialEvent: SubscriptionObservationEvent = {
        kind: "outcome",
        status: "idle",
        final: makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-dup" }),
        error: null,
        turnId: "turn-dup",
        fromInitial: true,
      };
      const liveEvent: SubscriptionObservationEvent = {
        kind: "outcome",
        status: "idle",
        final: makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-dup" }),
        error: null,
        turnId: "turn-dup",
      };

      stream.replies.set("turn-dup", "Turn dup");
      stream.replies.set("turn-after", "Turn after");
      if (order === "initial-first") {
        stream.push(initialEvent);
        stream.push(liveEvent);
      } else {
        stream.push(liveEvent);
        stream.push(initialEvent);
      }

      // Push a sentinel Turn 2 to deterministically verify Turn 1 only delivered once.
      stream.push({
        kind: "outcome",
        status: "idle",
        final: makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-after" }),
        error: null,
        turnId: "turn-after",
      });

      await vi.waitFor(() => expect(h.delivered).toHaveLength(2));
      expect(h.delivered[0]?.text).toContain("Turn dup");
      expect(h.delivered[1]?.text).toContain("Turn after");
    },
  );

  test("queued prompt during quiet window defers an unsent settlement until the queued turn finishes", async () => {
    let queuedPromptPending = true;
    const fixture = await openReadyWatchFixture({
      targetServerId: null,
      initialSnapshot: makeSnapshot("child", { status: "idle", lastSettledTurnId: "turn-1" }),
      initiallyActive: true,
      initialLocalRootWork: true,
      isInitialActive: () => queuedPromptPending,
      readTurnReply: async (turnId) => (turnId === "turn-2" ? "New Turn 2" : "Unsent Turn 1"),
    });

    // Wait for initial activity frame to be processed while queued root work is still pending.
    await fixture.waitForNextPull(2);
    fixture.h.localInfos.set("child", {
      title: "child",
      status: "idle",
      waitingOn: 0,
      archived: false,
      lastSettledTurnId: "turn-1",
    });

    // Emit an UNSENT idle settlement for turn-1 while the queued prompt still holds local root work.
    fixture.emit(makeSnapshot("child", { status: "idle", lastSettledTurnId: "turn-1" }), undefined);

    // Wait until the watch has finished processing turn-1 and polled for the next event.
    await fixture.waitForNextPull(3);
    expect(fixture.h.delivered).toHaveLength(0);
    expect(fixture.subs.awaitedCount("parent")).toBe(1);

    // Now the queued prompt runs Turn 2 and clears local root work -> only Turn 2 delivers.
    fixture.emit(makeSnapshot("child", { status: "running", lastSettledTurnId: "turn-1" }), {
      type: "turn_started",
      provider: "codex",
      turnId: "turn-2",
    });
    queuedPromptPending = false;
    fixture.h.setRootWork("child", false);
    fixture.h.localInfos.set("child", {
      title: "child",
      status: "idle",
      waitingOn: 0,
      archived: false,
      lastSettledTurnId: "turn-2",
    });
    fixture.emit(makeSnapshot("child", { status: "idle", lastSettledTurnId: "turn-2" }), {
      type: "turn_completed",
      provider: "codex",
      turnId: "turn-2",
    });

    await vi.waitFor(() => expect(fixture.h.delivered).toHaveLength(1));
    expect(fixture.h.delivered[0]?.text).toContain("New Turn 2");
    expect(fixture.subs.awaitedCount("parent")).toBe(0);
  });

  test("persisted remote:<updatedAt> row silently rebaselines once on upgrade and delivers subsequent turns", async () => {
    const h = createHarness();
    await h.store.upsert({
      subscriberAgentId: "parent",
      targetAgentId: "remote-child",
      targetServerId: "srv_remote",
      boundToParent: true,
      lastNotifiedTurnId: "remote:2026-12-14T10:00:00.000Z",
    });
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();
    await vi.waitFor(() => h.streamFor("parent", "remote-child", "srv_remote"));
    const stream = h.streamFor("parent", "remote-child", "srv_remote");

    // First snapshot from upgraded remote daemon carries real lastSettledTurnId -> silent rebaseline!
    stream.replies.set("turn-legacy-1", "Already notified before upgrade");
    stream.replies.set("turn-after-upgrade-2", "Post-upgrade Turn 2");
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("remote-child", "parent", {
        status: "idle",
        updatedAt: "2026-12-14T10:00:00.000Z",
        lastSettledTurnId: "turn-legacy-1",
        labels: { "paseo.parent-server-id": "srv_local" },
      }),
      error: null,
      turnId: "turn-legacy-1",
      fromInitial: true,
    });

    // Subsequent Turn 2 MUST deliver normally!
    stream.push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("remote-child", "parent", {
        status: "idle",
        updatedAt: "2026-12-14T10:05:00.000Z",
        lastSettledTurnId: "turn-after-upgrade-2",
        labels: { "paseo.parent-server-id": "srv_local" },
      }),
      error: null,
      turnId: "turn-after-upgrade-2",
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
    expect(h.delivered[0]?.text).toContain("Post-upgrade Turn 2");
    const persisted = await h.store.get("parent", "remote-child", "srv_remote");
    expect(persisted?.lastNotifiedTurnId).toBe("turn-after-upgrade-2");
  });

  test("legacy remote host direct report suppresses finish notice through the subscription boundary", async () => {
    const fixture = await openReadyWatchFixture({
      readTurnReply: async (turnId) =>
        turnId === "remote:2026-05-01T00:02:00.000Z" ? "Turn 2 reply" : "Turn 1 reply",
    });

    // Turn 1: legacy host strips turnId from turn_started; child sends direct report; quiet upsert is stamped.
    fixture.emit(null, { type: "turn_started", provider: "codex" });
    for (const listener of fixture.h.enqueuedListeners) {
      listener({
        recipientId: "parent",
        id: "legacy-direct-report-1",
        source: { kind: "agent-message", agentId: "remote-child", serverId: "srv_remote" },
      });
    }
    fixture.emit(
      makeSnapshot("remote-child", {
        status: "idle",
        lastSettledTurnId: "remote:2026-05-01T00:01:00.000Z",
      }),
      undefined,
    );

    // Turn 2: runs without a direct report and delivers once.
    fixture.emit(null, { type: "turn_started", provider: "codex" });
    fixture.emit(
      makeSnapshot("remote-child", {
        status: "idle",
        lastSettledTurnId: "remote:2026-05-01T00:02:00.000Z",
      }),
      undefined,
    );

    await vi.waitFor(() => expect(fixture.h.delivered).toHaveLength(1));
    expect(fixture.h.delivered[0]?.text).toContain("Turn 2 reply");
  });

  test("startup frames A -> running -> B with current = B delivers only B when A was already saved", async () => {
    const fixture = await openReadyWatchFixture({
      storedLastNotifiedTurnId: "turn-A",
      holdObserve: true,
      readTurnReply: async (turnId) => (turnId === "turn-B" ? "Turn B reply" : "Turn A reply"),
    });

    // Live frames arrive during host.observe() before current resolves.
    fixture.emit(
      makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-A" }),
      undefined,
    );
    fixture.emit(makeSnapshot("remote-child", { status: "running", lastSettledTurnId: "turn-A" }), {
      type: "turn_started",
      provider: "codex",
      turnId: "turn-B",
    });
    fixture.emit(makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-B" }), {
      type: "turn_completed",
      provider: "codex",
      turnId: "turn-B",
    });

    // current is never older than frames already delivered (matches turn-B).
    await fixture.resolveObserve(
      makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-B" }),
    );

    // Follow with a sentinel turn C to confirm A was never replayed and B delivered strictly once.
    const repliesByTurn: Record<string, string> = {
      "turn-A": "Turn A reply",
      "turn-B": "Turn B reply",
      "turn-C": "Turn C reply",
    };
    fixture.setReadTurnReply(async (turnId) => (turnId ? (repliesByTurn[turnId] ?? null) : null));
    fixture.emit(
      makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-C" }),
      undefined,
    );

    await vi.waitFor(() => expect(fixture.h.delivered).toHaveLength(2));
    expect(fixture.h.delivered[0]?.text).toContain("Turn B reply");
    expect(fixture.h.delivered[1]?.text).toContain("Turn C reply");
  });

  test("permission resolved during watch startup is never delivered to the parent", async () => {
    const fixture = await openReadyWatchFixture({
      holdObserve: true,
      readTurnReply: async (turnId) => (turnId === "turn-after" ? "Done after perm" : null),
    });

    const stalePermission = {
      id: "perm-startup-1",
      provider: "codex" as const,
      name: "Bash",
      kind: "tool" as const,
      input: { command: "ls" },
    };
    fixture.emit(null, {
      type: "permission_resolved",
      provider: "codex",
      requestId: "perm-startup-1",
    });
    await fixture.resolveObserve(
      makeSnapshot("remote-child", {
        status: "running",
        lastSettledTurnId: null,
        pendingPermissions: [stalePermission],
      }),
    );

    // Emit a sentinel settled turn to prove the resolved startup permission was never delivered.
    fixture.emit(
      makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "turn-after" }),
      undefined,
    );

    await vi.waitFor(() => expect(fixture.h.delivered).toHaveLength(1));
    expect(fixture.h.delivered[0]?.text).toContain("Done after perm");
    expect(fixture.h.delivered[0]?.text).not.toContain("needs permission");
  });

  test.each(["same-tick", "during-reply-read"] as const)(
    "ordered remote idle upsert followed by turn_canceled (%s) delivers one cancellation through the real observation session",
    async (timing) => {
      const replyRead = Promise.withResolvers<string | null>();
      const replyReadStarted = Promise.withResolvers<void>();
      const fixture = await openReadyWatchFixture({
        readTurnReply: async () => {
          replyReadStarted.resolve();
          return replyRead.promise;
        },
      });

      const canceledSnap = makeSnapshot("remote-child", {
        status: "idle",
        lastSettledTurnId: "t-cancel",
      });
      if (timing === "same-tick") {
        // Both frames arrive before the watch starts reading the reply; buffer upgrades idle -> canceled in-place.
        fixture.setReadTurnReply(async () => null);
        fixture.emit(canceledSnap, undefined);
        fixture.emit(canceledSnap, {
          type: "turn_canceled",
          provider: "codex",
          turnId: "t-cancel",
        });
      } else {
        // agent_update arrives first and starts readTurnReply; turn_canceled arrives before readTurnReply resolves.
        fixture.emit(canceledSnap, undefined);
        await replyReadStarted.promise;
        fixture.emit(canceledSnap, {
          type: "turn_canceled",
          provider: "codex",
          turnId: "t-cancel",
        });
        replyRead.resolve(null);
      }

      await vi.waitFor(() => expect(fixture.h.delivered).toHaveLength(1));
      expect(fixture.h.delivered[0]?.text).toContain("was canceled.");
      expect(fixture.h.delivered[0]?.source).toMatchObject({
        kind: "agent-notification",
        event: "errored",
      });

      // Follow with a subsequent normal turn to confirm no duplicate delivery for t-cancel.
      fixture.setReadTurnReply(async () => "Turn 2 finished");
      fixture.emit(
        makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "t-after" }),
        undefined,
      );
      await vi.waitFor(() => expect(fixture.h.delivered).toHaveLength(2));
      expect(fixture.h.delivered[1]?.text).toContain("Turn 2 finished");
    },
  );

  test("permission resolved while reply lookup is in flight never wakes the parent through the real observation session", async () => {
    const replyRead = Promise.withResolvers<string | null>();
    const replyReadStarted = Promise.withResolvers<void>();
    const fixture = await openReadyWatchFixture({
      readTurnReply: async () => {
        replyReadStarted.resolve();
        return replyRead.promise;
      },
    });

    // 1. Permission arrives and watch starts reading reply text before notifying parent.
    fixture.emit(makeSnapshot("remote-child", { status: "running", lastSettledTurnId: null }), {
      type: "permission_requested",
      provider: "codex",
      request: {
        id: "perm-inflight-1",
        provider: "codex",
        name: "Bash",
        kind: "tool",
        input: { command: "ls" },
      },
    });
    await replyReadStarted.promise;

    // 2. Permission is resolved while reply lookup is still pending.
    fixture.emit(null, {
      type: "permission_resolved",
      provider: "codex",
      requestId: "perm-inflight-1",
    });
    replyRead.resolve("Prior assistant response");

    // 3. Emit a sentinel finished turn to prove no permission notification was delivered ahead of it.
    fixture.setReadTurnReply(async () => "Turn settled cleanly");
    fixture.emit(
      makeSnapshot("remote-child", { status: "idle", lastSettledTurnId: "t-after-perm" }),
      undefined,
    );

    await vi.waitFor(() => expect(fixture.h.delivered).toHaveLength(1));
    expect(fixture.h.delivered[0]?.text).toContain("Turn settled cleanly");
    expect(fixture.h.delivered[0]?.text).not.toContain("needs permission");
  });

  test("retries the same event when notification delivery throws transiently instead of dropping it", async () => {
    let attempts = 0;
    const h = createHarness({
      retryDelayMs: 5,
      beforeEnqueue() {
        attempts += 1;
        if (attempts === 1) throw new Error("Subscriber queue temporarily full");
      },
    });
    const subs = h.makeSubscriptions();
    activeInstances.push(subs);
    await subs.start();

    h.setRootWork("child", true);
    await subs.subscribe({
      subscriberAgentId: "parent",
      targetAgentId: "child",
      boundToParent: true,
      initiallyActive: true,
    });
    await vi.waitFor(() => h.streamFor("parent", "child"));
    h.setRootWork("child", false);
    h.streamFor("parent", "child").replies.set("t-retry", "Retried final result");
    h.streamFor("parent", "child").push({
      kind: "outcome",
      status: "idle",
      final: makeChildSnapshot("child", "parent", { status: "idle" }),
      error: null,
      turnId: "t-retry",
    });

    await vi.waitFor(() => expect(h.delivered).toHaveLength(1), { timeout: 3000 });
    expect(attempts).toBe(2);
    expect(h.delivered[0]?.text).toContain("Retried final result");
  });

  test("cross-host mutual subscription (A <-> B) returns both to waitingOn = 0 when A finishes while H1 -> H2 -> H2 still propagates localWaitingOn", async () => {
    const h1 = createHarness({ serverId: "srv_1" });
    const h2 = createHarness({ serverId: "srv_2" });
    const subs1 = h1.makeSubscriptions();
    const subs2 = h2.makeSubscriptions();
    activeInstances.push(subs1, subs2);
    await subs1.start();
    await subs2.start();

    // A on srv_1 subscribes to B on srv_2; B on srv_2 subscribes to A on srv_1.
    await subs1.subscribe({
      subscriberAgentId: "a",
      targetAgentId: "b",
      targetServerId: "srv_2",
      initiallyActive: false,
    });
    await subs2.subscribe({
      subscriberAgentId: "b",
      targetAgentId: "a",
      targetServerId: "srv_1",
      initiallyActive: false,
    });
    await vi.waitFor(() => h1.streamFor("a", "b", "srv_2") && h2.streamFor("b", "a", "srv_1"));
    const streamAtoB = h1.streamFor("a", "b", "srv_2");
    const streamBtoA = h2.streamFor("b", "a", "srv_1");

    // 1. A starts running on srv_1 -> B sees A running -> B.awaitedCount = 1, B.localAwaitedCount = 0!
    streamBtoA.push({
      kind: "activity",
      snapshot: makeSnapshot("a", { status: "running", waitingOn: 0, localWaitingOn: 0 }),
    });
    await vi.waitFor(() => expect(subs2.awaitedCount("b")).toBe(1));
    expect(subs2.localAwaitedCount("b")).toBe(0);

    // B's snapshot published to srv_1 has waitingOn = 1 (from remote A) and localWaitingOn = 0.
    // A must NOT treat B as active, so A stays at awaitedCount = 0!
    streamAtoB.push({
      kind: "state_change",
      snapshot: makeSnapshot("b", { status: "idle", waitingOn: 1, localWaitingOn: 0 }),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(subs1.awaitedCount("a")).toBe(0);

    // 2. A finishes on srv_1 -> B receives A's finish notice and BOTH return to awaitedCount = 0!
    streamBtoA.replies.set("a-t1", "A finished");
    streamBtoA.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("a", {
        status: "idle",
        waitingOn: 0,
        localWaitingOn: 0,
        updatedAt: "2026-12-14T12:00:00.000Z",
      }),
      error: null,
      turnId: "a-t1",
    });
    await vi.waitFor(() => expect(h2.delivered).toHaveLength(1));
    expect(h2.delivered[0]?.text).toContain("A finished");
    await vi.waitFor(() => expect(subs2.awaitedCount("b")).toBe(0));
    expect(subs1.awaitedCount("a")).toBe(0);

    // 3. H1(A) -> H2(B) -> H2(C): when B has local work on srv_2 (localWaitingOn = 1), A DOES wait on B!
    streamAtoB.push({
      kind: "activity",
      snapshot: makeSnapshot("b", { status: "idle", waitingOn: 1, localWaitingOn: 1 }),
    });
    await vi.waitFor(() => expect(subs1.awaitedCount("a")).toBe(1));

    streamAtoB.replies.set("b-t1", "B finished local C");
    streamAtoB.push({
      kind: "outcome",
      status: "idle",
      final: makeSnapshot("b", {
        status: "idle",
        waitingOn: 0,
        localWaitingOn: 0,
        updatedAt: "2026-12-14T12:05:00.000Z",
        lastSettledTurnId: "b-t1",
      }),
      error: null,
      turnId: "b-t1",
    });
    await vi.waitFor(() => expect(h1.delivered).toHaveLength(1));
    expect(h1.delivered[0]?.text).toContain("B finished local C");
    await vi.waitFor(() => expect(subs1.awaitedCount("a")).toBe(0));
  });
});
