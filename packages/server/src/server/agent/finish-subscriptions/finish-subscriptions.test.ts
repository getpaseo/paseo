import { createIdleRuntimeCleanup } from "../idle-runtime-cleanup/index.js";
import { HostObservationError } from "../host-operations/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { formatAgentMessage, parseAgentMessage } from "../agent-messages/envelope.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
} from "../agent-messages/index.js";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import { buildStoredAgentPayload } from "../agent-projections.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
  type FinishMessages,
  type FinishObservation,
  type FinishObservationReportTracker,
  type FinishSubscription,
  type FinishSubscriptions,
  type PendingWork,
} from "./index.js";
import type { FinishObservationResult } from "./internal/observation-buffer.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
class Observation implements FinishObservation {
  waits: Array<{
    signal: AbortSignal;
    childAgentId: string;
    result: ReturnType<typeof deferred<FinishObservationResult>>;
  }> = [];
  trackers = new Map<string, FinishObservationReportTracker>();
  permission = deferred<void>();
  opening: Promise<void> = Promise.resolve();
  openedSignals: AbortSignal[] = [];
  /** Work that will start each child's next turn by itself, as the local host reports it. */
  work = new Map<string, PendingWork[]>();
  async open(
    record: FinishSubscription,
    signal: AbortSignal,
    reportTracker?: FinishObservationReportTracker,
  ) {
    this.openedSignals.push(signal);
    if (reportTracker) this.trackers.set(record.childAgentId, reportTracker);
    await this.opening;
    return { next: () => this.wait(record.childAgentId, signal), close: async () => {} };
  }
  pendingWork(record: FinishSubscription): PendingWork[] {
    return this.work.get(record.childAgentId) ?? [];
  }
  waitsFor(childAgentId: string) {
    return this.waits.filter((entry) => entry.childAgentId === childAgentId);
  }
  async wait(childAgentId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const result = deferred<FinishObservationResult>();
    signal.addEventListener("abort", () => result.reject(new Error("Stopped")), { once: true });
    this.waits.push({ signal, childAgentId, result });
    return result.promise;
  }
  afterPermission() {
    return this.permission.promise;
  }
}
class Delivery implements FinishMessages {
  prompts: string[] = [];
  behaviors: Array<string | undefined> = [];
  /** Prompts as the recipient's provider receives them, inside their envelope. */
  enqueued: string[] = [];
  acknowledgments: Array<ReturnType<typeof deferred<"steered">>> = [];
  enqueuedListeners = new Set<Parameters<FinishMessages["onEnqueued"]>[0]>();
  async enqueue(message: Parameters<FinishMessages["enqueue"]>[0]) {
    this.prompts.push(message.text);
    this.behaviors.push(message.activeTurnBehavior);
    this.enqueued.push(
      formatAgentMessage({
        id: "notification",
        source: message.source ?? null,
        text: message.text,
      }),
    );
    const acknowledgment = deferred<"steered">();
    this.acknowledgments.push(acknowledgment);
    for (const listener of this.enqueuedListeners)
      listener({
        recipientId: message.recipientId,
        id: message.messageId ?? "notification",
        source: message.source ?? null,
      });
    return {
      status: "queued" as const,
      messageId: "notification",
      activeTurnBehavior: "queue" as const,
      guidance: "",
      dispatched: acknowledgment.promise,
    };
  }
  dispatchOf() {
    return undefined;
  }
  hasPending() {
    return false;
  }
  onEnqueued(listener: Parameters<FinishMessages["onEnqueued"]>[0]) {
    this.enqueuedListeners.add(listener);
    return () => this.enqueuedListeners.delete(listener);
  }
  async waitForDispatch() {}
}
const homes: string[] = [];
const services: FinishSubscriptions[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
async function scenario(
  directory?: string,
  removalFailures = 0,
  retryDelayMs = 1,
  followLimitMs?: number,
) {
  const home = directory ?? (await mkdtemp(join(tmpdir(), "finish-recovery-")));
  if (!directory) homes.push(home);
  const durableStore = createJsonFinishSubscriptionStore(home);
  const store = {
    ...durableStore,
    async remove(id: string) {
      if (removalFailures > 0) {
        removalFailures--;
        throw new Error("Subscription removal unavailable");
      }
      await durableStore.remove(id);
    },
  };
  const observation = new Observation();
  const delivery = new Delivery();
  let active = true;
  const service = createFinishSubscriptions({
    store,
    messages: () => delivery,
    open: observation.open.bind(observation),
    pendingWork: observation.pendingWork.bind(observation),
    callerIsActive: async () => active,
    serverId: "origin",
    logger: createTestLogger(),
    retryDelayMs,
    ...(followLimitMs === undefined ? {} : { followLimitMs }),
  });
  services.push(service);
  await service.start();
  return {
    home,
    store,
    observation,
    delivery,
    service,
    archive: () => {
      active = false;
    },
  };
}
const intent = { callerAgentId: "parent", childAgentId: "child" };
function outcome(
  status: "idle" | "running" | "closed" | "error" = "closed",
  childAgentId = "child",
  lastMessage = "Partial work saved",
): WaitForFinishResult {
  return {
    status: status === "error" ? "error" : "idle",
    final: buildStoredAgentPayload(
      {
        id: childAgentId,
        provider: "codex",
        cwd: "/tmp",
        title: "Child",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        labels: { "paseo.parent-agent-id": "parent" },
        lastStatus: status,
      },
      ["codex"],
      (_provider, own) => own ?? {},
    ),
    lastMessage,
    error: null,
  };
}
async function until(check: () => boolean) {
  await expect.poll(check).toBe(true);
}

test("retains intent until parent dispatch acknowledgment, then restart sends nothing", async () => {
  const first = await scenario();
  await first.service.register(intent);
  await until(() => first.observation.waits.length === 1);
  first.observation.waits[0]!.result.resolve(outcome());
  await until(() => first.delivery.prompts.length === 1);
  expect(first.delivery.prompts[0]).toContain("was closed");
  expect(first.delivery.prompts[0]).toContain("Partial work saved");
  expect(await first.store.list()).toHaveLength(1);
  first.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await first.store.list()).length).toBe(0);
  await first.service.close();
  const restarted = await scenario(first.home);
  expect(restarted.observation.waits).toHaveLength(0);
});

