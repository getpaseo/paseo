import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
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
import { PERMISSION_NOTICE_GRACE_MS } from "./observation-buffer.js";
import { openSubscriptionObservation } from "./observation-stream.js";
import { createReportTracker } from "./report-tracker.js";

function makeChildSnapshot(status: "idle" | "running" | "error") {
  return buildStoredAgentPayload(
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
  );
}

class Host implements HostObservation {
  handler?: Parameters<HostObservation["observe"]>[1];
  onStreamEvent?: Parameters<HostObservation["observe"]>[4];
  released = false;
  failure?: (error: unknown) => void;
  baseline = Promise.withResolvers<WaitForFinishResult>();
  private updates = Promise.resolve();
  async wait() {
    return this.baseline.promise;
  }
  async observe(
    _id: string,
    handler: Parameters<HostObservation["observe"]>[1],
    _signal: AbortSignal,
    onError: (error: unknown) => void,
    onStreamEvent?: Parameters<HostObservation["observe"]>[4],
  ) {
    this.handler = handler;
    this.failure = onError;
    this.onStreamEvent = onStreamEvent;
    return async () => {
      this.released = true;
    };
  }
  /** Mirrors production host delivery: invokes onStreamEvent synchronously at arrival, then queues the frame. */
  stream(
    event: AgentStreamEvent,
    options?: {
      status?: "idle" | "running" | "error";
      lastMessage?: string | null;
      delay?: Promise<void>;
    },
  ) {
    if (event.type === "timeline" && event.item.type === "tool_call" && !event.item.agentMessage) {
      this.onStreamEvent?.(event);
      return;
    }
    if (event.type === "turn_started") {
      this.onStreamEvent?.(event);
      this.updates = this.updates.then(() => this.handler!(null, event));
      return;
    }
    const capturedReport =
      event.type === "turn_completed" ||
      event.type === "turn_canceled" ||
      event.type === "turn_failed"
        ? this.onStreamEvent?.(event)
        : undefined;
    const status = options?.status ?? "idle";
    const lastMessage = options?.lastMessage ?? "Last response";
    this.updates = this.updates.then(async () => {
      if (options?.delay) await options.delay;
      this.handler!(makeChildSnapshot(status), event, lastMessage, capturedReport);
      return undefined;
    });
  }
  /** Mirrors an async synthetic agent_state frame that does not originate from agent_stream. */
  publishSynthetic(
    status: "idle" | "running" | "error",
    event: AgentStreamEvent,
    options?: { lastMessage?: string | null; delay?: Promise<void> },
  ) {
    const lastMessage = options?.lastMessage ?? "Last response";
    this.updates = this.updates.then(async () => {
      if (options?.delay) await options.delay;
      this.handler!(makeChildSnapshot(status), event, lastMessage);
      return undefined;
    });
  }
  emit(status: "idle" | "running" | "error", event?: AgentStreamEvent) {
    const capturedReport =
      event &&
      (event.type === "turn_completed" ||
        event.type === "turn_canceled" ||
        event.type === "turn_failed" ||
        event.type === "turn_started" ||
        (event.type === "timeline" && event.item.type === "tool_call" && !event.item.agentMessage))
        ? this.onStreamEvent?.(event)
        : undefined;
    if (event?.type === "timeline" && event.item.type === "tool_call" && !event.item.agentMessage) {
      return;
    }
    this.handler!(makeChildSnapshot(status), event, "Last response", capturedReport);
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
  holdPermissionNotices?: () => boolean,
  recordOverrides?: Partial<AgentSubscription>,
) {
  const host = new Host();
  const controller = new AbortController();
  const observation = await openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord(recordOverrides),
    signal: controller.signal,
    holdPermissionNotices,
  });
  return { host, observation, controller };
}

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
    host.emit("running", { type: "turn_started", provider: "codex" });
    expect((await next).kind).toBe("activity");
    host.emit("idle", { type: "turn_completed", provider: "codex" });
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      lastMessage: "Last response",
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
    host.emit("idle", { type: "turn_completed", provider: "codex" });
    const second = await observation.next();
    expect(second.kind).toBe("permission");
    if (second.kind === "permission") {
      expect(second.snapshot.pendingPermissions[0]?.id).toBe("second");
    }
    expect(await observation.next()).toMatchObject({ kind: "outcome", status: "idle" });
  } finally {
    await observation.close();
  }
});

test("abort releases continuous observation even with a pending initial wait", async () => {
  const { host, observation, controller } = await scenario();
  const next = observation.next();
  controller.abort();
  await expect(next).rejects.toThrow();
  await observation.close();
  expect(host.released).toBe(true);
});

