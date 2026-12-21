import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { afterEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentManager } from "../../agent-manager.js";
import { buildStoredAgentPayload } from "../../agent-projections.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import type { AgentStorage } from "../../agent-storage.js";
import {
  createHostObservationResolver,
  type HostObservation,
  HostObservationError,
  type ToolHosts,
} from "../../host-operations/index.js";
import type { AgentSubscription } from "../store.js";
import { PERMISSION_NOTICE_GRACE_MS } from "./observation-buffer.js";
import { openSubscriptionObservation } from "./observation-stream.js";
import { createSubscriptionObservation } from "./observation.js";
import { createReportTracker } from "./report-tracker.js";

function makePayload(
  status: "idle" | "running",
  overrides: Partial<AgentSnapshotPayload> = {},
): AgentSnapshotPayload {
  return {
    ...buildStoredAgentPayload(
      {
        id: "child",
        cwd: "/tmp",
        provider: "codex",
        labels: {},
        lastStatus: status,
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
      },
      ["codex"],
      (_provider, own) => own ?? {},
    ),
    ...overrides,
  };
}

class Host implements HostObservation {
  handler?: Parameters<HostObservation["observe"]>[1];
  released = false;
  failure?: (error: unknown) => void;
  initialSnapshot: AgentSnapshotPayload | null = makePayload("running", {
    lastSettledTurnId: null,
  });
  observeGate?: ReturnType<typeof Promise.withResolvers<AgentSnapshotPayload | null>>;
  replyByTurn = new Map<string | null, string | null>([
    ["turn-7", "Turn 7 reply"],
    [null, "Last response"],
  ]);

  async observe(
    _id: string,
    handler: Parameters<HostObservation["observe"]>[1],
    _signal: AbortSignal,
    onError: (error: unknown) => void,
  ) {
    this.handler = handler;
    this.failure = onError;
    const release = async () => {
      this.released = true;
    };
    const readTurnReply = async (turnId: string | null): Promise<string | null> =>
      this.replyByTurn.get(turnId) ?? this.replyByTurn.get(null) ?? null;
    const current = this.observeGate ? await this.observeGate.promise : this.initialSnapshot;
    return { current, readTurnReply, release };
  }

  emit(
    status: "idle" | "running",
    event?: AgentStreamEvent,
    overrides: Partial<AgentSnapshotPayload> = {},
  ) {
    this.handler!(makePayload(status, overrides), event);
  }
}

function makeRecord(overrides: Partial<AgentSubscription> = {}): AgentSubscription {
  return {
    id: "watch",
    subscriberAgentId: "parent",
    targetAgentId: "child",
    targetServerId: "srv_remote",
    boundToParent: true,
    lastNotifiedTurnId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function permission(id: string): AgentStreamEvent {
  return {
    type: "permission_requested",
    provider: "codex",
    request: { id, provider: "codex", name: "Write", kind: "tool", input: { path: id } },
  };
}

afterEach(() => vi.useRealTimers());

async function scenario(
  options: {
    holdPermissionNotices?: () => boolean;
    recordOverrides?: Partial<AgentSubscription>;
    initialSnapshot?: AgentSnapshotPayload | null;
    consumeInitial?: boolean;
  } = {},
) {
  const host = new Host();
  if (options.initialSnapshot !== undefined) {
    host.initialSnapshot = options.initialSnapshot;
  }
  const controller = new AbortController();
  const observation = await openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord(options.recordOverrides),
    signal: controller.signal,
    holdPermissionNotices: options.holdPermissionNotices,
  });
  if (options.consumeInitial !== false) {
    const initial = await observation.next();
    expect(initial.kind).toBe("activity");
  }
  return { host, observation, controller };
}

test("modern remote watch delivers current snapshot from observe and reads turn reply on demand", async () => {
  const { observation } = await scenario({
    initialSnapshot: makePayload("idle", { lastSettledTurnId: "turn-7" }),
    consumeInitial: false,
  });
  try {
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "turn-7",
      fromInitial: true,
    });
    expect(await observation.readTurnReply("turn-7", new AbortController().signal)).toBe(
      "Turn 7 reply",
    );
  } finally {
    await observation.close();
  }
});

test("permission resolution followed by transient idle waits for resumed work to settle", async () => {
  const { host, observation } = await scenario();
  try {
    host.emit("running", permission("first"));
    expect((await observation.next()).kind).toBe("permission");
    host.emit("idle", { type: "permission_resolved", provider: "codex", requestId: "first" });
    let settled = false;
    const next = observation.next().then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    host.emit("running", { type: "turn_started", provider: "codex", turnId: "t1" });
    expect((await next).kind).toBe("activity");
    host.emit(
      "idle",
      { type: "turn_completed", provider: "codex", turnId: "t1" },
      { lastSettledTurnId: "t1" },
    );
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "t1",
    });
  } finally {
    await observation.close();
  }
  expect(host.released).toBe(true);
});

