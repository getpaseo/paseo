import { createTempDir } from "../../../test-utils/temp-dir.js";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { expect, onTestFinished, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../../database/index.js";
import { gate } from "../../test-utils/gate.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createSqliteAgentMessageQueueStore,
  MAX_AGENT_QUEUE_DEPTH,
} from "../agent-messages/index.js";
import { AgentTurnBusyError } from "../agent-prompt.js";
import { observeAgent, type AgentFrame, type HostObservation } from "../host-operations/index.js";
import { OmpAgentClient } from "../providers/omp/agent.js";
import { projectTestStoredAgent } from "../test-utils/agent-projector.js";
import {
  agentSubscriptionsSchema,
  commitManagedCompletion,
  createAgentSubscriptions,
  createSqliteAgentSubscriptionStore,
} from "./index.js";
import { openSubscriptionObservation } from "./internal/observation-stream.js";

// The host supplies frames and controls the turn boundary. Observation, publication,
// persistence, recovery and the coordinator (including out-of-band offers) are real.
async function scenario(options: { otherProvider?: boolean; retryDelayMs?: number } = {}) {
  const home = await createTempDir("managed-completion-");
  const logger = createTestLogger();
  const omp = new OmpAgentClient({ logger });
  const handlers = new Map<string, (frame: AgentFrame) => void>();
  const settled = new Map<string, string>();
  const busy = new Set(["parent"]);
  const suppressed = new Set<string>();
  const opened: string[] = [];
  const notices: string[] = [];
  const batches: string[][] = [];
  const offers: string[] = [];
  const attempts: string[] = [];
  const errors: unknown[] = [];
  const control = {
    failOpen: false,
    opening: undefined as ReturnType<typeof gate> | undefined,
    race: false,
    grace: false,
  };
  const parents = new Map<string, string>();
  function agent(id: string) {
    return observeAgent(
      projectTestStoredAgent({
        id,
        cwd: home,
        provider: "omp",
        lastStatus: busy.has(id) ? "running" : "idle",
        lastSettledTurnId: settled.get(id) ?? null,
        labels: { "paseo.parent-agent-id": parents.get(id) ?? "parent" },
        createdAt: "2026-12-31",
        updatedAt: "2026-12-31",
      }),
      0,
    );
  }
  const host: HostObservation = {
    async observe(id, handler) {
      opened.push(id);
      await control.opening?.pass();
      if (control.failOpen) throw new Error("listener refused");
      handlers.set(id, handler);
      return {
        current: agent(id),
        readTurnReply: async () => "child output",
        release: async () => {
          handlers.delete(id);
        },
      };
    },
  };
  const tasks = new Set<() => void>();
  async function open() {
    const db = openDaemonDatabase({
      path: join(home, "paseo.db"),
      logger,
      modules: [agentSubscriptionsSchema, agentMessageQueueSchema],
    });
    const store = createSqliteAgentSubscriptionStore(db);
    const queue = createSqliteAgentMessageQueueStore(db);
    let stop!: (id: string) => void;
    const messages = createAgentMessageDelivery({
      store: queue,
      schedule: (_, task) => {
        tasks.add(task);
        return () => tasks.delete(task);
      },
      isRunning: (id) => busy.has(id),
      managedCompletionsRequireNewTurn: async () =>
        !options.otherProvider && omp.managedCompletionsRequireNewTurn,
      onStop: (listener) => {
        stop = listener;
        return () => {};
      },
      tryRunOutOfBand: async ({ messageIds }) => {
        offers.push(...messageIds);
        return false;
      },
      dispatch: async (request) => {
        if (control.race) {
          control.race = false;
          busy.add(request.recipientId);
        }
        if (request.idleOnly && busy.has(request.recipientId))
          throw new AgentTurnBusyError("new turn");
        if (!request.admit()) throw new Error("withdrawn");
        batches.push([...request.messageIds]);
        return { disposition: "turn_started", started: Promise.resolve() };
      },
      onError: (error) => errors.push(error),
    });
    messages.onEnqueued(({ id, source }) => {
      if (source?.kind === "agent-notification") notices.push(id);
    });
    const subscriptions = createAgentSubscriptions({
      store,
      logger,
      serverId: "local",
      messages: () => messages,
      retryDelayMs: options.retryDelayMs ?? 30_000,
      commitManagedCompletion: (record, token, message) => {
        attempts.push(message.id);
        return commitManagedCompletion(db, record, token, message);
      },
      open: (record, signal, reportTracker, buffer) =>
        openSubscriptionObservation({
          resolver: { use: async (_, action) => action(host) },
          record,
          signal,
          reportTracker,
          buffer,
        }),
      holdPermissionNotices: () => control.grace,
      callerIsActive: async () => true,
      hasLocalRootWork: (id, excludeNotificationFrom) =>
        busy.has(id) || messages.hasPending(id, { excludeNotificationFrom }),
      wasTurnTriggeredOnlyByNotificationFrom: (_, turnId) => suppressed.has(turnId!),
      getLocalTargetInfo: async (id) => ({
        status: agent(id).snapshot.status,
        archived: false,
        waitingOn: 0,
        lastSettledTurnId: settled.get(id) ?? null,
      }),
    });
    await messages.start();
    await subscriptions.start();
    async function watch(id: string, parent = "parent") {
      parents.set(id, parent);
      return subscriptions.subscribe({
        targetAgentId: id,
        subscriberAgentId: parent,
        boundToParent: true,
        managedCompletion: true,
        initialState: { kind: "starting" },
      });
    }
    return {
      db,
      messages,
      queue,
      store,
      subscriptions,
      watch,
      stop,
      async close() {
        await subscriptions.close();
        await messages.close();
        db.close();
      },
    };
  }
  let current = await open();
  onTestFinished(() => current.close());
  function start(id: string, turnId: string) {
    busy.add(id);
    handlers.get(id)!({ kind: "turn_started", turnId });
  }
  function finish(
    id: string,
    turnId: string,
    type: "turn_completed" | "turn_failed" | "turn_canceled" = "turn_completed",
  ) {
    busy.delete(id);
    settled.set(id, turnId);
    const event =
      type === "turn_failed"
        ? { type, provider: "omp", turnId, error: "failure" }
        : { type, provider: "omp", turnId };
    handlers.get(id)!({ kind: "turn_ended", agent: agent(id), event });
  }
  function permission(id: string, requestId: string) {
    handlers.get(id)!({
      kind: "permission_requested",
      agent: agent(id),
      request: {
        id: requestId,
        provider: "omp",
        name: "Write",
        kind: "tool",
        input: {},
      },
    });
  }
  async function send(
    messageId: string,
    activeTurnBehavior: "queue" | "steer" | "interrupt" = "queue",
    sessionMode?: string,
  ) {
    return current.messages.enqueue({
      recipientId: "parent",
      messageId,
      activeTurnBehavior,
      sessionMode,
      text: messageId,
      source: { kind: "agent-message", agentId: "peer" },
    });
  }
  return {
    ...current,
    start,
    finish,
    send,
    permission,
    control,
    agent,
    busy,
    suppressed,
    handlers,
    opened,
    notices,
    attempts,
    batches,
    offers,
    errors,
    async restart() {
      await current.close();
      current = await open();
      await flush();
      return current;
    },
    async fill() {
      for (let i = 0; i < MAX_AGENT_QUEUE_DEPTH; i++) await send(`slot-${i}`);
    },
    async tick() {
      const due = [...tasks];
      tasks.clear();
      for (const task of due) task();
      await flush();
    },
  };
}

