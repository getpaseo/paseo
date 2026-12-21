import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { afterEach, expect, test, vi } from "vitest";
import { buildStoredAgentPayload } from "../../agent-projections.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import {
  createHostObservationResolver,
  type HostObservation,
  HostObservationError,
  type ToolHosts,
} from "../../host-operations/index.js";
import type { AgentSubscription } from "../store.js";
import { createObservationBuffer, PERMISSION_NOTICE_GRACE_MS } from "./observation-buffer.js";
import { createLegacyRemoteCompat, openSubscriptionObservation } from "./observation-stream.js";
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
  snapshotGate?: ReturnType<typeof Promise.withResolvers<AgentSnapshotPayload | null>>;
  legacyWaitCalls = 0;
  legacyBaseline = Promise.withResolvers<WaitForFinishResult>();
  replyByTurn = new Map<string | undefined, string | null>([
    ["turn-7", "Turn 7 reply"],
    [undefined, "Last response"],
  ]);

  async readSnapshot(): Promise<AgentSnapshotPayload | null> {
    if (this.snapshotGate) return this.snapshotGate.promise;
    return this.initialSnapshot;
  }

  async readTurnReply(_id: string, turnId: string | undefined): Promise<string | null> {
    return this.replyByTurn.get(turnId) ?? this.replyByTurn.get(undefined) ?? null;
  }

  async legacyWaitForFinish(): Promise<WaitForFinishResult> {
    this.legacyWaitCalls += 1;
    return this.legacyBaseline.promise;
  }

  async observe(
    _id: string,
    handler: Parameters<HostObservation["observe"]>[1],
    _signal: AbortSignal,
    onError: (error: unknown) => void,
  ) {
    this.handler = handler;
    this.failure = onError;
    return async () => {
      this.released = true;
    };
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

test("modern remote watch uses non-blocking readSnapshot without calling legacyWaitForFinish", async () => {
  const { host, observation } = await scenario({
    initialSnapshot: makePayload("idle", { lastSettledTurnId: "turn-7" }),
    consumeInitial: false,
  });
  try {
    expect(host.legacyWaitCalls).toBe(0);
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

test("abort releases continuous observation cleanly even while readSnapshot is pending", async () => {
  const host = new Host();
  host.snapshotGate = Promise.withResolvers<AgentSnapshotPayload | null>();
  const controller = new AbortController();
  const opening = openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord(),
    signal: controller.signal,
  });
  await vi.waitFor(() => expect(host.handler).toBeDefined());
  controller.abort();
  await expect(opening).rejects.toThrow();
  expect(host.released).toBe(true);
});

test("older remote daemon omitting lastSettledTurnId falls back via COMPAT without resurrecting resolved permissions or replaying live turns", async () => {
  const legacyInitial = makePayload("running");
  delete legacyInitial.lastSettledTurnId;

  const { host, observation } = await scenario({
    initialSnapshot: legacyInitial,
    consumeInitial: false,
  });
  try {
    expect(host.legacyWaitCalls).toBe(1);
    const requestEvent = permission("resolved");
    host.emit("running", requestEvent, { lastSettledTurnId: undefined });
    await observation.next();
    host.emit(
      "idle",
      { type: "permission_resolved", provider: "codex", requestId: "resolved" },
      { lastSettledTurnId: undefined },
    );

    const legacyPermFinal = makePayload("running");
    delete legacyPermFinal.lastSettledTurnId;
    const stillPendingEvent = permission("still-pending");
    if (
      requestEvent.type !== "permission_requested" ||
      stillPendingEvent.type !== "permission_requested"
    ) {
      throw new Error("Expected permission");
    }
    // Include both the already-resolved request and a still-pending request so awaiting the
    // filtered permission event deterministically proves legacyBaseline was processed.
    legacyPermFinal.pendingPermissions = [requestEvent.request, stillPendingEvent.request];
    host.legacyBaseline.resolve({
      status: "permission",
      final: legacyPermFinal,
      lastMessage: null,
      error: null,
    });
    const filteredPerm = await observation.next();
    expect(filteredPerm.kind).toBe("permission");
    if (filteredPerm.kind === "permission") {
      expect(filteredPerm.snapshot.pendingPermissions.map((request) => request.id)).toEqual([
        "still-pending",
      ]);
    }

    host.emit(
      "idle",
      { type: "turn_completed", provider: "codex" },
      { updatedAt: "2026-01-01T00:05:00.000Z", lastSettledTurnId: undefined },
    );
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      notificationKey: "remote:2026-01-01T00:05:00.000Z",
    });
  } finally {
    await observation.close();
  }
});