test("restart coalesces predecessor and queued candidate into one settled notification", async () => {
  const first = await scenario();
  await first.service.register(intent);
  await first.service.register(intent, true);
  expect(await first.store.list()).toHaveLength(2);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(outcome());
  await until(() => restarted.delivery.prompts.length === 1);
  restarted.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
  expect(restarted.delivery.prompts).toHaveLength(1);
});

test("rejected queued follow-up preserves the predecessor and its buffered finish", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const pending = await state.service.register(intent, true);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await Promise.resolve();
  expect(state.delivery.prompts).toHaveLength(0);
  await pending.reject();
  await until(() => state.delivery.prompts.length === 1);
  expect(await state.store.list()).toHaveLength(1);
});

test("accepted replacement ignores old idle and stale acknowledgment cannot delete new intent", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  const next = await state.service.register(intent, true);
  next.accept();
  await until(() => state.observation.waits.length === 2);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(1);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 2);
});

test("shutdown before dispatch acknowledgment leaves intent for recovery", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  await state.service.close();
  state.delivery.acknowledgments[0]!.resolve("steered");
  const restarted = await scenario(state.home);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(outcome());
  await until(() => restarted.delivery.prompts.length === 1);
});

test("remote recovery before three failed observations still reports child completion", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, serverId: "remote" });
  await first.service.close();
  const state = await scenario(first.home);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.reject(new HostObservationError("unreachable"));
  await until(() => state.observation.waits.length === 2);
  expect(await state.store.list()).toHaveLength(1);
  expect(state.delivery.prompts).toHaveLength(0);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Server: remote");
});

test("archived parent suppresses delivery and removes obsolete intent", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.archive();
  state.observation.waits[0]!.result.resolve(outcome());
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  expect(state.delivery.prompts).toHaveLength(0);
});

test("permission checkpoint retains intent and completion reports after permission clears", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const result = outcome("running");
  result.status = "permission";
  result.final!.pendingPermissions = [
    {
      id: "permission",
      name: "Write",
      input: { path: "file" },
      kind: "tool",
    } as (typeof result.final.pendingPermissions)[number],
  ];
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("respond_to_permission");
  expect(await state.store.list()).toHaveLength(1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  state.observation.permission.resolve();
  await until(() => state.observation.waits.length === 2);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 2);
});