test("second checkpoint and terminal outcome remain buffered while the first callback is pending", async () => {
  const { host, observation } = await scenario();
  try {
    host.emit("running", permission("first"));
    expect((await observation.next()).kind).toBe("permission");
    // The recipient has not acknowledged the first callback; no next() is in flight.
    host.emit("running", permission("second"));
    host.emit(
      "idle",
      { type: "turn_completed", provider: "codex", turnId: "t1" },
      { lastSettledTurnId: "t1" },
    );
    const second = await observation.next();
    expect(second.kind).toBe("permission");
    if (second.kind === "permission") {
      expect(second.snapshot.pendingPermissions[0]?.id).toBe("second");
    }
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "t1",
    });
  } finally {
    await observation.close();
  }
});

test("local observation reads live agent state after storage await so startup current is never older than live frames", async () => {
  let listener: ((event: unknown) => void) | undefined;
  let storageReads = 0;
  const secondStorageRead = Promise.withResolvers<{ id: string; title: string } | null>();
  const liveAgent: Record<string, unknown> = {
    id: "child",
    provider: "codex",
    cwd: "/tmp",
    lifecycle: "running",
    config: {},
    controls: [],
    attention: { requiresAttention: false },
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    labels: {},
    metadata: {},
    availableModes: [],
    currentModeId: null,
    pendingPermissions: new Map(),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    lastSettledTurnId: "turn-A",
  };

  const agentManager = {
    getAgent: () => ({ ...liveAgent }),
    getAgentWaitingOn: () => 0,
    getAgentLocalWaitingOn: () => 0,
    getAgentBackgroundWorkSummary: () => ({}),
    listAgentBackgroundWork: () => [],
    effectiveOptionsFor: (_p: unknown, own: unknown) => own ?? {},
    hasInFlightRun: () => liveAgent.lifecycle === "running",
    hasPendingWakeup: () => false,
    hasPendingPermissions: () => false,
    isRunTriggeredOnlyByNotificationFrom: () => false,
    wasTurnTriggeredOnlyByNotificationFrom: () => false,
    getLastAssistantMessage: async () => null,
    subscribe(cb: (event: unknown) => void) {
      listener = cb;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as AgentManager;

  const agentStorage = {
    async get() {
      storageReads += 1;
      if (storageReads === 1) return { id: "child", title: "Child" };
      return secondStorageRead.promise;
    },
  } as unknown as AgentStorage;

  const obs = createSubscriptionObservation({
    agentManager,
    agentStorage,
    waitForResume: async () => {},
    messages: () => ({
      enqueue: async () => {
        throw new Error("unused");
      },
      hasPending: () => false,
      onEnqueued: () => () => {},
      onChange: () => () => {},
    }),
    hosts: () => {
      throw new Error("unused");
    },
    serverId: "srv_local",
    logger: createTestLogger(),
  });

  const controller = new AbortController();
  const opening = obs.open(makeRecord({ targetServerId: null }), controller.signal);
  await vi.waitFor(() => expect(storageReads).toBe(2));

  // While readCurrentLocal awaits agentStorage.get, Turn B completes on the live agent.
  liveAgent.lifecycle = "idle";
  liveAgent.lastSettledTurnId = "turn-B";
  listener!({
    type: "agent_stream",
    agentId: "child",
    event: { type: "turn_completed", provider: "codex", turnId: "turn-B" },
  });

  secondStorageRead.resolve({ id: "child", title: "Child" });
  const session = await opening;
  try {
    expect(await session.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "turn-B",
    });
    expect(await session.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "turn-B",
      fromInitial: true,
    });
  } finally {
    await session.close();
  }
});

test("permission resolved during host.observe startup is filtered out of current and never delivered", async () => {
  const host = new Host();
  host.observeGate = Promise.withResolvers<AgentSnapshotPayload | null>();
  const controller = new AbortController();
  const opening = openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord(),
    signal: controller.signal,
  });
  await vi.waitFor(() => expect(host.handler).toBeDefined());

  const resolvedPerm = permission("resolved-during-startup");
  const stillPendingPerm = permission("still-pending");
  if (
    resolvedPerm.type !== "permission_requested" ||
    stillPendingPerm.type !== "permission_requested"
  ) {
    throw new Error("Expected permission events");
  }

  host.handler!(null, {
    type: "permission_resolved",
    provider: "codex",
    requestId: "resolved-during-startup",
  });
  host.observeGate.resolve(
    makePayload("running", {
      lastSettledTurnId: null,
      pendingPermissions: [resolvedPerm.request, stillPendingPerm.request],
    }),
  );

  const observation = await opening;
  try {
    const initial = await observation.next();
    expect(initial.kind).toBe("permission");
    if (initial.kind === "permission") {
      expect(initial.snapshot.pendingPermissions.map((req) => req.id)).toEqual(["still-pending"]);
    }
  } finally {
    await observation.close();
  }
});

