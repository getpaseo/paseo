import { createIdleRuntimeCleanup } from "../idle-runtime-cleanup/index.js";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { openDaemonDatabase } from "../../database/index.js";
import { AgentManager } from "../agent-manager.js";
import { sendPreparedPromptToAgent, waitForQueuedRunStart } from "../agent-prompt.js";
import type {
  AgentClient,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent-sdk-types.js";
import { AgentStorage } from "../agent-storage.js";
import { createAgentCommand } from "../create-agent/create.js";
import { deriveAgentStateBucket } from "@getpaseo/protocol/agent-state-bucket";
import {
  formatAgentMessage,
  parseAgentMessage,
  parseAgentMessages,
} from "../agent-messages/envelope.js";
import {
  AgentMessageWithdrawnError,
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
  createSqliteAgentMessageQueueStore,
} from "../agent-messages/index.js";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import { buildStoredAgentPayload } from "../agent-projections.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  createFinishObservation,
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
  calls: Array<Parameters<FinishMessages["enqueue"]>[0]> = [];
  behaviors: Array<string | undefined> = [];
  /** Prompts as the recipient's provider receives them, inside their envelope. */
  enqueued: string[] = [];
  acknowledgments: Array<ReturnType<typeof deferred<"steered">>> = [];
  enqueuedListeners = new Set<Parameters<FinishMessages["onEnqueued"]>[0]>();
  dispatches = new Map<string, Promise<unknown>>();
  async enqueue(message: Parameters<FinishMessages["enqueue"]>[0]) {
    this.calls.push(message);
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
  dispatchOf(recipientId: string, messageId: string) {
    return this.dispatches.get(`${recipientId}:${messageId}`);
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
  // Notices follow real file writes, which can stall past the 1s poll default on Windows CI.
  await expect.poll(check, { timeout: 10_000 }).toBe(true);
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
  const unsubscribeWithdrawn = agentMessages.onWithdrawn(({ id, reason }) => {
    if (reason === "withdrawn") {
      return finishSubscriptions.withdraw(id);
    }
    return finishSubscriptions.recipientClosed(id, reason);
  });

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

describe("reciprocal finish subscriptions and finish-notice origin tracking", () => {
  interface TurnRecord {
    turnId: string;
    prompt: string;
    steers: string[];
  }

  class ControllableSession implements AgentSession {
    readonly id = randomUUID();
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
      supportsRewindConversation: false,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
    };
    private subscribers = new Set<(event: AgentStreamEvent) => void>();
    private turnSeq = 0;
    private activeTurnId: string | null = null;
    readonly turns: TurnRecord[] = [];
    readonly steers: string[] = [];
    pendingWakeup = false;
    canSteer: boolean;
    readonly provider: string;
    readonly config: AgentSessionConfig;
    /** Optional callback invoked when a turn starts; return reply text to auto-complete or null to hold open. */
    onTurnStart?: (turn: TurnRecord) => string | null;

    constructor(options: {
      provider: string;
      config: AgentSessionConfig;
      canSteer: boolean;
      onTurnStart?: (turn: TurnRecord) => string | null;
    }) {
      this.provider = options.provider;
      this.config = options.config;
      this.canSteer = options.canSteer;
      this.onTurnStart = options.onTurnStart;
      if (!this.canSteer) {
        this.steerActiveTurn = undefined;
      }
    }

    hasPendingWakeup(): boolean {
      return this.pendingWakeup;
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subscribers.add(callback);
      return () => this.subscribers.delete(callback);
    }

    push(event: AgentStreamEvent): void {
      for (const listener of this.subscribers) listener(event);
    }

    async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.turnSeq}`;
      this.activeTurnId = turnId;
      const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
      const record: TurnRecord = { turnId, prompt: text, steers: [] };
      this.turns.push(record);
      queueMicrotask(() => {
        this.push({ type: "turn_started", provider: this.provider, turnId });
        const autoReply = this.onTurnStart?.(record);
        if (autoReply !== undefined && autoReply !== null) {
          this.completeTurn(autoReply, turnId);
        }
      });
      return { turnId };
    }

    steerActiveTurn?: AgentSession["steerActiveTurn"] = async (prompt, options) => {
      if (!this.canSteer || options.expectedTurnId !== this.activeTurnId) {
        return { status: "unavailable" };
      }
      const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
      this.steers.push(text);
      const current = this.turns.find((t) => t.turnId === this.activeTurnId);
      current?.steers.push(text);
      return { status: "accepted" };
    };

    completeTurn(reply: string, turnId = this.activeTurnId): void {
      if (!turnId || this.activeTurnId !== turnId) return;
      this.activeTurnId = null;
      this.push({
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: reply },
      });
      this.push({ type: "turn_completed", provider: this.provider, turnId });
    }

    startAutonomousTurn(reply?: string): string {
      const turnId = `auto-${++this.turnSeq}`;
      this.activeTurnId = turnId;
      this.push({ type: "turn_started", provider: this.provider, turnId });
      if (reply !== undefined) {
        queueMicrotask(() => this.completeTurn(reply, turnId));
      }
      return turnId;
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}
    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: null,
        modeId: null,
      };
    }
    async getAvailableModes() {
      return [];
    }
    async getCurrentMode() {
      return null;
    }
    async setMode(): Promise<void> {}
    getPendingPermissions() {
      return [];
    }
    async respondToPermission(): Promise<void> {}
    describePersistence() {
      return { provider: this.provider, sessionId: this.id };
    }
    async interrupt(): Promise<void> {
      const turnId = this.activeTurnId;
      this.activeTurnId = null;
      if (turnId) {
        this.push({ type: "turn_canceled", provider: this.provider, turnId });
      }
    }
    async close(): Promise<void> {}
  }

  async function openIntegratedDaemon(
    home: string,
    options: {
      canSteer?: boolean;
      manualTimers?: boolean;
      waitForResume?: (agentId: string) => Promise<void>;
      onTurnStart?: (
        agentId: string,
        turn: TurnRecord,
        session: ControllableSession,
      ) => string | null;
    } = {},
  ) {
    const logger = createTestLogger();
    const database = openDaemonDatabase({
      path: join(home, "paseo.db"),
      modules: [agentMessageQueueSchema],
      logger,
    });
    const storage = new AgentStorage(join(home, "agents"), logger);
    await storage.initialize();

    const sessions = new Map<string, ControllableSession>();
    let lastCreatedSession: ControllableSession | null = null;
    const pendingTimers = new Set<() => void>();
    const schedule = options.manualTimers
      ? (_delayMs: number, callback: () => void) => {
          pendingTimers.add(callback);
          return () => pendingTimers.delete(callback);
        }
      : (_delayMs: number, callback: () => void) => {
          const timer = setTimeout(callback, 10);
          return () => clearTimeout(timer);
        };

    const client: AgentClient = {
      provider: "codex",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsSessionListing: false,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      async isAvailable() {
        return true;
      },
      async createSession(config) {
        const session = new ControllableSession({
          provider: "codex",
          config,
          canSteer: options.canSteer ?? true,
        });
        lastCreatedSession = session;
        return session;
      },
      async resumeSession(handle, config) {
        const session = new ControllableSession({
          provider: "codex",
          config: { provider: "codex", cwd: config?.cwd ?? home },
          canSteer: options.canSteer ?? true,
        });
        session.onTurnStart = (turn) =>
          options.onTurnStart?.(handle.sessionId, turn, session) ?? null;
        return session;
      },
    };

    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
    });

    const delivery = createAgentMessageDelivery({
      store: createSqliteAgentMessageQueueStore(database),
      paseoHome: home,
      schedule,
      isRunning: (agentId) => manager.hasInFlightRun(agentId),
      canSteer: (agentId) => manager.canSteer(agentId),
      hasPendingPermission: (agentId) => manager.hasPendingPermissions(agentId),
      subscribe: (notify) =>
        manager.subscribe(
          (event) => {
            if (event.type === "agent_state") notify(event.agent.id);
          },
          { replayState: false },
        ),
      onStop: (notify) => manager.onStop(notify),
      dispatch: async (request) => {
        const result = await sendPreparedPromptToAgent({
          agentManager: manager,
          agentStorage: storage,
          agentId: request.recipientId,
          prompt: request.prompt,
          activeTurnBehavior: request.activeTurnBehavior,
          idleOnly: request.idleOnly,
          admit: request.admit,
          replaceRunning: request.replaceRunning,
          clearPendingPermissions: request.clearPendingPermissions,
          unarchive: request.unarchive,
          runOptions: { clientMessageId: request.messageIds[0] },
          logger,
        });
        if (result.disposition === "turn_started") {
          await waitForQueuedRunStart(manager, request.recipientId, result.started);
        }
        return result.disposition;
      },
      onError: (error) => {
        throw error;
      },
    });

    const store = createJsonFinishSubscriptionStore(home);
    const observation = createFinishObservation({
      agentManager: manager,
      agentStorage: storage,
      waitForResume: options.waitForResume
        ? async (agentId) => options.waitForResume!(agentId)
        : async () => {},
      messages: () => delivery,
      hosts: () => {
        throw new Error("Remote hosts not configured");
      },
      serverId: "origin",
      logger,
    });
    const finishSubscriptions = createFinishSubscriptions({
      store,
      messages: () => delivery,
      callerIsActive: async (agentId) => !(await storage.get(agentId))?.archivedAt,
      serverId: "origin",
      logger,
      retryDelayMs: 1,
      ...observation,
    });
    manager.setAwaitedAgents(finishSubscriptions);
    const unsubWithdrawn = delivery.onWithdrawn(({ id, reason }) => {
      if (reason === "withdrawn") {
        return finishSubscriptions.withdraw(id);
      }
      return finishSubscriptions.recipientClosed(id, reason);
    });
    await delivery.start(
      options.waitForResume ? { waitForResume: options.waitForResume } : undefined,
    );
    await finishSubscriptions.start();

    async function createAgent(title: string, workspaceId?: string) {
      lastCreatedSession = null;
      const created = await manager.createAgent(
        { provider: "codex", cwd: home, title },
        undefined,
        {
          workspaceId,
        },
      );
      const session = lastCreatedSession!;
      session.onTurnStart = (turn) => options.onTurnStart?.(created.id, turn, session) ?? null;
      sessions.set(created.id, session);
      return { id: created.id, session };
    }

    /** A caller starts a worker the way the MCP create_agent tool does. */
    async function startWorker(callerAgentId: string, title: string, notifyOnFinish: boolean) {
      lastCreatedSession = null;
      const { snapshot } = await createAgentCommand(
        {
          finishSubscriptions,
          agentManager: manager,
          agentStorage: storage,
          logger,
          providerSnapshotManager: {
            async resolveCreateConfig() {
              return {};
            },
          },
        },
        {
          kind: "mcp",
          provider: "codex",
          cwd: home,
          title,
          initialPrompt: "Work",
          notifyOnFinish,
          callerAgentId,
        },
      );
      const session = lastCreatedSession!;
      sessions.set(snapshot.id, session);
      return { id: snapshot.id, session };
    }

    function stateBucket(agentId: string) {
      return deriveAgentStateBucket({
        status: manager.getAgent(agentId)!.lifecycle,
        waitingOn: manager.getAgentWaitingOn(agentId),
      });
    }

    function sendHumanPrompt(
      recipientId: string,
      text: string,
      behavior: "queue" | "steer" | "interrupt" = "queue",
    ) {
      return delivery.enqueue({
        recipientId,
        text,
        activeTurnBehavior: behavior,
      });
    }

    async function sendAgentPrompt(
      callerId: string,
      childId: string,
      text: string,
      behavior: "steer" | "queue" = "steer",
    ) {
      const messageId = randomUUID();
      const registration = await finishSubscriptions.register(
        { callerAgentId: callerId, childAgentId: childId, messageId },
        true,
      );
      return delivery.enqueue({
        recipientId: childId,
        messageId,
        text,
        source: { kind: "agent-message", agentId: callerId },
        activeTurnBehavior: behavior,
        onDispatch: () => registration.accept(),
      });
    }

    async function tickTimers() {
      const due = Array.from(pendingTimers);
      pendingTimers.clear();
      for (const callback of due) callback();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    function notificationsReceived(session: ControllableSession): number {
      let count = 0;
      for (const turn of session.turns) {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed) {
          count += parsed.filter((m) => m.source?.kind === "agent-notification").length;
        }
      }
      for (const steer of session.steers) {
        const parsed = parseAgentMessages(steer);
        if (parsed) {
          count += parsed.filter((m) => m.source?.kind === "agent-notification").length;
        }
      }
      return count;
    }

    async function close() {
      unsubWithdrawn();
      await finishSubscriptions.close();
      await delivery.close();
      for (const agent of manager.listAgents()) {
        await manager.closeAgent(agent.id);
      }
      await storage.flush();
      database.close();
    }

    return {
      manager,
      storage,
      delivery,
      store,
      observation,
      finishSubscriptions,
      sessions,
      createAgent,
      startWorker,
      stateBucket,
      sendHumanPrompt,
      sendAgentPrompt,
      tickTimers,
      notificationsReceived,
      close,
    };
  }

  test("a lead that ended its turn waits on the agents it started until each reports", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-waiting-on-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, { canSteer: false, manualTimers: true });
    try {
      const lead = await daemon.createAgent("Lead");
      const workers = [
        await daemon.createAgent("Worker 1"),
        await daemon.createAgent("Worker 2"),
        await daemon.createAgent("Worker 3"),
      ];
      const announced: number[] = [];
      daemon.manager.subscribe(
        (event) => {
          if (event.type === "waiting_on")
            announced.push(daemon.manager.getAgentWaitingOn(lead.id));
        },
        { agentId: lead.id, replayState: false },
      );

      for (const worker of workers) {
        await daemon.sendAgentPrompt(lead.id, worker.id, "Work", "queue");
      }
      await daemon.tickTimers();
      const turnsStarted = () => workers.map((worker) => worker.session.turns.length);
      await expect.poll(turnsStarted).toEqual([1, 1, 1]);
      expect(daemon.manager.getAgentWaitingOn(lead.id)).toBe(3);
      expect(announced).toEqual([1, 2, 3]);

      workers[0]!.session.completeTurn("Done 1");
      await until(() => daemon.delivery.hasPending(lead.id));
      await daemon.tickTimers();
      await until(() => daemon.notificationsReceived(lead.session) === 1);
      await until(() => daemon.manager.getAgentWaitingOn(lead.id) === 2);
    } finally {
      await daemon.close();
    }
  });

  test("a lead waits only on the workers it asked to hear from", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-waiting-on-notify-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, { canSteer: false, manualTimers: true });
    try {
      const notified = await daemon.createAgent("Lead that asks to hear back", "ws-lead-1");
      const silent = await daemon.createAgent("Lead that does not", "ws-lead-2");
      for (const lead of [notified, silent]) {
        await daemon.sendHumanPrompt(lead.id, "Delegate", "queue");
      }
      await until(() => notified.session.turns.length === 1 && silent.session.turns.length === 1);

      const worker = await daemon.startWorker(notified.id, "Worker it awaits", true);
      const unawaited = await daemon.startWorker(silent.id, "Worker it does not await", false);
      await until(() => worker.session.turns.length === 1 && unawaited.session.turns.length === 1);

      const finishes: string[] = [];
      daemon.manager.setAgentAttentionCallback(({ agentId, reason }) => {
        if (reason === "finished") finishes.push(agentId);
      });
      notified.session.completeTurn("Delegated");
      silent.session.completeTurn("Delegated");
      await until(
        () =>
          daemon.manager.getAgent(notified.id)?.lifecycle === "idle" &&
          daemon.manager.getAgent(silent.id)?.lifecycle === "idle",
      );

      expect(daemon.manager.getAgentWaitingOn(notified.id)).toBe(1);
      expect(daemon.stateBucket(notified.id)).toBe("waiting");
      expect(daemon.manager.getAgentWaitingOn(silent.id)).toBe(0);
      expect(daemon.stateBucket(silent.id)).not.toBe("waiting");
      expect(finishes).toEqual([silent.id]);

      worker.session.completeTurn("Result");
      await until(() => daemon.delivery.hasPending(notified.id));
      await daemon.tickTimers();
      await until(() => daemon.notificationsReceived(notified.session) === 1);
      await until(() => daemon.manager.getAgentWaitingOn(notified.id) === 0);
      notified.session.completeTurn("Final answer");
      await until(() => daemon.manager.getAgent(notified.id)?.lifecycle === "idle");
      expect(finishes).toEqual([silent.id, notified.id]);
    } finally {
      await daemon.close();
    }
  });

  test("reciprocal subscriptions settle cleanly when finish notices queue on non-steering providers", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-reciprocal-queue-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      onTurnStart: (_agentId, turn) => {
        // Acknowledge finish notices with plain text; real work turns are completed explicitly.
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed?.every((m) => m.source?.kind === "agent-notification")) {
          return "Acknowledged";
        }
        return null;
      },
    });

    try {
      const a = await daemon.createAgent("Agent A");
      const b = await daemon.createAgent("Agent B");

      // Both agents run initial turns, queue prompts to each other, and finish Turn 1 so Turn 2 (the prompted work) starts.
      await daemon.sendHumanPrompt(a.id, "Start A work", "queue");
      await daemon.sendHumanPrompt(b.id, "Start B work", "queue");
      await until(() => a.session.turns.length === 1 && b.session.turns.length === 1);

      await daemon.sendAgentPrompt(a.id, b.id, "Check B status", "queue");
      await daemon.sendAgentPrompt(b.id, a.id, "Check A status", "queue");
      b.session.completeTurn("B turn 1 done");
      a.session.completeTurn("A turn 1 done");
      await until(() => a.session.turns.length === 2 && b.session.turns.length === 2);

      // B finishes Turn 2 while A is still running Turn 2 -> finish notice to A sits queued.
      b.session.completeTurn("B turn 2 done");
      await until(() => daemon.delivery.hasPending(a.id));

      // A finishes Turn 2 while B's finish notice is queued in A's inbox.
      a.session.completeTurn("A turn 2 done");

      // Wait for all finish subscriptions to settle.
      await expect.poll(async () => (await daemon.store.list()).length, { timeout: 3000 }).toBe(0);
      await until(
        () =>
          daemon.manager.getAgent(a.id)?.lifecycle === "idle" &&
          daemon.manager.getAgent(b.id)?.lifecycle === "idle",
      );

      // Each side only got bounded notices and did not loop.
      expect(daemon.notificationsReceived(a.session)).toBeLessThanOrEqual(2);
      expect(daemon.notificationsReceived(b.session)).toBeLessThanOrEqual(2);
    } finally {
      await daemon.close();
    }
  });

  test("reciprocal subscriptions settle cleanly with #11915 default-steer finish notices", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-reciprocal-steer-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: true,
      manualTimers: true,
    });

    try {
      const a = await daemon.createAgent("Agent A");
      const b = await daemon.createAgent("Agent B");

      await daemon.sendHumanPrompt(a.id, "Task A");
      await daemon.sendHumanPrompt(b.id, "Task B");
      await daemon.tickTimers();
      await until(() => a.session.turns.length === 1 && b.session.turns.length === 1);

      // Reciprocal default-steer subscriptions, followed by tool work on both sides so turn 1 is not suppressed by #11583.
      await daemon.sendAgentPrompt(a.id, b.id, "Ask B");
      await daemon.sendAgentPrompt(b.id, a.id, "Ask A");
      await daemon.tickTimers();
      await until(() => a.session.steers.length === 1 && b.session.steers.length === 1);
      a.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "a-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });
      b.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "b-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });

      // B finishes Turn 1 -> notice to A enters the 2s quiet window (default-steer batches there).
      b.session.completeTurn("B done");
      await until(() => daemon.delivery.hasPending(a.id));

      // Before the 2s quiet window fires, A finishes Turn 1.
      a.session.completeTurn("A done");
      await until(() => daemon.delivery.hasPending(b.id));
      await daemon.tickTimers();

      // Both notification-only turns start. Complete both turns cleanly without looping:
      // A received an interim notice in turn 2 (while waiting on B) and receives the final notice in turn 3;
      // B receives only the final notice in turn 2.
      await until(() => a.session.turns.length === 2 && b.session.turns.length === 2);
      a.session.completeTurn("A ack");
      b.session.completeTurn("B ack");
      await until(() => daemon.delivery.hasPending(a.id));
      await daemon.tickTimers();
      await until(() => a.session.turns.length === 3);
      a.session.completeTurn("A ack 2");
      await daemon.tickTimers();

      await expect.poll(async () => (await daemon.store.list()).length, { timeout: 3000 }).toBe(0);
      expect(a.session.turns).toHaveLength(3);
      expect(b.session.turns).toHaveLength(2);
      expect(daemon.notificationsReceived(a.session)).toBe(2);
      expect(daemon.notificationsReceived(b.session)).toBe(1);
    } finally {
      await daemon.close();
    }
  });

  test("reciprocal subscriptions with active background work (#11853) do not wake each other in a loop", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-reciprocal-bg-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: true,
      onTurnStart: (_agentId, turn) => {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed?.every((m) => m.source?.kind === "agent-notification")) {
          return ".";
        }
        return null;
      },
    });

    try {
      const a = await daemon.createAgent("Agent A");
      const b = await daemon.createAgent("Agent B");
      a.session.pendingWakeup = true;
      b.session.pendingWakeup = true;

      await daemon.sendHumanPrompt(a.id, "Start A bg");
      await daemon.sendHumanPrompt(b.id, "Start B bg");
      await until(() => a.session.turns.length === 1 && b.session.turns.length === 1);

      await daemon.sendAgentPrompt(a.id, b.id, "Watch B");
      await daemon.sendAgentPrompt(b.id, a.id, "Watch A");
      await until(() => a.session.steers.length === 1 && b.session.steers.length === 1);
      a.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "a-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });
      b.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "b-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });

      b.session.completeTurn("B waiting on bg");
      await until(() => daemon.notificationsReceived(a.session) >= 1);
      a.session.completeTurn("A waiting on bg");
      await until(() => daemon.notificationsReceived(b.session) >= 1);

      // Give any potential feedback turns plenty of time to fire.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(daemon.notificationsReceived(a.session)).toBe(1);
      expect(daemon.notificationsReceived(b.session)).toBe(1);
      expect(await daemon.store.list()).toHaveLength(2);

      // Once background work settles on both sides, both receive final notices and clear.
      a.session.pendingWakeup = false;
      a.session.startAutonomousTurn("A bg done");
      await until(() => daemon.notificationsReceived(b.session) === 2);

      b.session.pendingWakeup = false;
      b.session.startAutonomousTurn("B bg done");
      await expect.poll(async () => (await daemon.store.list()).length, { timeout: 3000 }).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  test("parent and child with reciprocal watches while parent waits on another child (#11589) do not loop", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-parent-child-sibling-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: true,
      onTurnStart: (_agentId, turn) => {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed?.every((m) => m.source?.kind === "agent-notification")) {
          return "Noted";
        }
        return null;
      },
    });

    try {
      const parent = await daemon.createAgent("Parent");
      const c1 = await daemon.createAgent("Child 1");
      const c2 = await daemon.createAgent("Child 2");

      await daemon.sendHumanPrompt(parent.id, "Parent work");
      await until(() => parent.session.turns.length === 1);

      await daemon.sendAgentPrompt(parent.id, c1.id, "C1 task");
      await daemon.sendAgentPrompt(parent.id, c2.id, "C2 long task");
      await until(() => c1.session.turns.length === 1 && c2.session.turns.length === 1);

      // C1 reports to Parent with notifyOnFinish=true -> reciprocal watches between Parent and C1 while C2 runs.
      await daemon.sendAgentPrompt(c1.id, parent.id, "C1 interim report");
      await until(() => parent.session.steers.length === 1);
      c1.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "c1-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });

      c1.session.completeTurn("C1 finished turn 1");
      await until(() => daemon.notificationsReceived(parent.session) >= 1);
      parent.session.completeTurn("Parent finished turn 1");
      await until(() => daemon.notificationsReceived(c1.session) >= 1);

      // No ongoing loop while C2 continues running.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(daemon.notificationsReceived(parent.session)).toBe(1);
      expect(daemon.notificationsReceived(c1.session)).toBe(1);

      // Once C2 finishes, everyone settles cleanly.
      c2.session.completeTurn("C2 done");
      await expect.poll(async () => (await daemon.store.list()).length, { timeout: 3000 }).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  test("real queued prompts and #6346 background wakeups still count as pending work", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-real-work-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      manualTimers: true,
    });

    try {
      const parent = await daemon.createAgent("Parent");
      const child = await daemon.createAgent("Child");

      // Case 1: Child ends Turn 1 while a real human prompt is queued on it.
      await daemon.sendAgentPrompt(parent.id, child.id, "First task", "queue");
      await daemon.tickTimers();
      await until(() => child.session.turns.length === 1);

      await daemon.delivery.enqueue({
        recipientId: child.id,
        text: "Real human follow-up",
        activeTurnBehavior: "queue",
      });
      child.session.completeTurn("Interim reply");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();

      await until(() => daemon.notificationsReceived(parent.session) === 1);
      expect(parent.session.turns[0]!.prompt).toContain("It still has queued messages.");
      parent.session.completeTurn("Parent ack");

      await until(() => child.session.turns.length === 2);
      child.session.completeTurn("Final after human prompt");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();

      await until(() => daemon.notificationsReceived(parent.session) === 2);
      expect(parent.session.turns[1]!.prompt).toContain("Final after human prompt");
      parent.session.completeTurn("Parent done");
      await expect.poll(async () => (await daemon.store.list()).length).toBe(0);

      // Case 2: Child ends Turn 1 with background work (#6346) that wakes it autonomously.
      child.session.pendingWakeup = true;
      await daemon.sendAgentPrompt(parent.id, child.id, "Start bg work", "queue");
      await daemon.tickTimers();
      await until(() => child.session.turns.length === 3);
      child.session.completeTurn("Spawned bg");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();

      await until(() => daemon.notificationsReceived(parent.session) === 3);
      expect(parent.session.turns[2]!.prompt).toContain("background work that will wake it");
      parent.session.completeTurn("Parent ack bg");

      child.session.pendingWakeup = false;
      child.session.startAutonomousTurn("BG complete");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();

      await until(() => daemon.notificationsReceived(parent.session) === 4);
      expect(parent.session.turns[3]!.prompt).toContain("BG complete");
      await expect.poll(async () => (await daemon.store.list()).length, { timeout: 3000 }).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  test("mixed batch (finish notice + real prompt in same turn) still counts as real work", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-mixed-batch-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      manualTimers: true,
    });

    try {
      const parent = await daemon.createAgent("Parent");
      const middle = await daemon.createAgent("Middle");
      const sub = await daemon.createAgent("Sub");

      // Parent watches Middle; Middle watches Sub.
      await daemon.sendAgentPrompt(parent.id, middle.id, "Coordinate", "queue");
      await daemon.sendAgentPrompt(middle.id, sub.id, "Subtask", "queue");
      await daemon.tickTimers();
      await until(() => middle.session.turns.length === 1 && sub.session.turns.length === 1);

      // Sub finishes -> finish notice queued on Middle; also enqueue a real prompt on Middle.
      sub.session.completeTurn("Sub done");
      await until(() => daemon.delivery.hasPending(middle.id));
      await daemon.delivery.enqueue({
        recipientId: middle.id,
        text: "Real prompt batched with notice",
        activeTurnBehavior: "queue",
      });

      // Middle finishes Turn 1 while mixed batch [notice, real prompt] is queued -> counts as queued messages.
      middle.session.completeTurn("Middle waiting on batch");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      expect(parent.session.turns[0]!.prompt).toContain("queued messages");
      parent.session.completeTurn("Parent ack 1");

      // Mixed batch starts Middle Turn 2 -> Turn 2 MUST count as real work ("turn") while running!
      await until(() => middle.session.turns.length === 2);
      expect(
        daemon.observation.pendingWork({
          id: "probe",
          callerAgentId: parent.id,
          childAgentId: middle.id,
        }),
      ).toContain("turn");

      // Middle's watch on Sub ends after its notice is dispatched. Ending Middle's turn first would
      // still count Sub as a delegate and report "still waiting" instead of Middle's final result.
      await until(() => !daemon.finishSubscriptions.hasPendingForCaller(middle.id));
      middle.session.completeTurn("Middle final after mixed batch");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();
      await until(() => daemon.notificationsReceived(parent.session) === 2);
      expect(parent.session.turns[1]!.prompt).toContain("Middle final after mixed batch");
      await expect.poll(async () => (await daemon.store.list()).length, { timeout: 3000 }).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  test("steering a real prompt into a running notification-only turn promotes it to real work", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-steer-upgrade-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: true,
      manualTimers: true,
    });

    try {
      const parent = await daemon.createAgent("Parent");
      const child = await daemon.createAgent("Child");

      // Enqueue a pure finish notice onto idle child -> starts a notification-only turn.
      await daemon.delivery.enqueue({
        recipientId: child.id,
        source: { kind: "agent-notification", agentId: "other", event: "finished" },
        text: "Other finished",
        activeTurnBehavior: "steer",
      });
      await daemon.tickTimers();
      await until(() => child.session.turns.length === 1);

      // Notification-only turn does NOT count as pendingWork.
      expect(
        daemon.observation.pendingWork({
          id: "probe",
          callerAgentId: parent.id,
          childAgentId: child.id,
        }),
      ).toEqual([]);

      // Steer a real prompt into the running notification-only turn.
      await daemon.delivery.enqueue({
        recipientId: child.id,
        source: { kind: "agent-message", agentId: parent.id },
        text: "Now also do real work",
        activeTurnBehavior: "steer",
      });
      await until(() => child.session.steers.length === 1);

      expect(
        daemon.observation.pendingWork({
          id: "probe",
          callerAgentId: parent.id,
          childAgentId: child.id,
        }),
      ).toContain("turn");

      child.session.completeTurn("Real work done");
    } finally {
      await daemon.close();
    }
  });

  test("queued finish notice still does not count as pendingWork across SQLite daemon restart", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-sqlite-restart-"));
    homes.push(home);
    const first = await openIntegratedDaemon(home, {
      canSteer: false,
      manualTimers: true,
    });

    const a = await first.createAgent("Agent A");
    const b = await first.createAgent("Agent B");

    await first.sendHumanPrompt(a.id, "A task", "queue");
    await first.sendHumanPrompt(b.id, "B task", "queue");
    await first.tickTimers();
    await until(() => a.session.turns.length === 1 && b.session.turns.length === 1);

    await first.sendAgentPrompt(a.id, b.id, "Ask B", "queue");
    await first.sendAgentPrompt(b.id, a.id, "Ask A", "queue");
    a.session.completeTurn("A turn 1 done");
    b.session.completeTurn("B turn 1 done");
    await first.tickTimers();
    await until(() => a.session.turns.length === 2 && b.session.turns.length === 2);

    // B finishes Turn 2 while A is running Turn 2 -> finish notice queued on A in SQLite before restart.
    b.session.completeTurn("B done before restart");
    await expect
      .poll(async () => (await first.delivery.list(a.id)).items.length, { timeout: 3000 })
      .toBe(1);
    expect((await first.delivery.list(a.id)).items[0]?.source?.kind).toBe("agent-notification");
    await first.close();

    // Reopen daemon against the same home & SQLite database, holding resume so we can inspect the restored queue.
    const resumed = deferred<void>();
    const second = await openIntegratedDaemon(home, {
      canSteer: false,
      waitForResume: () => resumed.promise,
      onTurnStart: (_agentId, turn) => {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed?.every((m) => m.source?.kind === "agent-notification")) {
          return "Ack after restart";
        }
        return null;
      },
    });

    try {
      // Restored queue on A still holds only the finish notice: must NOT count as pendingWork.
      expect(second.delivery.hasPending(a.id)).toBe(true);
      expect(
        second.observation.pendingWork({
          id: "probe",
          callerAgentId: b.id,
          childAgentId: a.id,
        }),
      ).toEqual([]);

      resumed.resolve();
      await expect.poll(async () => (await second.store.list()).length, { timeout: 3000 }).toBe(0);
    } finally {
      resumed.resolve();
      await second.close();
    }
  });
});

describe("agents a caller awaits", () => {
  test("counts each distinct agent the caller holds an open subscription on, on any host", async () => {
    const state = await scenario();
    expect(state.service.awaitedCount("parent")).toBe(0);
    await state.service.register({ callerAgentId: "parent", childAgentId: "a" });
    await state.service.register({ callerAgentId: "parent", childAgentId: "b" });
    await state.service.register({
      callerAgentId: "parent",
      childAgentId: "a",
      serverId: "remote",
    });
    await state.service.register({ callerAgentId: "other", childAgentId: "a" });
    expect(state.service.awaitedCount("parent")).toBe(3);
    expect(state.service.awaitedCount("other")).toBe(1);
    expect(state.service.awaitedCount("child")).toBe(0);
  });

  test("a second prompt to the same agent does not count it twice", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await state.service.register(intent);
    expect(state.service.awaitedCount("parent")).toBe(1);
  });

  test("stops counting an agent once its finish was reported", async () => {
    const state = await scenario();
    await state.service.register({ callerAgentId: "parent", childAgentId: "a" });
    await state.service.register({ callerAgentId: "parent", childAgentId: "b" });
    await until(() => state.observation.waits.length === 2);
    state.observation.waits[0]!.result.resolve(outcome("idle", "a"));
    await until(() => state.delivery.prompts.length === 1);
    state.delivery.acknowledgments[0]!.resolve("steered");
    await until(() => state.service.awaitedCount("parent") === 1);
  });

  test("tells listeners when the number changed, and only then", async () => {
    const state = await scenario();
    const changed: string[] = [];
    const unsubscribe = state.service.onAwaitedChange((agentId) => changed.push(agentId));
    await state.service.register(intent);
    expect(changed).toEqual(["parent"]);
    // The same agent again replaces the first subscription: the number is still 1.
    await state.service.register(intent);
    expect(changed).toEqual(["parent"]);
    await state.service.register({ callerAgentId: "parent", childAgentId: "b" });
    expect(changed).toEqual(["parent", "parent"]);
    await until(() => state.observation.waits.length >= 2);
    state.observation.waits
      .find((wait) => wait.childAgentId === "b")!
      .result.resolve(outcome("idle", "b"));
    await until(() => state.delivery.prompts.length === 1);
    state.delivery.acknowledgments[0]!.resolve("steered");
    await until(() => changed.length === 3);
    unsubscribe();
    await state.service.register({ callerAgentId: "parent", childAgentId: "c" });
    expect(changed).toHaveLength(3);
  });

  test("a rejected prompt gives its registration back", async () => {
    const state = await scenario();
    const changed: number[] = [];
    state.service.onAwaitedChange((agentId) => changed.push(state.service.awaitedCount(agentId)));
    const registration = await state.service.register(intent, true);
    await registration.reject();
    expect(changed).toEqual([1, 0]);
    expect(state.service.awaitedCount("parent")).toBe(0);
  });

  test("withdrawing the message stops counting its agent", async () => {
    const state = await scenario();
    await state.service.register({ ...intent, messageId: "queued" });
    expect(state.service.awaitedCount("parent")).toBe(1);
    await state.service.withdraw("queued");
    expect(state.service.awaitedCount("parent")).toBe(0);
  });
});

describe("undelivered queued prompt closure notifications", () => {
  async function storedMessageIds(store: {
    list(): Promise<FinishSubscription[]>;
  }): Promise<Array<string | undefined>> {
    const records = await store.list();
    return records.map((record) => record.messageId);
  }

  function createRestartedService(home: string, dispatches?: Record<string, Promise<unknown>>) {
    const store = createJsonFinishSubscriptionStore(home);
    const observation = new Observation();
    const delivery = new Delivery();
    for (const [entryKey, promise] of Object.entries(dispatches ?? {})) {
      delivery.dispatches.set(entryKey, promise);
    }
    const service = createFinishSubscriptions({
      store,
      messages: () => delivery,
      open: observation.open.bind(observation),
      pendingWork: observation.pendingWork.bind(observation),
      callerIsActive: async () => true,
      serverId: "origin",
      logger: createTestLogger(),
      retryDelayMs: 1,
    });
    services.push(service);
    return { store, observation, delivery, service };
  }

  test("recipientClosed delivers closed notices for archived and deleted, ignores already-accepted watches, and suppresses archived callers", async () => {
    const state = await scenario();
    await state.service.register({ ...intent, messageId: "m-started" });
    await until(() => state.observation.waits.length === 1);
    await state.service.register({ ...intent, messageId: "m-archived" }, true);
    await state.service.register(
      { ...intent, childAgentId: "child-2", messageId: "m-deleted" },
      true,
    );

    // Late signal for an already-accepted watch is ignored.
    await state.service.recipientClosed("m-started", "archived");
    await state.service.recipientClosed("m-archived", "archived");
    await state.service.recipientClosed("m-deleted", "deleted");

    await until(() => state.delivery.calls.length === 2);
    expect(state.observation.waits).toHaveLength(1);
    expect(state.delivery.calls.find((call) => call.text.includes("m-archived"))).toMatchObject({
      recipientId: "parent",
      unarchive: false,
      activeTurnBehavior: "steer",
      source: {
        kind: "agent-notification",
        agentId: "child",
        serverId: "origin",
        title: "child",
        event: "closed",
      },
      text: "Agent child was archived before your queued message (m-archived) was delivered.\n\nServer: origin",
    });
    expect(state.delivery.calls.find((call) => call.text.includes("m-deleted"))).toMatchObject({
      recipientId: "parent",
      unarchive: false,
      source: {
        kind: "agent-notification",
        agentId: "child-2",
        serverId: "origin",
        title: "child-2",
        event: "closed",
      },
      text: "Agent child-2 was deleted before your queued message (m-deleted) was delivered.\n\nServer: origin",
    });

    for (const ack of state.delivery.acknowledgments) ack.resolve("steered");
    await expect.poll(() => storedMessageIds(state.store)).toEqual(["m-started"]);

    // Archived caller suppresses pending undelivered notice and removes the stored record.
    state.archive();
    await state.service.register(
      { ...intent, childAgentId: "other", messageId: "m-suppressed" },
      true,
    );
    await state.service.recipientClosed("m-suppressed", "archived");
    await expect
      .poll(async () => (await storedMessageIds(state.store)).includes("m-suppressed"))
      .toBe(false);
    expect(state.delivery.calls).toHaveLength(2);
  });

  test("reopen accept preserves in-flight undelivered notices, and restart restores active + multiple undelivered watches without coalescing", async () => {
    const first = await scenario();
    await first.service.register(intent);
    await until(() => first.observation.waits.length === 1);
    await first.service.register({ ...intent, messageId: "m-u1" }, true);
    await first.service.register({ ...intent, messageId: "m-u2" }, true);
    await first.service.recipientClosed("m-u1", "archived");
    await first.service.recipientClosed("m-u2", "archived");
    await until(() => first.delivery.calls.length === 2);

    // Reopening with a new prompt before delivery acks must not supersede in-flight undelivered notices.
    const reopened = await first.service.register({ ...intent, messageId: "m-reopened" }, true);
    reopened.accept();
    // Queue another prompt behind the reopened turn; startup purge will mark it deleted before start().
    await first.service.register({ ...intent, messageId: "m-purged" }, true);
    await first.service.close();

    // Simulate startup purge before finishSubscriptions.start().
    const restarted = createRestartedService(first.home);
    await restarted.service.recipientClosed("m-purged", "deleted");
    await restarted.service.start();

    await until(() => restarted.delivery.calls.length === 3);
    await until(() => restarted.observation.waits.length === 1);
    expect(restarted.delivery.calls.map((call) => call.text).sort()).toEqual([
      "Agent child was archived before your queued message (m-u1) was delivered.\n\nServer: origin",
      "Agent child was archived before your queued message (m-u2) was delivered.\n\nServer: origin",
      "Agent child was deleted before your queued message (m-purged) was delivered.\n\nServer: origin",
    ]);

    restarted.observation.waits[0]!.result.resolve(outcome("idle", "child", "Reopened turn done"));
    await until(() => restarted.delivery.calls.length === 4);
    expect(restarted.delivery.calls[3]!.text).toContain("Reopened turn done");
    for (const ack of restarted.delivery.acknowledgments) ack.resolve("steered");
    await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
  });

  test("followDispatch ignores queue removal errors so recipientClosed delivers, but rejects non-removal AbortErrors", async () => {
    const first = await scenario();
    await first.service.register({ ...intent, messageId: "m-removed" }, true);
    await first.service.register(
      { ...intent, childAgentId: "child-2", messageId: "m-aborted" },
      true,
    );
    await first.service.close();

    const removedDispatch = deferred<unknown>();
    const failedDispatch = deferred<unknown>();
    const restarted = createRestartedService(first.home, {
      "child:m-removed": removedDispatch.promise,
      "child-2:m-aborted": failedDispatch.promise,
    });
    await restarted.service.start();

    // Non-removal AbortError from an actual dispatch discard rejects the subscription cleanly.
    failedDispatch.reject(new DOMException("Out-of-band command aborted", "AbortError"));
    await expect.poll(() => storedMessageIds(restarted.store)).toEqual(["m-removed"]);

    // Queue removal error keeps the pending watch intact for onWithdrawn -> recipientClosed.
    removedDispatch.reject(new AgentMessageWithdrawnError("archived"));
    await restarted.service.recipientClosed("m-removed", "archived");
    await until(() => restarted.delivery.calls.length === 1);
    expect(restarted.delivery.calls[0]!.text).toBe(
      "Agent child was archived before your queued message (m-removed) was delivered.\n\nServer: origin",
    );
    restarted.delivery.acknowledgments[0]!.resolve("steered");
    await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
  });

  test("storage failure during clearRecipient still settles queued and active predecessor watches without blocking", async () => {
    const home = await mkdtemp(join(tmpdir(), "finish-clear-fail-"));
    homes.push(home);
    const baseQueueStore = createMemoryAgentMessageQueueStore();
    const sentToCaller: string[] = [];
    const agentMessages = createAgentMessageDelivery({
      store: {
        ...baseQueueStore,
        async clearRecipient() {
          throw new Error("SQLITE_BUSY");
        },
      },
      isRunning: (recipientId) => recipientId === "child",
      schedule: (_delayMs, callback) => {
        const timer = setTimeout(callback, 0);
        return () => clearTimeout(timer);
      },
      dispatch: async (request) => {
        if (!request.admit()) throw new Error("not admitted");
        if (request.recipientId === "parent") sentToCaller.push(String(request.prompt));
        return "turn_started";
      },
      onError: () => {},
    });
    const subStore = createJsonFinishSubscriptionStore(home);
    const obs = new Observation();
    const subs = createFinishSubscriptions({
      store: subStore,
      messages: () => agentMessages,
      open: obs.open.bind(obs),
      pendingWork: obs.pendingWork.bind(obs),
      callerIsActive: async () => true,
      serverId: "origin",
      logger: createTestLogger(),
      retryDelayMs: 1,
    });
    services.push(subs);
    const unsub = agentMessages.onWithdrawn(({ id, reason }) =>
      reason === "withdrawn" ? subs.withdraw(id) : subs.recipientClosed(id, reason),
    );
    try {
      await subs.start();
      await subs.register(intent);
      await until(() => obs.waits.length === 1);
      const reg = await subs.register({ ...intent, messageId: "m-clear-err" }, true);
      const receipt = await agentMessages.enqueue({
        recipientId: "child",
        messageId: "m-clear-err",
        text: "Queued follow-up",
        source: { kind: "agent-message", agentId: "parent" },
        activeTurnBehavior: "queue",
        onDispatch: () => reg.accept(),
      });
      reg.followDispatch(receipt.dispatched);

      obs.waits[0]!.result.resolve(outcome("closed", "child", "Active turn output"));
      await expect(agentMessages.clearRecipient("child", "archived")).rejects.toThrow(
        "SQLITE_BUSY",
      );

      await expect.poll(() => sentToCaller.join("\n")).toContain("Active turn output");
      await expect.poll(() => sentToCaller.join("\n")).toContain("(m-clear-err)");
      await expect.poll(async () => (await subStore.list()).length).toBe(0);
    } finally {
      unsub();
      await agentMessages.close();
    }
  });

  test("recipientClosed still delivers closed notices live and during startup recovery when persisting undeliveredReason fails", async () => {
    // 1. Live failure: store.put throws when persisting undeliveredReason; caller still gets closed notice.
    const liveHome = await mkdtemp(join(tmpdir(), "finish-closed-put-live-"));
    homes.push(liveHome);
    const liveBase = createJsonFinishSubscriptionStore(liveHome);
    let failLivePut = false;
    const liveStore = {
      list: () => liveBase.list(),
      remove: (id: string) => liveBase.remove(id),
      put: async (record: FinishSubscription) => {
        if (failLivePut && record.undeliveredReason) throw new Error("EIO_PUT_LIVE");
        return liveBase.put(record);
      },
    };
    const liveDelivery = new Delivery();
    const liveObs = new Observation();
    const liveSubs = createFinishSubscriptions({
      store: liveStore,
      messages: () => liveDelivery,
      open: liveObs.open.bind(liveObs),
      pendingWork: liveObs.pendingWork.bind(liveObs),
      callerIsActive: async () => true,
      serverId: "origin",
      logger: createTestLogger(),
      retryDelayMs: 1,
    });
    services.push(liveSubs);
    await liveSubs.start();
    const reg = await liveSubs.register({ ...intent, messageId: "m-live-put-fail" }, true);
    const liveDispatch = deferred<unknown>();
    reg.followDispatch(liveDispatch.promise);
    failLivePut = true;
    liveDispatch.reject(new AgentMessageWithdrawnError("archived"));
    await liveSubs.recipientClosed("m-live-put-fail", "archived");
    await until(() => liveDelivery.calls.length === 1);
    expect(liveDelivery.calls[0]!.text).toBe(
      "Agent child was archived before your queued message (m-live-put-fail) was delivered.\n\nServer: origin",
    );
    expect(liveObs.waits).toHaveLength(0);
    liveDelivery.acknowledgments[0]!.resolve("steered");
    await expect.poll(async () => (await liveBase.list()).length).toBe(0);

    // 2. Startup recovery failure: store.put throws during recovering; start() still delivers closed notice.
    const recHome = await mkdtemp(join(tmpdir(), "finish-closed-put-rec-"));
    homes.push(recHome);
    const recBase = createJsonFinishSubscriptionStore(recHome);
    await recBase.put({ ...intent, id: "sub-rec", messageId: "m-rec-put-fail" });
    const recStore = {
      list: () => recBase.list(),
      remove: (id: string) => recBase.remove(id),
      put: async (record: FinishSubscription) => {
        if (record.undeliveredReason) throw new Error("EIO_PUT_RECOVERY");
        return recBase.put(record);
      },
    };
    const recDelivery = new Delivery();
    const recObs = new Observation();
    const recSubs = createFinishSubscriptions({
      store: recStore,
      messages: () => recDelivery,
      open: recObs.open.bind(recObs),
      pendingWork: recObs.pendingWork.bind(recObs),
      callerIsActive: async () => true,
      serverId: "origin",
      logger: createTestLogger(),
      retryDelayMs: 1,
    });
    services.push(recSubs);
    await recSubs.recipientClosed("m-rec-put-fail", "deleted");
    await recSubs.start();
    await until(() => recDelivery.calls.length === 1);
    expect(recDelivery.calls[0]!.text).toBe(
      "Agent child was deleted before your queued message (m-rec-put-fail) was delivered.\n\nServer: origin",
    );
    expect(recObs.waits).toHaveLength(0);
    recDelivery.acknowledgments[0]!.resolve("steered");
    await expect.poll(async () => (await recBase.list()).length).toBe(0);
  });
});