test("coalesced unconditional follow-up survives detachment of a parent-owned creation", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, requireParentOwnership: true });
  await first.service.register(intent, true);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  const detached = outcome();
  detached.final!.labels = {};
  restarted.observation.waits[0]!.result.resolve(detached);
  await until(() => restarted.delivery.prompts.length === 1);
});

test("detached child suppresses a parent-owned creation subscription", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, requireParentOwnership: true });
  await until(() => state.observation.waits.length === 1);
  const detached = outcome();
  detached.final!.labels = {};
  state.observation.waits[0]!.result.resolve(detached);
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  expect(state.delivery.prompts).toHaveLength(0);
});

test("dispatch failure retains intent and retries the ordinary finish notification", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.reject(new Error("Provider unavailable"));
  await until(() => state.delivery.prompts.length === 2);
  expect(await state.store.list()).toHaveLength(1);
  expect(state.observation.waits).toHaveLength(1);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("error and missing-child notifications never claim successful completion", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("error"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("errored");
  await state.service.register({ ...intent, childAgentId: "missing-child" });
  await until(() => state.observation.waits.length === 2);
  state.observation.waits[1]!.result.resolve({
    status: "error",
    final: null,
    error: "Agent not found: missing-child",
    lastMessage: null,
  });
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("is unavailable");
  expect(state.delivery.prompts[1]).not.toContain("finished");
});

test("finish notification limits a long last response and points to activity for the remainder", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const result = outcome("idle");
  result.lastMessage = "x".repeat(4100);
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("x".repeat(4000));
  expect(state.delivery.prompts[0]).not.toContain("x".repeat(4001));
  expect(state.delivery.prompts[0]).toContain("get_agent_activity");
});

test("three failed remote observations consume intent only after unavailable-notification acknowledgment", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  for (let attempt = 0; attempt < 3; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("unreachable"));
  }
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain(
    "Could not observe child agent child on host remote after three failed attempts.",
  );
  expect(state.delivery.prompts[0]).toContain("Status of child agent child (child) is unknown.");
  expect(state.delivery.prompts[0]).not.toContain("finished.");
  expect(await state.store.list()).toHaveLength(1);
  expect(state.observation.waits).toHaveLength(3);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  await state.service.close();
  const restarted = await scenario(state.home);
  expect(restarted.observation.waits).toEqual([]);
  expect(restarted.delivery.prompts).toEqual([]);
});

test("connecting does not spend the remote failure budget and recovery before three failures still completes", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  for (let attempt = 0; attempt < 4; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("connecting"));
  }
  for (let attempt = 4; attempt < 6; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("unreachable"));
  }
  await until(() => state.observation.waits.length === 7);
  expect(state.delivery.prompts).toEqual([]);
  state.observation.waits[6]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("finished.");
});