test("registration awaits one open listener, removes a failed install and reuses a live edge", async () => {
  const h = await scenario();
  h.control.opening = gate();
  h.control.failOpen = true;
  const registration = h.watch("A");
  await h.control.opening.enteredDuring(registration);
  h.control.opening.release();
  await expect(registration).rejects.toThrow("listener refused");
  expect(await h.store.list()).toEqual([]);
  h.control.failOpen = false;
  const [first, duplicate] = await Promise.all([h.watch("A"), h.watch("A")]);
  expect(first.id).toBe(duplicate.id);
  expect(h.opened).toEqual(["A", "A"]);
  h.finish("A", "a1");
  await flush();
  expect(h.notices).toEqual([`${first.id}:idle:a1`]);
});

test("100 full slots retain A1 B1 A2 through A3, then transfer singly and restore 1,1,1", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  const b = await h.watch("B");
  const ids = [`${a.id}:idle:a1`, `${b.id}:idle:b1`, `${a.id}:idle:a2`];
  await h.fill();
  h.finish("A", "a1");
  await flush();
  expect(h.attempts).toEqual([ids[0]]);
  h.finish("A", "a1");
  h.finish("B", "b1");
  h.finish("A", "a2");
  h.start("A", "a3");
  await flush();
  expect(h.notices).toEqual([]);
  expect((await h.store.list()).map((row) => row.lastNotifiedTurnId)).toEqual([null, null]);
  for (const index of [0, 1, 2]) {
    await h.messages.withdraw("parent", `slot-${index}`);
    await flush();
    expect(h.notices).toEqual(ids.slice(0, index + 1));
  }
  const counts = (rows: { id: string }[]) =>
    ids.map((id) => rows.filter((row) => row.id === id).length);
  expect(counts(await h.queue.listAll())).toEqual([1, 1, 1]);
  const next = await h.restart();
  const restored = await next.queue.listAll();
  expect(counts(restored)).toEqual([1, 1, 1]);
  expect(restored.slice(-3).map(({ id, state }) => [id, state])).toEqual(
    ids.map((id) => [id, "queued"]),
  );
  expect(h.notices).toEqual(ids);
  expect(h.batches).toEqual([]);
});