test("late initial permission snapshot cannot resurrect an already resolved request", async () => {
  const { host, observation } = await scenario();
  try {
    const requestEvent = permission("resolved");
    host.emit("running", requestEvent);
    await observation.next();
    host.emit("idle", { type: "permission_resolved", provider: "codex", requestId: "resolved" });
    const final = buildStoredAgentPayload(
      {
        id: "child",
        cwd: "/tmp",
        provider: "codex",
        labels: {},
        lastStatus: "running",
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
      },
      ["codex"],
      (_provider, own) => own ?? {},
    );
    if (requestEvent.type !== "permission_requested") throw new Error("Expected permission");
    final.pendingPermissions = [requestEvent.request];
    host.baseline.resolve({ status: "permission", final, lastMessage: null, error: null });
    await host.baseline.promise;
    await Promise.resolve();
    host.emit("idle", { type: "turn_completed", provider: "codex" });
    expect(await observation.next()).toMatchObject({ kind: "outcome", status: "idle" });
  } finally {
    await observation.close();
  }
});

test("the initial wait that resolves after a turn end does not report that turn again", async () => {
  const { host, observation } = await scenario();
  try {
    host.emit("idle", { type: "turn_completed", provider: "codex" });
    const ended = await observation.next();
    expect(ended).toMatchObject({ kind: "outcome", status: "idle" });
    // The ordinary wait was waiting on the same turn and resolves after it.
    host.baseline.resolve({
      status: "idle",
      final: ended.kind === "outcome" ? ended.final : null,
      lastMessage: "Last response",
      error: null,
    });
    await host.baseline.promise;
    await Promise.resolve();
    let settled = false;
    const next = observation.next().then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    host.emit("idle", { type: "turn_completed", provider: "codex" });
    expect(await next).toMatchObject({ kind: "outcome", status: "idle" });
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
    host.emit("running", { type: "turn_completed", provider: "codex" });
    expect((await observation.next()).kind).toBe("activity");
    host.emit("idle", { type: "turn_completed", provider: "codex" });
    expect(await observation.next()).toMatchObject({ kind: "outcome", status: "idle" });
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
    // Parallel Read + send_agent_prompt: Read finishing after markReported does not clear the mark.
    host.stream(toolEvent("read-1", "Read", "running"));
    host.stream(toolEvent("send-1", "paseo_send_agent_prompt", "running"));
    tracker.markReported();
    host.stream(toolEvent("send-1", "paseo_send_agent_prompt", "completed"));
    host.stream(toolEvent("read-1", "Read", "completed"));
    host.stream({ type: "turn_completed", provider: "codex" });

    // Even if turn 2 starts before the consumer reads turn 1, turn 1 retains reportedToCaller: true.
    host.stream({ type: "turn_started", provider: "codex" });
    expect(await observation.next()).toMatchObject({ kind: "outcome", reportedToCaller: true });
    expect((await observation.next()).kind).toBe("activity");

    // Turn 2 sends a progress update, then runs Bash before finishing: reportedToCaller becomes false.
    host.stream(toolEvent("send-2", "mcp_paseo_send_agent_prompt", "running"));
    tracker.markReported();
    host.stream(toolEvent("send-2", "mcp_paseo_send_agent_prompt", "completed"));
    host.stream(toolEvent("bash-2", "Bash", "running"));
    host.stream(toolEvent("bash-2", "Bash", "completed"));
    host.stream({ type: "turn_completed", provider: "codex" });
    expect(await observation.next()).toMatchObject({ kind: "outcome", reportedToCaller: false });
  } finally {
    await observation.close();
  }
});

test("remote reportTracker resets on Turn 2 after Turn 1 settles via initial wait", async () => {
  const host = new Host();
  const controller = new AbortController();
  const tracker = createReportTracker({ remote: true });
  const observation = await openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord({ targetServerId: "srv_remote" }),
    signal: controller.signal,
    reportTracker: tracker,
  });
  try {
    // Turn 1 reports directly and settles via host.wait() (e.g. after reconnect).
    tracker.markReported();
    host.baseline.resolve({
      status: "idle",
      final: makeChildSnapshot("idle"),
      lastMessage: "Turn 1 reply",
      error: null,
    });
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      reportedToCaller: true,
    });

    // Turn 2 starts and finishes without reporting: must NOT inherit Turn 1's reported flag.
    host.stream({ type: "turn_started", provider: "codex" });
    expect((await observation.next()).kind).toBe("activity");
    host.stream({ type: "turn_completed", provider: "codex" });
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      reportedToCaller: false,
    });
  } finally {
    await observation.close();
  }
});