test("removed-host notice retries parent dispatch without observing again or deleting unacknowledged intent", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.reject(new HostObservationError("removed"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Host remote was removed or is unavailable.");
  expect(state.delivery.prompts[0]).toContain("Status of child agent child (child) is unknown.");
  state.delivery.acknowledgments[0]!.reject(new Error("Parent provider unavailable"));
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toBe(state.delivery.prompts[0]);
  expect(state.observation.waits).toHaveLength(1);
  expect(await state.store.list()).toHaveLength(1);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("failed removal after dispatch acknowledgment retries only storage, preserving the accepted outcome", async () => {
  const state = await scenario(undefined, 2, 1000);
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, { timeout: 10000 }).toBe(0);
  expect(state.delivery.prompts).toHaveLength(1);
  expect(state.delivery.prompts[0]).toContain("finished.");
  expect(state.observation.waits).toHaveLength(1);
});

test("shutdown during observation setup owns rejection of the already-canceled next result", async () => {
  const state = await scenario();
  const opening = deferred<void>();
  state.observation.opening = opening.promise;
  await state.service.register(intent);
  await until(() => state.observation.openedSignals.length === 1);
  const closing = state.service.close();
  await until(() => state.observation.openedSignals[0]!.aborted);
  opening.resolve();
  await closing;
  expect(await state.store.list()).toHaveLength(1);
  expect(state.delivery.prompts).toEqual([]);
});

test("remote finish intent protects its caller through registration, observation and delivery", async () => {
  const s = await scenario();
  let time = 61 * 60_000;
  let collected = false;
  const runtime = {
    identity: {},
    agentId: "parent",
    parentAgentId: undefined,
    provider: "test",
    sessionId: "parent",
    lastActivityAt: 0,
    isEligible: () => !collected,
    closeIfEligible: async (revalidate: () => boolean) => {
      if (!revalidate()) return false;
      collected = true;
      return true;
    },
  };
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    logger: createTestLogger(),
    now: () => time,
    runtimes: () => (collected ? [] : [runtime]),
    isProtected: (agentId) => s.service.hasPendingForCaller(agentId),
    schedule: () => () => {},
  });
  const savedPut = s.store.put.bind(s.store);
  const writing = deferred<void>();
  s.store.put = async (record) => {
    await writing.promise;
    await savedPut(record);
  };
  const registration = s.service.register({ ...intent, serverId: "remote" }, true);
  const protectedDuringRegistration = s.service.hasPendingForCaller?.("parent") ?? false;
  writing.resolve();
  const accepted = await registration;
  expect(protectedDuringRegistration).toBe(true);
  expect((await cleanup.sweep()).collected).toEqual([]);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  accepted.accept();
  await until(() => s.observation.waits.length === 1);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  s.observation.waits[0]!.result.resolve(outcome());
  await until(() => s.delivery.prompts.length === 1);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  s.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => !s.service.hasPendingForCaller("parent"));
  expect(await s.store.list()).toEqual([]);
  time = 62 * 60_000;
  expect((await cleanup.sweep()).collected).toEqual([]);
  time = 122 * 60_000;
  expect((await cleanup.sweep()).collected).toHaveLength(1);
  await cleanup.close();
});

test("finish recovery protects callers before durable intent has loaded", async () => {
  const s = await scenario();
  await s.service.register({ ...intent, serverId: "remote" });
  await s.service.close();
  const loading = deferred<void>();
  const recovered = createFinishSubscriptions({
    store: {
      ...s.store,
      list: async () => {
        await loading.promise;
        return s.store.list();
      },
    },
    messages: () => s.delivery,
    open: s.observation.open.bind(s.observation),
    pendingWork: s.observation.pendingWork.bind(s.observation),
    callerIsActive: async () => true,
    serverId: "origin",
    logger: createTestLogger(),
  });
  services.push(recovered);
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  const starting = recovered.start();
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  loading.resolve();
  await starting;
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  expect(recovered.hasPendingForCaller("unrelated")).toBe(false);
});

test("an undispatched follow-up does not block the running child's permission notification", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  await state.service.register(intent, true);
  const result = outcome("running");
  result.status = "permission";
  result.final!.pendingPermissions = [
    {
      id: "approval",
      provider: "codex",
      name: "Bash",
      kind: "tool",
      input: { command: "run tests" },
    } as NonNullable<typeof result.final>["pendingPermissions"][number],
  ];
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("needs permission");
  expect(state.delivery.prompts[0]).toContain("approval");
  expect(await state.store.list()).toHaveLength(2);
});

const STILL_WORKING = "You will be notified again when it settles";

