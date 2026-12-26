import { afterEach, expect, test, vi } from "vitest";
import { projectTestStoredAgent } from "../../test-utils/agent-projector.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import {
  createHostObservationResolver,
  type HostObservation,
  HostObservationError,
  observeAgent,
  streamEventFrame,
  type ToolHosts,
} from "../../host-operations/index.js";
import type { AgentSubscription } from "../store.js";
import { PERMISSION_NOTICE_GRACE_MS } from "./observation-buffer.js";
import { openSubscriptionObservation } from "./observation-stream.js";

function child(status: "idle" | "running") {
  const snapshot = projectTestStoredAgent({
    id: "child",
    cwd: "/tmp",
    provider: "codex",
    labels: {},
    lastStatus: status,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  });
  return observeAgent(snapshot, 0);
}

class Host implements HostObservation {
  handler?: Parameters<HostObservation["observe"]>[1];
  released = false;
  failure?: (error: unknown) => void;
  async observe(
    _id: string,
    handler: Parameters<HostObservation["observe"]>[1],
    _signal: AbortSignal,
    onError: (error: unknown) => void,
  ) {
    this.handler = handler;
    this.failure = onError;
    return {
      current: child("running"),
      readTurnReply: async () => null,
      release: async () => {
        this.released = true;
      },
    };
  }
  emit(status: "idle" | "running", event: AgentStreamEvent) {
    this.handler!(streamEventFrame(event, () => child(status))!);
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
  expect((await observation.next()).kind).toBe("activity");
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
    expect(await observation.next()).toMatchObject({ kind: "outcome", status: "idle" });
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

test("abort releases the observation while a read is pending", async () => {
  const { host, observation, controller } = await scenario();
  const next = observation.next();
  controller.abort();
  await expect(next).rejects.toThrow();
  await observation.close();
  expect(host.released).toBe(true);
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