test("dependency clearance freezes the eligible turn, later permission and sibling detach cannot preempt it", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  const b = await h.watch("B");
  await h.watch("C");
  await h.fill();
  await h.messages.enqueue({
    recipientId: "A",
    messageId: "dependency",
    text: "wait",
    source: { kind: "agent-message", agentId: "other" },
  });
  h.finish("A", "deferred");
  h.start("A", "a1");
  h.finish("A", "a1");
  h.finish("C", "c1");
  await flush();
  expect(h.attempts).toHaveLength(1);
  await h.messages.withdraw("A", "dependency");
  h.finish("B", "b1");
  h.start("A", "a2");
  h.permission("A", "p");
  await h.subscriptions.onAgentDetached("C");
  await flush();
  expect(h.attempts.at(-1)).toBe(`${a.id}:idle:a1`);
  await h.messages.withdraw("parent", "slot-0");
  await flush();
  expect(h.notices).toEqual([`${a.id}:idle:a1`]);
  await h.messages.withdraw("parent", "slot-1");
  await flush();
  expect(h.notices).toEqual([`${a.id}:idle:a1`, `${b.id}:idle:b1`]);
});

test.each(["AFTER INSERT ON agent_message_queue_items", "AFTER UPDATE ON agent_subscriptions"])(
  "rollback %s leaves no row, sequence, cursor, wake or reservation; retry transfers the same head",
  async (point) => {
    const h = await scenario({ retryDelayMs: 1 });
    const a = await h.watch("A");
    const id = `${a.id}:idle:a1`;
    h.db.write((sql) =>
      sql.exec(`CREATE TRIGGER fault ${point} BEGIN SELECT RAISE(ABORT, 'fault'); END`),
    );
    const wakes: string[][] = [];
    h.messages.onChange((parent) => wakes.push(h.messages.pendingMessageIds(parent)));
    h.finish("A", "a1");
    await flush();
    expect(h.attempts[0]).toBe(id);
    expect(await h.queue.listAll()).toEqual([]);
    expect(
      h.db.read((sql) => sql.all("SELECT next_seq FROM agent_message_queue_recipients")),
    ).toEqual([]);
    expect((await h.store.list())[0]?.lastNotifiedTurnId).toBeNull();
    expect(h.messages.dispatchOf("parent", id)).toBeUndefined();
    expect(h.notices).toEqual([]);
    expect(wakes).toEqual([]);
    expect(h.subscriptions.awaitedCount("parent")).toBe(1);
    const published = gate();
    h.messages.onEnqueued(() => published.enter());
    h.messages.onChange(() => {
      throw new Error("observer");
    });
    h.db.write((sql) => sql.exec("DROP TRIGGER fault"));
    await published.entered;
    expect(wakes).toEqual([[id]]);
    expect(h.errors).toEqual([new Error("observer")]);
    expect(await h.queue.listAll()).toMatchObject([{ id, seq: 1 }]);
    expect((await h.store.list())[0]?.lastNotifiedTurnId).toBe("a1");
    expect(h.subscriptions.awaitedCount("parent")).toBe(0);
  },
);