describe("a child that ends its turn with work pending", () => {
  /** Ends the child's first turn with `work` pending; the caller accepts the turn-end notice. */
  async function following(
    state: Awaited<ReturnType<typeof scenario>>,
    work: PendingWork[] = ["background work"],
  ) {
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);
    state.observation.work.set("child", work);
    state.observation.waits[0]!.result.resolve(outcome("idle", "child", "Waiting for the build"));
    await until(() => state.delivery.prompts.length === 1);
    state.delivery.acknowledgments[0]!.resolve("steered");
    await until(() => state.observation.waits.length === 2);
  }
  const wait = (state: Awaited<ReturnType<typeof scenario>>, child: string, index = 0) =>
    state.observation.waitsFor(child)[index]!;

  test("reports the turn end at once with its pending work, then the final finish", async () => {
    const state = await scenario();
    await following(state);
    // A task such as a dev server can run for as long as the child lives.
    expect(state.delivery.prompts[0]).toContain("Agent child (Child) finished.");
    expect(state.delivery.prompts[0]).toContain("Waiting for the build");
    expect(state.delivery.prompts[0]).toContain("It still has background work that will wake it.");
    expect(state.delivery.prompts[0]).toContain(STILL_WORKING);
    expect(parseAgentMessage(state.delivery.enqueued[0]!)).toMatchObject({
      source: { kind: "agent-notification", event: "finished" },
    });
    expect(await state.store.list()).toEqual([
      expect.objectContaining({ followingSince: expect.any(String) }),
    ]);

    state.observation.work.set("child", []);
    state.observation.waits[1]!.result.resolve(outcome("idle", "child", "FINAL: done"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent child (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("FINAL: done");
    expect(state.delivery.prompts[1]).not.toContain(STILL_WORKING);
    expect(parseAgentMessage(state.delivery.enqueued[1]!)).toMatchObject({
      source: { kind: "agent-notification", event: "finished" },
    });
    state.delivery.acknowledgments[1]!.resolve("steered");
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
    // A turn a person starts after the child settled has no observer left to report it.
    expect(state.observation.waits).toHaveLength(2);
    expect(state.service.hasPendingForCaller("parent")).toBe(false);
  });

  test("reports each later turn that ends while work is still pending", async () => {
    const state = await scenario();
    await following(state, ["queued messages"]);
    expect(state.delivery.prompts[0]).toContain("It still has queued messages.");
    state.observation.waits[1]!.result.resolve(outcome("idle", "child", "Still waiting"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Still waiting");
    expect(state.delivery.prompts[1]).toContain(STILL_WORKING);
    state.delivery.acknowledgments[1]!.resolve("steered");
    await until(() => state.observation.waits.length === 3);
    state.observation.work.set("child", []);
    state.observation.waits[2]!.result.resolve(outcome("idle", "child", "FINAL"));
    await until(() => state.delivery.prompts.length === 3);
    expect(state.delivery.prompts[2]).toContain("FINAL");
    expect(state.delivery.prompts[2]).not.toContain(STILL_WORKING);
  });

  test("sends the final finish when its work drains while it is idle, without another turn", async () => {
    const state = await scenario();
    await following(state);
    state.observation.work.set("child", []);
    state.observation.waits[1]!.result.resolve({
      ...outcome("idle", "child", "Waiting for the build"),
      workChanged: true,
    });
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent child (Child) finished.");
    expect(state.delivery.prompts[1]).not.toContain(STILL_WORKING);
    state.delivery.acknowledgments[1]!.resolve("steered");
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
  });

  test("a work change that leaves work pending sends nothing", async () => {
    const state = await scenario();
    await following(state);
    state.observation.waits[1]!.result.resolve({
      ...outcome("idle", "child", "Waiting for the build"),
      workChanged: true,
    });
    await until(() => state.observation.waits.length === 3);
    expect(state.delivery.prompts).toHaveLength(1);
  });

  test("ignores a work change before the child's first turn ends", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);
    state.observation.waits[0]!.result.resolve({ ...outcome("idle"), workChanged: true });
    await until(() => state.observation.waits.length === 2);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[1]!.result.resolve(outcome("idle"));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.prompts[0]).toContain("finished.");
  });

  test("restart while following keeps following and still reports the final finish", async () => {
    const first = await scenario();
    await following(first);
    await first.service.close();
    const restarted = await scenario(first.home);
    await until(() => restarted.observation.waits.length === 1);
    // A work change only counts once following, so this settles the child after a restart.
    restarted.observation.waits[0]!.result.resolve({
      ...outcome("idle", "child", "FINAL"),
      workChanged: true,
    });
    await until(() => restarted.delivery.prompts.length === 1);
    expect(restarted.delivery.prompts[0]).toContain("finished.");
    expect(restarted.delivery.prompts[0]).toContain("FINAL");
    expect(restarted.delivery.prompts[0]).not.toContain(STILL_WORKING);
  });

  test("a permission request raised after waking up reaches the parent", async () => {
    const state = await scenario();
    await following(state);
    const result = outcome("running");
    result.status = "permission";
    result.final!.pendingPermissions = [
      { id: "plan", name: "ExitPlanMode", input: {}, kind: "plan" } as NonNullable<
        typeof result.final
      >["pendingPermissions"][number],
    ];
    state.observation.waits[1]!.result.resolve(result);
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("needs permission");
    expect(state.delivery.prompts[1]).toContain("respond_to_permission");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await until(() => state.observation.waits.length === 3);
    state.observation.work.set("child", []);
    state.observation.waits[2]!.result.resolve(outcome("idle", "child", "Plan approved and done"));
    await until(() => state.delivery.prompts.length === 3);
    expect(state.delivery.prompts[2]).toContain("finished.");
    expect(state.delivery.prompts[2]).toContain("Plan approved and done");
  });

  test("a helper waiting on its own delegated agent reports now and again once it settles", async () => {
    const state = await scenario();
    await state.service.register({ callerAgentId: "parent", childAgentId: "helper" });
    await state.service.register({ callerAgentId: "helper", childAgentId: "sub" });
    await until(() => state.observation.waits.length === 2);

    wait(state, "helper").result.resolve(outcome("idle", "helper", "Waiting for my helper"));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.prompts[0]).toContain("Agent helper (Child) finished.");
    expect(state.delivery.prompts[0]).toContain("It still has agents it is waiting on.");
    state.delivery.acknowledgments[0]!.resolve("steered");

    wait(state, "sub").result.resolve(outcome("idle", "sub", "Sub result"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent sub (Child) finished.");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await until(() => !state.service.hasPendingForCaller("helper"));

    await until(() => state.observation.waitsFor("helper").length === 2);
    wait(state, "helper", 1).result.resolve(outcome("idle", "helper", "Helper final"));
    await until(() => state.delivery.prompts.length === 3);
    expect(state.delivery.prompts[2]).toContain("Agent helper (Child) finished.");
    expect(state.delivery.prompts[2]).toContain("Helper final");
    expect(state.delivery.prompts[2]).not.toContain(STILL_WORKING);
  });

  test("a followed helper settles when its last delegation ends without reporting to it", async () => {
    const state = await scenario();
    await state.service.register({ callerAgentId: "parent", childAgentId: "helper" });
    await state.service.register({
      callerAgentId: "helper",
      childAgentId: "sub",
      requireParentOwnership: true,
    });
    await until(() => state.observation.waits.length === 2);

    wait(state, "helper").result.resolve(outcome("idle", "helper", "Waiting for my helper"));
    await until(() => state.delivery.prompts.length === 1);
    state.delivery.acknowledgments[0]!.resolve("steered");
    await until(() => state.observation.waitsFor("helper").length === 2);

    // The sub was detached from the helper, so its result is not reported to the helper.
    wait(state, "sub").result.resolve(outcome("idle", "sub", "Sub result"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent helper (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("Waiting for my helper");
    expect(state.delivery.prompts[1]).not.toContain(STILL_WORKING);
    expect(state.delivery.prompts.join("\n")).not.toContain("Sub result");
  });

  test("agents that only wait on each other settle and both callers hear finished", async () => {
    const state = await scenario();
    await state.service.register({ callerAgentId: "parent", childAgentId: "helper" });
    await until(() => state.observation.waits.length === 1);
    // The helper asks its parent a question and waits for the answer.
    await state.service.register({ callerAgentId: "helper", childAgentId: "parent" });
    await until(() => state.observation.waits.length === 2);

    state.observation.work.set("parent", ["turn"]);
    wait(state, "helper").result.resolve(outcome("idle", "helper", "Asked my parent"));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.prompts[0]).toContain("Agent helper (Child) finished.");
    expect(state.delivery.prompts[0]).toContain(STILL_WORKING);
    state.delivery.acknowledgments[0]!.resolve("steered");

    // The parent answers. It waits on the helper, and the helper waits only on it.
    state.observation.work.set("parent", []);
    wait(state, "parent").result.resolve(outcome("idle", "parent", "The answer"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent parent (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("The answer");
    expect(state.delivery.prompts[1]).not.toContain(STILL_WORKING);
    state.delivery.acknowledgments[1]!.resolve("steered");
    await until(() => !state.service.hasPendingForCaller("helper"));

    await until(() => state.observation.waitsFor("helper").length === 2);
    wait(state, "helper", 1).result.resolve(outcome("idle", "helper", "Helper final"));
    await until(() => state.delivery.prompts.length === 3);
    expect(state.delivery.prompts[2]).toContain("Agent helper (Child) finished.");
    expect(state.delivery.prompts[2]).toContain("Helper final");
    expect(state.delivery.prompts[2]).not.toContain(STILL_WORKING);
  });

  test("at the follow limit the caller gets a final finished with the child's last reply", async () => {
    const state = await scenario(undefined, 0, 1, 50);
    await following(state);
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent child (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("Waiting for the build");
    expect(state.delivery.prompts[1]).toContain("Paseo stopped following it");
    expect(state.delivery.prompts[1]).not.toContain(STILL_WORKING);
    state.delivery.acknowledgments[1]!.resolve("steered");
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
  });

  test("errors while following end the subscription as they do today", async () => {
    const state = await scenario();
    await following(state);
    state.observation.waits[1]!.result.resolve(outcome("error"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("errored");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
  });
});

test("withdrawing a queued message after a restart cancels its completion notice", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, messageId: "queued-prompt" });
  await first.service.close();

  const second = await scenario(first.home);
  await until(() => second.observation.waits.length === 1);
  await second.service.withdraw("queued-prompt");

  expect(await second.store.list()).toEqual([]);
  expect(second.observation.waits[0]!.signal.aborted).toBe(true);
  expect(second.service.hasPendingForCaller("parent")).toBe(false);
  expect(second.delivery.prompts).toEqual([]);
});

test("daemon-level agentMessages.withdraw cancels a pending FinishSubscription via onWithdrawn", async () => {
  const home = await mkdtemp(join(tmpdir(), "finish-withdraw-"));
  homes.push(home);
  const store = createJsonFinishSubscriptionStore(home);
  const observation = new Observation();
  const agentMessages = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    isRunning: () => true,
    dispatch: async () => "turn_started",
    onError: (error) => {
      throw error;
    },
  });
  const finishSubscriptions = createFinishSubscriptions({
    store,
    messages: () => agentMessages,
    callerIsActive: async () => true,
    serverId: "server-1",
    logger: createTestLogger(),
    retryDelayMs: 1,
    open: (record, signal) => observation.open(record, signal),
    pendingWork: (record) => observation.pendingWork(record),
  });
  services.push(finishSubscriptions);
  const unsubscribeWithdrawn = agentMessages.onWithdrawn(({ id }) =>
    finishSubscriptions.withdraw(id),
  );

  try {
    await finishSubscriptions.start();
    const messageId = "queued-child-msg";
    await finishSubscriptions.register({ ...intent, messageId }, true);
    await agentMessages.enqueue({
      recipientId: intent.childAgentId,
      messageId,
      text: "Investigate failure",
      source: { kind: "agent-message", agentId: intent.callerAgentId, title: "Parent" },
      activeTurnBehavior: "queue",
    });

    expect(await store.list()).toHaveLength(1);
    expect(finishSubscriptions.hasPendingForCaller(intent.callerAgentId)).toBe(true);

    const withdrawn = await agentMessages.withdraw(intent.childAgentId, messageId);
    expect(withdrawn.status).toBe("withdrawn");

    await expect.poll(async () => (await store.list()).length).toBe(0);
    expect(finishSubscriptions.hasPendingForCaller(intent.callerAgentId)).toBe(false);
    expect(observation.waits).toEqual([]);
  } finally {
    unsubscribeWithdrawn();
    await agentMessages.close();
  }
});

describe("suppressing redundant finished notices after an explicit child report", () => {
  test("a child that messages its caller and finishes cleanly ends the watch without a finished notice", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);

    await state.delivery.enqueue({
      recipientId: "parent",
      text: "Here is the full report.",
      source: { kind: "agent-message", agentId: "child", title: "Child" },
    });
    expect(state.delivery.prompts).toHaveLength(1);

    state.observation.waits[0]!.result.resolve(outcome("idle", "child", "Sent report to parent."));
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
    expect(state.service.hasPendingForCaller("parent")).toBe(false);
    expect(state.delivery.prompts).toHaveLength(1);
  });

  test("an error or close after a child message is still delivered", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);

    await state.delivery.enqueue({
      recipientId: "parent",
      text: "Partial update",
      source: { kind: "agent-message", agentId: "child", title: "Child" },
    });

    state.observation.waits[0]!.result.resolve(outcome("error", "child", "Crashed afterwards"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("errored");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
  });

  test("a pending follow-up subscription is not marked reported by the previous turn's message", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);

    // Parent queued a follow-up prompt whose watch is still waiting for dispatch.
    const nextTurn = await state.service.register(intent, true);

    // Child finishes turn 1 by reporting to parent.
    await state.delivery.enqueue({
      recipientId: "parent",
      text: "Turn 1 report",
      source: { kind: "agent-message", agentId: "child", title: "Child" },
    });

    // Follow-up dispatches and supersedes turn 1's watch.
    nextTurn.accept();
    await until(() => state.observation.waits.length === 2);

    // Turn 2 finishes without sending another explicit message: parent must be notified.
    state.observation.waits[1]!.result.resolve(outcome("idle", "child", "Turn 2 final answer"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent child (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("Turn 2 final answer");
  });

  test("a child that reports while pending work remains follows silently and notifies when a later turn finishes", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);

    await state.delivery.enqueue({
      recipientId: "parent",
      text: "Started the background build",
      source: { kind: "agent-message", agentId: "child", title: "Child" },
    });
    state.observation.work.set("child", ["background work"]);
    state.observation.waits[0]!.result.resolve(outcome("idle", "child", "Sent update to parent."));

    await until(() => state.observation.waits.length === 2);
    expect(state.delivery.prompts).toHaveLength(1);

    // Background work wakes the child for a new turn, which clears the prior turn's report.
    state.observation.trackers.get("child")!.onActivity({ type: "turn_started" });
    state.observation.work.set("child", []);
    state.observation.waits[1]!.result.resolve(outcome("idle", "child", "Build passed"));

    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent child (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("Build passed");
  });

  test("a child that reports while pending work remains ends silently if that work clears without another turn", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);

    await state.delivery.enqueue({
      recipientId: "parent",
      text: "Done (background server still running)",
      source: { kind: "agent-message", agentId: "child", title: "Child" },
    });
    state.observation.work.set("child", ["background work"]);
    state.observation.waits[0]!.result.resolve(outcome("idle", "child", "Sent report to parent."));
    await until(() => state.observation.waits.length === 2);

    state.observation.work.set("child", []);
    state.observation.waits[1]!.result.resolve({
      ...outcome("idle", "child", "Sent report to parent."),
      workChanged: true,
    });
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
    expect(state.delivery.prompts).toHaveLength(1);
  });

  test("remote child report suppresses redundant finished even when a pre-send tool frame arrives late, and still clears on post-send work", async () => {
    const state = await scenario();
    await state.service.register({
      callerAgentId: "parent",
      childAgentId: "remote-child",
      serverId: "remote-host",
    });
    await until(() => state.observation.waits.length === 1);
    const tracker = state.observation.trackers.get("remote-child")!;

    // Remote send_agent_message arrives before earlier observation stream frames drain.
    await state.delivery.enqueue({
      recipientId: "parent",
      text: "Remote report",
      source: { kind: "agent-message", agentId: "remote-child", serverId: "remote-host" },
    });
    // Turn 1's own turn_started arriving late over the observation stream must not clear the report.
    tracker.onActivity({ type: "turn_started" });
    tracker.onActivity({ type: "tool_call", callId: "old-read", name: "Read", status: "running" });
    tracker.onActivity({
      type: "tool_call",
      callId: "old-read",
      name: "Read",
      status: "completed",
    });
    tracker.onActivity({
      type: "tool_call",
      callId: "send-1",
      name: "mcp__paseo__send_agent_prompt",
      status: "running",
    });
    tracker.onActivity({
      type: "tool_call",
      callId: "send-1",
      name: "mcp__paseo__send_agent_prompt",
      status: "completed",
    });
    expect(tracker.isReported()).toBe(true);

    // Subsequent tool work after the send tool clears the mark.
    tracker.onActivity({ type: "tool_call", callId: "bash-2", name: "Bash", status: "running" });
    expect(tracker.isReported()).toBe(false);

    state.observation.waits[0]!.result.resolve(outcome("idle", "remote-child", "Done after bash"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Done after bash");
  });

  test("finish notifications default to activeTurnBehavior steer", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);

    state.observation.waits[0]!.result.resolve(outcome("idle", "child", "All tests passed"));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.behaviors).toEqual(["steer"]);
  });
});