test("queued follow-up handoff (nextTurnPending) before any cached snapshot emits activity instead of removal", async () => {
  const { host, observation } = await scenario();
  try {
    host.handler!(null, {
      type: "turn_completed",
      provider: "codex",
      turnId: "t1",
      nextTurnPending: true,
    });
    expect(await observation.next()).toEqual({
      kind: "activity",
      snapshot: null,
      turnId: "t1",
    });
  } finally {
    await observation.close();
  }
});

test("ordered idle upsert followed by turn_canceled upgrades the queued outcome to was canceled", async () => {
  const { host, observation } = await scenario();
  try {
    host.emit("idle", undefined, { lastSettledTurnId: "t-cancel" });
    host.emit(
      "idle",
      { type: "turn_canceled", provider: "codex", turnId: "t-cancel" },
      { lastSettledTurnId: "t-cancel" },
    );
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      reason: "was canceled",
      turnId: "t-cancel",
    });
    expect(observation.isCanceled("t-cancel")).toBe(true);
  } finally {
    await observation.close();
  }
});

test("live frames delivered during host.observe precede current so current never precedes newer frames", async () => {
  const host = new Host();
  host.observeGate = Promise.withResolvers<AgentSnapshotPayload | null>();
  const tracker = createReportTracker({ remote: true });
  const controller = new AbortController();
  const opening = openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord(),
    signal: controller.signal,
    reportTracker: tracker,
  });
  await vi.waitFor(() => expect(host.handler).toBeDefined());

  // Deliver turn_started, direct report, and turn_completed while host.observe() is still resolving.
  host.handler!(null, { type: "turn_started", provider: "codex", turnId: "t-inflight" });
  tracker.markReported();
  host.emit(
    "idle",
    { type: "turn_completed", provider: "codex", turnId: "t-inflight" },
    { lastSettledTurnId: "t-inflight" },
  );

  // current is never older than frames already delivered (matches t-inflight).
  host.observeGate.resolve(makePayload("idle", { lastSettledTurnId: "t-inflight" }));
  const observation = await opening;
  try {
    expect((await observation.next()).kind).toBe("activity");
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "t-inflight",
      reportedToCaller: true,
    });
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "t-inflight",
      fromInitial: true,
    });
  } finally {
    await observation.close();
  }
});

test("lookup failure uses its error channel and never fabricates a missing-child result", async () => {
  const { host, observation } = await scenario();
  try {
    host.failure!(new Error("Route disconnected"));
    await expect(observation.next()).rejects.toThrow("Route disconnected");
  } finally {
    await observation.close();
  }
});

test("a terminal event observed after newer work starts emits activity and waits for that running work", async () => {
  const { host, observation } = await scenario();
  try {
    host.emit("running", { type: "turn_completed", provider: "codex", turnId: "t1" });
    expect((await observation.next()).kind).toBe("activity");
    host.emit(
      "idle",
      { type: "turn_completed", provider: "codex", turnId: "t2" },
      { lastSettledTurnId: "t2" },
    );
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "t2",
    });
  } finally {
    await observation.close();
  }
});

test.each([
  { status: "connecting", reason: "connecting" },
  { status: "offline", reason: "unreachable" },
  { status: "disabled", reason: "unreachable" },
  { status: "removed", reason: "removed" },
] as const)(
  "remote observation classifies $status from the authoritative directory, ignoring arbitrary error codes",
  async ({ status, reason }) => {
    const row = {
      registrationId: "registration",
      serverId: "remote",
      label: null,
      source: { id: "owner", key: "remote" },
      metadata: {},
      enabled: status !== "disabled",
      status: status === "removed" ? ("offline" as const) : status,
      targetDescription: "Remote",
      lastOnlineAt: null,
      nextRetryAt: null,
      error: null,
    };
    const hosts: ToolHosts = {
      directory: async () => ({
        self: { serverId: "origin", label: "Origin" },
        hosts: status === "removed" ? [] : [row],
      }),
      async use() {
        throw Object.assign(new Error("Untrusted remote error"), { code: "host_unknown" });
      },
    };
    const local = new Host();
    const resolver = createHostObservationResolver({
      serverId: "origin",
      local,
      hosts: () => hosts,
    });
    const error = await resolver.use("remote", async () => {}).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(HostObservationError);
    expect(error).toMatchObject({ reason });
  },
);