test("older remote daemon COMPAT ignores late initial wait after a live turn already settled", async () => {
  const legacyInitial = makePayload("running");
  delete legacyInitial.lastSettledTurnId;
  const host = new Host();
  const controller = new AbortController();
  const buffer = createObservationBuffer(controller.signal);
  const legacy = createLegacyRemoteCompat({
    host,
    agentId: "child",
    initialSnapshot: legacyInitial,
    buffer,
    lifetime: controller.signal,
  });
  try {
    const turn1 = makePayload("idle", { updatedAt: "2026-01-01T00:05:00.000Z" });
    delete turn1.lastSettledTurnId;
    legacy.forward(turn1, { type: "turn_completed", provider: "codex" });
    expect(await buffer.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      notificationKey: "remote:2026-01-01T00:05:00.000Z",
    });

    // Apply the late initial wait synchronously so reconciliation is deterministically complete
    // before the next live turn arrives.
    legacy.applyInitialResult({
      status: "idle",
      final: turn1,
      lastMessage: "Last response",
      error: null,
    });

    const turn2 = makePayload("idle", { updatedAt: "2026-01-01T00:06:00.000Z" });
    delete turn2.lastSettledTurnId;
    legacy.forward(turn2, { type: "turn_completed", provider: "codex" });
    expect(await buffer.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      notificationKey: "remote:2026-01-01T00:06:00.000Z",
    });
  } finally {
    controller.abort();
    buffer.dispose();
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
      notificationKey: "t-cancel",
      turnId: "t-cancel",
    });
    expect(observation.isCanceled?.("t-cancel")).toBe(true);
  } finally {
    await observation.close();
  }
});

test("older remote daemon COMPAT preserves stream turnId for report attribution alongside remote:<updatedAt> dedup key", async () => {
  const host = new Host();
  const legacyInitial = makePayload("running");
  delete legacyInitial.lastSettledTurnId;
  host.initialSnapshot = legacyInitial;
  const tracker = createReportTracker({ remote: true });
  const controller = new AbortController();
  const observation = await openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord(),
    signal: controller.signal,
    reportTracker: tracker,
  });
  try {
    host.handler!(null, { type: "turn_started", provider: "codex", turnId: "stream-turn-1" });
    tracker.markReported();
    // Idle upsert arrives without lastSettledTurnId (legacy daemon) before turn_completed.
    host.emit("idle", undefined, {
      updatedAt: "2026-01-01T00:07:00.000Z",
      lastSettledTurnId: undefined,
    });
    expect((await observation.next()).kind).toBe("activity");
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      notificationKey: "remote:2026-01-01T00:07:00.000Z",
      turnId: "stream-turn-1",
      reportedToCaller: true,
    });
  } finally {
    await observation.close();
  }
});

test("live activity arriving while readSnapshot is in flight records once and flushes after the initial frame", async () => {
  const host = new Host();
  host.snapshotGate = Promise.withResolvers<AgentSnapshotPayload | null>();
  const tracker = createReportTracker({ remote: true });
  const controller = new AbortController();
  const opening = openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord(),
    signal: controller.signal,
    reportTracker: tracker,
  });
  await vi.waitFor(() => expect(host.handler).toBeDefined());

  // Deliver turn_started, direct report, and turn_completed while readSnapshot is still pending.
  host.handler!(null, { type: "turn_started", provider: "codex", turnId: "t-inflight" });
  tracker.markReported();
  host.emit(
    "idle",
    { type: "turn_completed", provider: "codex", turnId: "t-inflight" },
    { lastSettledTurnId: "t-inflight" },
  );

  host.snapshotGate.resolve(makePayload("running", { lastSettledTurnId: "t-prev" }));
  const observation = await opening;
  try {
    expect((await observation.next()).kind).toBe("activity"); // initial running snapshot
    expect((await observation.next()).kind).toBe("activity"); // live turn_started
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "t-inflight",
      reportedToCaller: true,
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