test("remote reportTracker preserves Turn 2 report when late turn_started arrives after markReported", async () => {
  const host = new Host();
  const controller = new AbortController();
  const tracker = createReportTracker({ remote: true });
  const observation = await openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord({ targetServerId: "srv_remote" }),
    signal: controller.signal,
    reportTracker: tracker,
  });
  try {
    // Turn 1 completes cleanly (sets turnEnded = true).
    host.stream({ type: "turn_completed", provider: "codex" });
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      reportedToCaller: false,
    });

    // Turn 2 sends a report over the send route BEFORE Turn 2's turn_started arrives on the observation stream.
    tracker.markReported();
    host.stream({ type: "turn_started", provider: "codex" });
    expect((await observation.next()).kind).toBe("activity");
    host.stream({ type: "turn_completed", provider: "codex" });
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      reportedToCaller: true,
    });
  } finally {
    await observation.close();
  }
});

test("delayed turn 1 completion does not consume turn 2 direct report while async read is held", async () => {
  const host = new Host();
  const controller = new AbortController();
  const tracker = createReportTracker({ remote: true });
  const releaseTurn1 = Promise.withResolvers<void>();
  const observation = await openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord({ targetServerId: "srv_remote" }),
    signal: controller.signal,
    reportTracker: tracker,
  });
  try {
    // Turn 1 completes without reporting while its async message lookup is still in flight.
    host.stream(
      { type: "turn_completed", provider: "codex", turnId: "turn-1" },
      { lastMessage: "Turn 1 reply", delay: releaseTurn1.promise },
    );

    // While Turn 1's lookup is held, Turn 2 starts, reports directly, and finishes.
    host.stream({ type: "turn_started", provider: "codex", turnId: "turn-2" });
    tracker.markReported();
    host.stream(
      { type: "turn_completed", provider: "codex", turnId: "turn-2" },
      { lastMessage: "Turn 2 reply" },
    );

    releaseTurn1.resolve();

    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "turn-1",
      lastMessage: "Turn 1 reply",
      reportedToCaller: false,
    });
    expect(await observation.next()).toMatchObject({ kind: "activity", turnId: "turn-2" });
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "turn-2",
      lastMessage: "Turn 2 reply",
      reportedToCaller: true,
    });
  } finally {
    await observation.close();
  }
});

test("synthetic agent_state error frame in flight cannot misalign a subsequent completion's report attribution", async () => {
  const host = new Host();
  const controller = new AbortController();
  const tracker = createReportTracker({ remote: false });
  const releaseError = Promise.withResolvers<void>();
  const observation = await openSubscriptionObservation({
    resolver: { use: async (_server, action) => action(host) },
    record: makeRecord({ targetServerId: null }),
    signal: controller.signal,
    reportTracker: tracker,
  });
  try {
    // Synthetic error published without an arrival callback stays in flight while a new turn reports and finishes.
    host.publishSynthetic(
      "error",
      { type: "turn_failed", provider: "codex", error: "Transient crash", turnId: "turn-err" },
      { lastMessage: null, delay: releaseError.promise },
    );
    tracker.markReported();
    host.stream(
      { type: "turn_completed", provider: "codex", turnId: "turn-ok" },
      { lastMessage: "Recovered reply" },
    );

    releaseError.resolve();

    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "error",
      turnId: "turn-err",
      error: "Transient crash",
    });
    expect(await observation.next()).toMatchObject({
      kind: "outcome",
      status: "idle",
      turnId: "turn-ok",
      lastMessage: "Recovered reply",
      reportedToCaller: true,
    });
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
  const { host, observation } = await scenario(() => true);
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
  const { host, observation } = await scenario(() => true);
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
  const { host, observation } = await scenario(() => true);
  try {
    host.emit("running", permission("first"));
    const next = observation.next();
    await vi.advanceTimersByTimeAsync(1_500);
    host.emit("running", { type: "permission_resolved", provider: "codex", requestId: "first" });
    await vi.advanceTimersByTimeAsync(PERMISSION_NOTICE_GRACE_MS);
    expect(await settles(next)).toBe(false);
    host.emit("idle", { type: "turn_completed", provider: "codex" });
    expect(await next).toMatchObject({ kind: "outcome", status: "idle" });
  } finally {
    await observation.close();
  }
});

test("without a permission hook, a permission request is delivered immediately (#12624)", async () => {
  vi.useFakeTimers();
  const { host, observation } = await scenario(() => false);
  try {
    host.emit("running", permission("first"));
    expect((await observation.next()).kind).toBe("permission");
  } finally {
    await observation.close();
  }
});