test("reciprocal suppression waits behind publication, not dispatch, and withdrawal never resurrects a turn", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  await h.fill();
  h.suppressed.add("a2");
  h.finish("A", "a1");
  h.finish("A", "a2");
  await flush();
  expect((await h.store.list())[0]?.lastNotifiedTurnId).toBeNull();
  await h.messages.withdraw("parent", "slot-0");
  await flush();
  expect((await h.store.list())[0]?.lastNotifiedTurnId).toBe("a2");
  const id = `${a.id}:idle:a1`;
  await h.messages.withdraw("parent", id);
  h.handlers.get("A")!({
    kind: "turn_ended",
    agent: h.agent("A"),
    event: { type: "turn_completed", provider: "omp", turnId: "a1" },
  });
  h.start("A", "a2");
  h.finish("A", "a2");
  h.handlers.get("A")!({ kind: "waits_changed", agent: h.agent("A") });
  await flush();
  expect(h.subscriptions.awaitedCount("parent")).toBe(0);
  expect(h.notices).toEqual([id]);
  expect(h.messages.pendingMessageIds("parent")).not.toContain(id);
});

test("permission grace, continuation and archive are not finishes; faults and cancellation stay distinct", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  h.control.grace = true;
  h.start("A", "a0");
  h.permission("A", "handled");
  await flush();
  h.handlers.get("A")!({ kind: "permission_resolved", requestId: "handled" });
  h.handlers.get("A")!({
    kind: "turn_ended",
    agent: h.agent("A"),
    event: { type: "turn_completed", provider: "omp", turnId: "a0", nextTurnPending: true },
  });
  const end = h.subscriptions.beginAgentArchive("A");
  h.finish("A", "cancel", "turn_canceled");
  end();
  await flush();
  expect(h.notices).toEqual([]);
  h.control.grace = false;
  h.start("A", "a1");
  h.permission("A", "manual");
  await flush();
  h.handlers.get("A")!({ kind: "permission_resolved", requestId: "manual" });
  h.finish("A", "a1", "turn_failed");
  h.finish("A", "a2", "turn_canceled");
  await flush();
  expect(h.notices).toEqual([
    `${a.id}:permission:manual`,
    `${a.id}:errored:a1`,
    `${a.id}:was canceled:a2`,
  ]);
  expect((await h.queue.listAll()).map((row) => row.urgency)).toEqual(["steer", null, null]);
});

test.each(["steer", "interrupt"] as const)(
  "busy %s releases peer and urgent only, with or without a managed notice",
  async (behavior) => {
    const h = await scenario();
    await h.send("peer1");
    await h.send("urgent1", behavior);
    await h.send("peer2");
    const a = await h.watch("A");
    h.finish("A", "a1");
    await flush();
    await h.tick();
    await h.send("urgent2", behavior);
    const id = `${a.id}:idle:a1`;
    expect(h.offers).not.toContain(id);
    expect(h.batches).toEqual([
      ["peer1", "urgent1"],
      ["peer2", "urgent2"],
    ]);
    expect(h.messages.pendingMessageIds("parent")).toEqual([id]);
    h.busy.delete("parent");
    h.messages.notifyTurnEnded("parent");
    await flush();
    expect(h.batches.at(-1)).toEqual([id]);
  },
);

test("Stop and promotion release but never promote a managed row, including after detach and restart", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  h.finish("A", "a1");
  await flush();
  await h.subscriptions.onAgentDetached("A");
  const id = `${a.id}:idle:a1`;
  await h.send("later");
  h.stop("parent");
  await expect(h.messages.promote("parent", id, "steer")).rejects.toThrow("new turn");
  expect((await h.queue.listAll()).map((item) => item.held)).toEqual([true, true]);
  const result = await h.messages.promote("parent", "later", "interrupt");
  expect(result.status).toBe("promoted");
  await flush();
  expect(h.batches).toEqual([["later"]]);
  expect(await h.messages.list("parent")).toMatchObject({
    held: false,
    items: [{ id, held: false, urgency: null }],
  });
  expect(h.messages.hasPending("parent")).toBe(true);
  const next = await h.restart();
  expect(h.batches).toEqual([["later"]]);
  h.busy.delete("parent");
  next.messages.notifyTurnEnded("parent");
  await flush();
  expect(h.batches).toEqual([["later"], [id]]);
});