test("snapshots reportedToCaller on turn completion and resets on subsequent tool work or a new turn", async () => {
  const host = new Host();
  const controller = new AbortController();
  const tracker = createReportTracker({ remote: false });
  const observation = await openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord({ targetServerId: null }),
    signal: controller.signal,
    reportTracker: tracker,
  });
  const toolEvent = (
    callId: string,
    name: string,
    status: "running" | "completed",
  ): AgentStreamEvent => ({
    type: "timeline",
    provider: "codex",
    item: {
      type: "tool_call",
      callId,
      name,
      status,
      error: null,
      detail: { type: "unknown", input: null, output: null },
    },
  });
  try {
    expect((await observation.next()).kind).toBe("activity");
    // Parallel Read + send_agent_prompt: Read finishing after markReported does not clear the mark.
    host.handler!(null, toolEvent("read-1", "Read", "running"));
    host.handler!(null, toolEvent("send-1", "paseo_send_agent_prompt", "running"));
    tracker.markReported();
    host.handler!(null, toolEvent("send-1", "paseo_send_agent_prompt", "completed"));
    host.handler!(null, toolEvent("read-1", "Read", "completed"));
    host.emit("idle", { type: "turn_completed", provider: "codex" });

    // Even if turn 2 starts before the consumer reads turn 1, turn 1 retains reportedToCaller: true.
    host.handler!(null, { type: "turn_started", provider: "codex" });
    expect(await observation.next()).toMatchObject({ kind: "outcome", reportedToCaller: true });
    expect((await observation.next()).kind).toBe("activity");

    // Turn 2 sends a progress update, then runs Bash before finishing: reportedToCaller becomes false.
    host.handler!(null, toolEvent("send-2", "mcp_paseo_send_agent_prompt", "running"));
    tracker.markReported();
    host.handler!(null, toolEvent("send-2", "mcp_paseo_send_agent_prompt", "completed"));
    host.handler!(null, toolEvent("bash-2", "Bash", "running"));
    host.handler!(null, toolEvent("bash-2", "Bash", "completed"));
    host.emit("idle", { type: "turn_completed", provider: "codex" });
    expect(await observation.next()).toMatchObject({ kind: "outcome", reportedToCaller: false });
  } finally {
    await observation.close();
  }
});

async function settles(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

test("with a permission hook registered, a permission request is held for the grace period (#12624)", async () => {
  vi.useFakeTimers();
  const { host, observation } = await scenario({ holdPermissionNotices: () => true });
  try {
    host.emit("running", permission("first"));
    const next = observation.next();
    expect(await settles(next)).toBe(false);
    await vi.advanceTimersByTimeAsync(PERMISSION_NOTICE_GRACE_MS - 1);
    expect(await settles(next)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await next).kind).toBe("permission");
  } finally {
    await observation.close();
  }
});

test("with a permission hook registered, each request is held from its own arrival (#12624)", async () => {
  vi.useFakeTimers();
  const { host, observation } = await scenario({ holdPermissionNotices: () => true });
  try {
    host.emit("running", permission("first"));
    host.emit("running", permission("second"));
    const next = observation.next();
    await vi.advanceTimersByTimeAsync(1_500);
    host.emit("running", { type: "permission_resolved", provider: "codex", requestId: "first" });
    await vi.advanceTimersByTimeAsync(PERMISSION_NOTICE_GRACE_MS - 1_500);
    expect(await settles(next)).toBe(true);
    expect((await next).kind).toBe("permission");
  } finally {
    await observation.close();
  }
});

test("with a permission hook registered, a request resolved within the grace period is dropped (#12624)", async () => {
  vi.useFakeTimers();
  const { host, observation } = await scenario({ holdPermissionNotices: () => true });
  try {
    host.emit("running", permission("first"));
    const next = observation.next();
    await vi.advanceTimersByTimeAsync(1_500);
    host.emit("running", { type: "permission_resolved", provider: "codex", requestId: "first" });
    await vi.advanceTimersByTimeAsync(PERMISSION_NOTICE_GRACE_MS);
    expect(await settles(next)).toBe(false);
    host.emit(
      "idle",
      { type: "turn_completed", provider: "codex", turnId: "t1" },
      { lastSettledTurnId: "t1" },
    );
    expect(await next).toMatchObject({ kind: "outcome", status: "idle", turnId: "t1" });
  } finally {
    await observation.close();
  }
});

test("without a permission hook, a permission request is delivered immediately (#12624)", async () => {
  vi.useFakeTimers();
  const { host, observation } = await scenario({ holdPermissionNotices: () => false });
  try {
    host.emit("running", permission("first"));
    expect((await observation.next()).kind).toBe("permission");
  } finally {
    await observation.close();
  }
});