test("idle admission loses to a new turn: reselect without consuming a later mode's urgency", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  h.finish("A", "a1");
  await flush();
  h.busy.clear();
  h.control.race = true;
  await h.send("urgent", "steer", "plan");
  expect(h.batches).toEqual([["urgent"]]);
  expect(await h.queue.listAll()).toMatchObject([{ id: `${a.id}:idle:a1`, state: "queued" }]);
});

test("a direct progress report does not replace a finish, and a synthetic settlement has no historical selector", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  h.start("A", "a1");
  await h.messages.enqueue({
    recipientId: "parent",
    text: "progress",
    messageId: "progress",
    source: { kind: "agent-message", agentId: "A" },
  });
  h.finish("A", "a1");
  h.handlers.get("A")!({
    kind: "turn_ended",
    agent: {
      ...h.agent("A"),
      snapshot: { ...h.agent("A").snapshot, lastSettledTurnId: "synthetic" },
    },
    event: { type: "turn_completed", provider: "omp" },
  });
  await flush();
  expect(h.notices).toEqual([`${a.id}:idle:a1`, `${a.id}:idle:synthetic`]);
  expect((await h.queue.listAll()).at(-1)?.text).not.toContain("--turn-id");
});

test("the queue owns the wait after publication: Stop releases a grandparent without dispatch", async () => {
  const h = await scenario();
  const grandparent = await h.watch("parent", "grandparent");
  const child = await h.watch("A");
  h.finish("parent", "p1");
  await flush();
  expect(h.notices).toEqual([]);
  h.finish("A", "a1");
  await flush();
  expect(h.notices).toEqual([`${child.id}:idle:a1`]);
  expect(h.subscriptions.awaitedCount("grandparent")).toBe(1);
  h.stop("parent");
  await flush();
  expect(h.notices).toEqual([`${child.id}:idle:a1`, `${grandparent.id}:idle:p1`]);
  expect(h.batches).toEqual([]);
});

test("a direct urgent prompt reopens a stopped managed row without carrying it", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  h.finish("A", "a1");
  await flush();
  h.stop("parent");
  await h.messages.enqueue({
    recipientId: "parent",
    text: "direct",
    messageId: "direct",
    direct: true,
    activeTurnBehavior: "steer",
  });
  await flush();
  expect(h.batches).toEqual([["direct"]]);
  expect(await h.queue.listAll()).toMatchObject([
    { id: `${a.id}:idle:a1`, held: false, urgency: null },
  ]);
});

test("managed command completion waits for its dependency and does not move the turn cursor", async () => {
  const h = await scenario();
  const a = await h.watch("A");
  h.finish("A", "a1");
  await flush();
  await h.messages.enqueue({
    recipientId: "A",
    text: "block",
    messageId: "block",
    source: { kind: "agent-message", agentId: "B" },
  });
  h.handlers.get("A")!({
    kind: "out_of_band_completed",
    agent: h.agent("A"),
    commandId: "compact",
  });
  await flush();
  expect(h.notices).toEqual([`${a.id}:idle:a1`]);
  await h.messages.withdraw("A", "block");
  await flush();
  expect(h.notices).toEqual([`${a.id}:idle:a1`, `${a.id}:command:compact`]);
  expect((await h.store.list())[0]?.lastNotifiedTurnId).toBe("a1");
});

test("a client without the OMP restriction retains the ordinary urgent sweep", async () => {
  const h = await scenario({ otherProvider: true });
  const a = await h.watch("A");
  h.finish("A", "a1");
  await flush();
  await h.send("urgent", "steer");
  expect(h.batches).toEqual([[`${a.id}:idle:a1`, "urgent"]]);
});
