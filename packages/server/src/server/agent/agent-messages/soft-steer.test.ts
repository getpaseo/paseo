import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDaemonDatabase } from "../../database/index.js";
import { AgentTurnBusyError, AgentTurnChangedError } from "../agent-prompt.js";
import {
  agentMessageQueueSchema,
  computeSteerEligibleAt,
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
  createSqliteAgentMessageQueueStore,
  DEFAULT_MAX_QUEUE_WAIT_MS,
  evaluateAgentQueueReadiness,
  parseNosteerUntil,
  resolveMaxQueueWaitMs,
} from "./index.js";
import { toQueuedAgentMessagePayload } from "../../session/agent-queue-source.js";

function createHarness(
  options: {
    startMs?: number;
    running?: boolean;
    canSteer?: boolean;
    isCompacting?: boolean;
    pendingPermissionsCount?: number;
    labelsByAgent?: Record<string, Record<string, string>>;
    busyOnce?: boolean;
    turnChangedOnce?: boolean;
  } = {},
) {
  let nowMs = options.startMs ?? Date.parse("2026-12-10T12:00:00.000Z");
  let running = options.running ?? true;
  let canSteer = options.canSteer ?? true;
  let isCompacting = options.isCompacting ?? false;
  let pendingPermissionsCount = options.pendingPermissionsCount ?? 0;
  let busyRemaining = options.busyOnce ? 1 : 0;
  let turnChangedRemaining = options.turnChangedOnce ? 1 : 0;
  const labelsByAgent = new Map<string, Record<string, string>>(
    Object.entries(options.labelsByAgent ?? {}),
  );
  const timers: Array<{ at: number; delayMs: number; callback: () => void; canceled: boolean }> =
    [];
  const stateListeners = new Set<(recipientId: string) => void>();
  const dispatches: Array<{
    messageIds: readonly string[];
    activeTurnBehavior: "steer" | "interrupt";
    idleOnly: boolean;
    steerOnly: boolean;
    replaceRunning: boolean;
    clearPendingPermissions: boolean;
  }> = [];
  const errors: unknown[] = [];

  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    now: () => nowMs,
    schedule: (delayMs, callback) => {
      const entry = { at: nowMs + delayMs, delayMs, callback, canceled: false };
      timers.push(entry);
      return () => {
        entry.canceled = true;
      };
    },
    isRunning: () => running,
    canSteer: () => canSteer,
    isCompacting: () => isCompacting,
    pendingPermissionsCount: () => pendingPermissionsCount,
    hasPendingPermission: () => pendingPermissionsCount > 0,
    getAgentLabels: (agentId) => labelsByAgent.get(agentId),
    subscribe: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    dispatch: async (request) => {
      if (busyRemaining > 0) {
        busyRemaining -= 1;
        throw new AgentTurnBusyError("Turn busy");
      }
      if (turnChangedRemaining > 0) {
        turnChangedRemaining -= 1;
        running = false;
        throw new AgentTurnChangedError("Turn ended before soft steer");
      }
      if (!request.admit()) throw new Error("Not admitted");
      dispatches.push({
        messageIds: [...request.messageIds],
        activeTurnBehavior: request.activeTurnBehavior,
        idleOnly: request.idleOnly,
        steerOnly: request.steerOnly,
        replaceRunning: request.replaceRunning,
        clearPendingPermissions: request.clearPendingPermissions,
      });
      return request.idleOnly ? "turn_started" : "steered";
    },
    onError: (err) => errors.push(err),
  });

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  async function advance(ms: number): Promise<void> {
    const target = nowMs + ms;
    for (;;) {
      const next = timers
        .filter((timer) => !timer.canceled && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.canceled = true;
      nowMs = next.at;
      next.callback();
      await flushMicrotasks();
    }
    nowMs = target;
    await flushMicrotasks();
  }

  function emitState(recipientId = "lead"): void {
    for (const listener of stateListeners) listener(recipientId);
  }

  return {
    delivery,
    dispatches,
    errors,
    timers,
    advance,
    flushMicrotasks,
    setRunning(value: boolean) {
      running = value;
      emitState();
    },
    setCanSteer(value: boolean) {
      canSteer = value;
      emitState();
    },
    setCompacting(value: boolean) {
      isCompacting = value;
      emitState();
    },
    setPendingPermissionsCount(value: number) {
      pendingPermissionsCount = value;
      emitState();
    },
    setLabels(agentId: string, labels: Record<string, string>) {
      labelsByAgent.set(agentId, labels);
      emitState();
    },
  };
}

describe("soft-steer policy helpers", () => {
  test("resolves class defaults including Class 3 (600s) and honors maxQueueWaitMs overrides", () => {
    expect(DEFAULT_MAX_QUEUE_WAIT_MS).toEqual({
      0: 0,
      1: 120_000,
      2: 240_000,
      3: 600_000,
    });
    expect(resolveMaxQueueWaitMs({ deliveryClass: 0 })).toBe(0);
    expect(resolveMaxQueueWaitMs({ deliveryClass: 1 })).toBe(120_000);
    expect(resolveMaxQueueWaitMs({ deliveryClass: 2 })).toBe(240_000);
    expect(resolveMaxQueueWaitMs({ deliveryClass: 3 })).toBe(600_000);
    expect(resolveMaxQueueWaitMs({ deliveryClass: 3, maxQueueWaitMs: 0 })).toBe(0);
    expect(resolveMaxQueueWaitMs({ deliveryClass: 3, maxQueueWaitMs: 300_000 })).toBe(300_000);
    expect(resolveMaxQueueWaitMs({ deliveryClass: 3, maxQueueWaitMs: null })).toBeNull();
    expect(resolveMaxQueueWaitMs({ deliveryClass: 1, maxQueueWaitMs: null })).toBeNull();
    expect(resolveMaxQueueWaitMs({ deliveryClass: 2, maxQueueWaitMs: 300_000 })).toBe(300_000);
    expect(resolveMaxQueueWaitMs({ maxQueueWaitMs: null })).toBeNull();
    expect(resolveMaxQueueWaitMs({})).toBeUndefined();
    // Class 0 immediate steer stays local-only: paired cross-host peers floor at Class 1 (120s).
    expect(resolveMaxQueueWaitMs({ deliveryClass: 0, hasRemoteServerId: true })).toBe(120_000);
    expect(resolveMaxQueueWaitMs({ maxQueueWaitMs: 0, hasRemoteServerId: true })).toBe(120_000);
    expect(
      resolveMaxQueueWaitMs({ deliveryClass: 3, maxQueueWaitMs: 45_000, hasRemoteServerId: true }),
    ).toBe(120_000);
    expect(
      resolveMaxQueueWaitMs({ deliveryClass: 3, maxQueueWaitMs: 300_000, hasRemoteServerId: true }),
    ).toBe(300_000);
    expect(
      resolveMaxQueueWaitMs({ deliveryClass: 0, maxQueueWaitMs: null, hasRemoteServerId: true }),
    ).toBeNull();
  });

  test("computes steerEligibleAt for eligible local and paired-host classes (defaulting omitted class to 600s)", () => {
    const enqueuedAt = "2026-12-10T12:00:00.000Z";
    expect(computeSteerEligibleAt({ enqueuedAt, deliveryClass: 1, hasSource: true })).toBe(
      "2026-12-10T12:02:00.000Z",
    );
    expect(
      computeSteerEligibleAt({
        enqueuedAt,
        deliveryClass: 2,
        maxQueueWaitMs: 300_000,
        hasSource: true,
      }),
    ).toBe("2026-12-10T12:05:00.000Z");
    expect(computeSteerEligibleAt({ enqueuedAt, deliveryClass: 3, hasSource: true })).toBe(
      "2026-12-10T12:10:00.000Z",
    );
    expect(
      computeSteerEligibleAt({
        enqueuedAt,
        deliveryClass: 3,
        maxQueueWaitMs: 90_000,
        hasSource: true,
      }),
    ).toBe("2026-12-10T12:01:30.000Z");
    expect(computeSteerEligibleAt({ enqueuedAt, hasSource: true })).toBe(
      "2026-12-10T12:10:00.000Z",
    );
    expect(
      computeSteerEligibleAt({
        enqueuedAt,
        deliveryClass: 0,
        hasSource: true,
        hasRemoteServerId: true,
      }),
    ).toBe("2026-12-10T12:02:00.000Z");
    expect(
      computeSteerEligibleAt({
        enqueuedAt,
        maxQueueWaitMs: 30_000,
        hasSource: true,
        hasRemoteServerId: true,
      }),
    ).toBe("2026-12-10T12:02:00.000Z");
    expect(
      computeSteerEligibleAt({
        enqueuedAt,
        deliveryClass: 3,
        maxQueueWaitMs: null,
        hasSource: true,
      }),
    ).toBeNull();
    expect(
      computeSteerEligibleAt({ enqueuedAt, maxQueueWaitMs: null, hasSource: true }),
    ).toBeNull();
    expect(computeSteerEligibleAt({ enqueuedAt, deliveryClass: 0, hasSource: false })).toBeNull();
    expect(computeSteerEligibleAt({ enqueuedAt, hasSource: false })).toBeNull();
    expect(
      computeSteerEligibleAt({ enqueuedAt, maxQueueWaitMs: Number.NaN, hasSource: true }),
    ).toBeNull();
    expect(
      computeSteerEligibleAt({
        enqueuedAt,
        maxQueueWaitMs: Number.POSITIVE_INFINITY,
        hasSource: true,
      }),
    ).toBeNull();
    expect(
      computeSteerEligibleAt({
        enqueuedAt,
        deliveryClass: 2,
        hasSource: true,
        isChangeRequestUpdate: true,
      }),
    ).toBeNull();
    for (const originTransport of ["cloud", "nats", "holepunch", "github"] as const) {
      expect(
        computeSteerEligibleAt({
          enqueuedAt,
          deliveryClass: 0,
          originTransport,
          hasSource: true,
        }),
      ).toBeNull();
      expect(
        computeSteerEligibleAt({
          enqueuedAt,
          originTransport,
          hasSource: true,
        }),
      ).toBeNull();
    }
  });

  test("parses ade.nosteer_until fail-closed and reports all readiness block reasons", () => {
    const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
    expect(parseNosteerUntil({}, nowMs)).toEqual({ state: "none", raw: null, expiresAtMs: null });
    expect(parseNosteerUntil({ "ade.nosteer_until": "not-a-date" }, nowMs)).toEqual({
      state: "invalid",
      raw: "not-a-date",
      expiresAtMs: null,
    });
    expect(parseNosteerUntil({ "ade.nosteer_until": "block 1" }, nowMs)).toEqual({
      state: "invalid",
      raw: "block 1",
      expiresAtMs: null,
    });
    expect(parseNosteerUntil({ "ade.nosteer_until": "12345" }, nowMs)).toEqual({
      state: "invalid",
      raw: "12345",
      expiresAtMs: null,
    });
    expect(parseNosteerUntil({ "ade.nosteer_until": "2026-12-10T12:05:00.000Z" }, nowMs)).toEqual({
      state: "active",
      raw: "2026-12-10T12:05:00.000Z",
      expiresAtMs: Date.parse("2026-12-10T12:05:00.000Z"),
    });
    expect(parseNosteerUntil({ "ade.nosteer_until": "2026-12-10T11:59:00.000Z" }, nowMs)).toEqual({
      state: "expired",
      raw: "2026-12-10T11:59:00.000Z",
      expiresAtMs: Date.parse("2026-12-10T11:59:00.000Z"),
    });

    const base = {
      isRunning: true,
      isCompacting: false,
      canSteer: true,
      pendingPermissionsCount: 0,
      turnStartedAt: "2026-12-10T11:58:00.000Z",
      nowMs,
    };
    const ready = evaluateAgentQueueReadiness(base).readiness;
    expect(ready.steerBlockedReason).toBeNull();
    expect(ready.turnStartedAt).toBe("2026-12-10T11:58:00.000Z");
    const idle = evaluateAgentQueueReadiness({ ...base, isRunning: false }).readiness;
    expect(idle.steerBlockedReason).toBe("idle");
    expect(idle.turnStartedAt).toBeNull();
    expect(
      evaluateAgentQueueReadiness({ ...base, canSteer: false }).readiness.steerBlockedReason,
    ).toBe("no_native_steer");
    expect(
      evaluateAgentQueueReadiness({ ...base, isCompacting: true }).readiness.steerBlockedReason,
    ).toBe("compacting");
    expect(
      evaluateAgentQueueReadiness({ ...base, pendingPermissionsCount: 1 }).readiness
        .steerBlockedReason,
    ).toBe("pending_permission");
    expect(
      evaluateAgentQueueReadiness({
        ...base,
        labels: { "ade.kind": "external-review" },
      }).readiness.steerBlockedReason,
    ).toBe("external_review");
    expect(
      evaluateAgentQueueReadiness({
        ...base,
        labels: { "ade.nosteer_until": "garbage" },
      }).readiness.steerBlockedReason,
    ).toBe("invalid_nosteer_until");
    expect(
      evaluateAgentQueueReadiness({
        ...base,
        labels: { "ade.nosteer_until": "2026-12-10T12:10:00.000Z" },
      }).readiness.steerBlockedReason,
    ).toBe("nosteer_until");
  });
});

describe("4-class cooperative tool-boundary soft-steer scheduler", () => {
  test("Class 0 soft-steers immediately with replaceRunning=false and clearPendingPermissions=false", async () => {
    const h = createHarness({ running: true, canSteer: true });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "ctrl-1",
      source: { kind: "agent-message", agentId: "worker-1" },
      text: "HOLD: retract artifact",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await h.flushMicrotasks();

    expect(h.dispatches).toEqual([
      {
        messageIds: ["ctrl-1"],
        activeTurnBehavior: "steer",
        idleOnly: false,
        steerOnly: true,
        replaceRunning: false,
        clearPendingPermissions: false,
      },
    ]);
    await h.delivery.close();
  });

  test("Class 1 promotes at 120s, Class 2 coalesces at 240s, Class 3 and omitted-class promote at 600s, while maxQueueWaitMs=null and human items stay queued until idle", async () => {
    const h = createHarness({ running: true, canSteer: true });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "human-1",
      text: "Human follow-up",
      activeTurnBehavior: "queue",
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "optout-inf",
      source: { kind: "agent-message", agentId: "worker-optout" },
      text: "explicitly queue-only",
      activeTurnBehavior: "queue",
      deliveryClass: 3,
      maxQueueWaitMs: null,
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "ack-3",
      source: { kind: "agent-message", agentId: "worker-ack" },
      text: "ack",
      activeTurnBehavior: "queue",
      deliveryClass: 3,
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "default-peer",
      source: { kind: "agent-message", agentId: "worker-default", serverId: "srv_paired" },
      text: "cross-host update without explicit deliveryClass",
      activeTurnBehavior: "queue",
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "done-2a",
      source: { kind: "agent-message", agentId: "worker-a" },
      text: "done: slice A",
      activeTurnBehavior: "queue",
      deliveryClass: 2,
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "done-2b",
      source: { kind: "agent-message", agentId: "worker-b" },
      text: "done: slice B",
      activeTurnBehavior: "queue",
      deliveryClass: 2,
    });

    await h.advance(119_000);
    expect(h.dispatches).toEqual([]);

    // Enqueue a Class 1 blocker at t=119s; at t=239s (120s later) Class 1 ages while Class 2 is at 239s (<240s).
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "blocked-1",
      source: { kind: "agent-message", agentId: "worker-c" },
      text: "BLOCKED: need schema decision",
      activeTurnBehavior: "queue",
      deliveryClass: 1,
    });
    await h.advance(120_000);
    expect(h.dispatches).toEqual([
      {
        messageIds: ["blocked-1"],
        activeTurnBehavior: "steer",
        idleOnly: false,
        steerOnly: true,
        replaceRunning: false,
        clearPendingPermissions: false,
      },
    ]);

    // 1 second later (t=240s), both Class 2 items age together and coalesce into ONE boundary batch.
    await h.advance(1000);
    expect(h.dispatches).toHaveLength(2);
    expect(h.dispatches[1]).toEqual({
      messageIds: ["done-2a", "done-2b"],
      activeTurnBehavior: "steer",
      idleOnly: false,
      steerOnly: true,
      replaceRunning: false,
      clearPendingPermissions: false,
    });

    // At t=599s (<600s), Class 3 and omitted-class peer messages have NOT promoted yet.
    await h.advance(359_000);
    expect(h.dispatches).toHaveLength(2);

    // At t=600s (10 min), Class 3 and omitted-class paired-host messages coalesce and soft-steer together.
    await h.advance(1000);
    expect(h.dispatches).toHaveLength(3);
    expect(h.dispatches[2]).toEqual({
      messageIds: ["ack-3", "default-peer"],
      activeTurnBehavior: "steer",
      idleOnly: false,
      steerOnly: true,
      replaceRunning: false,
      clearPendingPermissions: false,
    });

    // Human prompt and maxQueueWaitMs=null never soft-steer even after an hour; they wait for idle.
    await h.advance(3_600_000);
    expect(h.dispatches).toHaveLength(3);
    const remaining = await h.delivery.list("lead");
    expect(remaining.items.map((item) => item.id)).toEqual(["human-1", "optout-inf"]);

    // Passive drain on idle delivers remaining items in FIFO order.
    h.setRunning(false);
    await h.flushMicrotasks();
    expect(h.dispatches).toHaveLength(4);
    expect(h.dispatches[3]).toMatchObject({
      messageIds: ["human-1", "optout-inf"],
      idleOnly: true,
    });
    await h.delivery.close();
  });

  test("paired-daemon cross-host peer messages cap at Class 1 (120s floor, Class 0 stays local-only) while cloud/nats/holepunch/github remain queue-only", async () => {
    const h = createHarness({
      running: true,
      canSteer: true,
      // Local agent with the same ID as a remote sender must not falsely block the remote sender.
      labelsByAgent: { "shared-id": { "ade.kind": "external-review" } },
    });

    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "remote-c0",
      source: { kind: "agent-message", agentId: "shared-id", serverId: "srv_peer_host" },
      text: "Cross-host Class 0 capped at 120s",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "remote-c1",
      source: { kind: "agent-message", agentId: "w-remote", serverId: "srv_peer_host" },
      text: "Cross-host Class 1",
      activeTurnBehavior: "queue",
      deliveryClass: 1,
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "remote-c3",
      source: { kind: "agent-message", agentId: "w-remote", serverId: "srv_peer_host" },
      text: "Cross-host Class 3",
      activeTurnBehavior: "queue",
      deliveryClass: 3,
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "remote-c3-floor",
      source: { kind: "agent-message", agentId: "w-remote", serverId: "srv_peer_host" },
      text: "Cross-host Class 3 overridden to 45s (floored at 120s)",
      activeTurnBehavior: "queue",
      deliveryClass: 3,
      maxQueueWaitMs: 45_000,
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "remote-c3-300s",
      source: { kind: "agent-message", agentId: "w-remote", serverId: "srv_peer_host" },
      text: "Cross-host Class 3 overridden to 300s",
      activeTurnBehavior: "queue",
      deliveryClass: 3,
      maxQueueWaitMs: 300_000,
    });
    for (const transport of ["cloud", "nats", "holepunch", "github"] as const) {
      await h.delivery.enqueue({
        recipientId: "lead",
        messageId: `remote-${transport}`,
        source: { kind: "agent-message", agentId: "w-remote", serverId: "srv_peer_host" },
        text: `Cross-host over ${transport}`,
        activeTurnBehavior: "queue",
        deliveryClass: 0,
        originTransport: transport,
      });
    }

    // Class 0 and <120s overrides never steer immediately or before 120s for cross-host peers.
    await h.flushMicrotasks();
    expect(h.dispatches).toEqual([]);
    await h.advance(119_000);
    expect(h.dispatches).toEqual([]);

    // At t=120s, remote-c0, remote-c1, and remote-c3-floor coalesce at the Class 1 floor.
    await h.advance(1000);
    expect(h.dispatches).toHaveLength(1);
    expect(h.dispatches[0]).toEqual({
      messageIds: ["remote-c0", "remote-c1", "remote-c3-floor"],
      activeTurnBehavior: "steer",
      idleOnly: false,
      steerOnly: true,
      replaceRunning: false,
      clearPendingPermissions: false,
    });

    // At t=300s, explicit >120s override promotes.
    await h.advance(180_000);
    expect(h.dispatches).toHaveLength(2);
    expect(h.dispatches[1]).toMatchObject({
      messageIds: ["remote-c3-300s"],
      steerOnly: true,
      replaceRunning: false,
    });

    // At t=600s, Class 3 promotes.
    await h.advance(300_000);
    expect(h.dispatches).toHaveLength(3);
    expect(h.dispatches[2]).toMatchObject({
      messageIds: ["remote-c3"],
      steerOnly: true,
      replaceRunning: false,
    });

    // Non-local transports stay strictly queue-only even after an hour.
    await h.advance(3_600_000);
    expect(h.dispatches).toHaveLength(3);
    expect((await h.delivery.list("lead")).items.map((item) => item.id)).toEqual([
      "remote-cloud",
      "remote-nats",
      "remote-holepunch",
      "remote-github",
    ]);
    await h.delivery.close();
  });

  test("honors compaction, pending permissions, ade.nosteer_until, external-review, non-local transports, and no native steer", async () => {
    // 1) Compaction blocks soft-steer until compaction clears.
    const hCompact = createHarness({ running: true, canSteer: true, isCompacting: true });
    await hCompact.delivery.enqueue({
      recipientId: "lead",
      messageId: "c1",
      source: { kind: "agent-message", agentId: "w1" },
      text: "BLOCKED",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await hCompact.advance(60_000);
    expect(hCompact.dispatches).toEqual([]);
    hCompact.setCompacting(false);
    await hCompact.flushMicrotasks();
    expect(hCompact.dispatches).toHaveLength(1);
    expect(hCompact.dispatches[0]).toMatchObject({
      messageIds: ["c1"],
      replaceRunning: false,
    });
    await hCompact.delivery.close();

    // 2) Pending permissions block soft-steer until cleared.
    const hPerm = createHarness({ running: true, canSteer: true, pendingPermissionsCount: 1 });
    await hPerm.delivery.enqueue({
      recipientId: "lead",
      messageId: "p1",
      source: { kind: "agent-message", agentId: "w1" },
      text: "BLOCKED",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await hPerm.advance(60_000);
    expect(hPerm.dispatches).toEqual([]);
    hPerm.setPendingPermissionsCount(0);
    await hPerm.flushMicrotasks();
    expect(hPerm.dispatches).toHaveLength(1);
    await hPerm.delivery.close();

    // 3) ade.nosteer_until blocks until expiry, then wakes automatically.
    const hLease = createHarness({
      startMs: Date.parse("2026-12-10T12:00:00.000Z"),
      running: true,
      canSteer: true,
      labelsByAgent: { lead: { "ade.nosteer_until": "2026-12-10T12:01:00.000Z" } },
    });
    await hLease.delivery.enqueue({
      recipientId: "lead",
      messageId: "l1",
      source: { kind: "agent-message", agentId: "w1" },
      text: "HOLD",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await hLease.advance(59_000);
    expect(hLease.dispatches).toEqual([]);
    await hLease.advance(1000);
    expect(hLease.dispatches).toHaveLength(1);
    await hLease.delivery.close();

    // 4) Unparseable ade.nosteer_until fails closed.
    const hInvalidLease = createHarness({
      running: true,
      canSteer: true,
      labelsByAgent: { lead: { "ade.nosteer_until": "invalid-ts" } },
    });
    await hInvalidLease.delivery.enqueue({
      recipientId: "lead",
      messageId: "inv1",
      source: { kind: "agent-message", agentId: "w1" },
      text: "HOLD",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await hInvalidLease.advance(300_000);
    expect(hInvalidLease.dispatches).toEqual([]);
    await hInvalidLease.delivery.close();

    // 5) external-review sender or recipient, non-local originTransport, change-request-update, and canSteer=false never soft-steer.
    const hExcluded = createHarness({
      running: true,
      canSteer: true,
      labelsByAgent: { "ext-reviewer": { "ade.kind": "external-review" } },
    });
    await hExcluded.delivery.enqueue({
      recipientId: "lead",
      messageId: "from-ext",
      source: { kind: "agent-message", agentId: "ext-reviewer" },
      text: "Review note",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await hExcluded.delivery.enqueue({
      recipientId: "lead",
      messageId: "from-nats",
      source: { kind: "agent-message", agentId: "w1" },
      text: "NATS control",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
      originTransport: "nats",
    });
    await hExcluded.delivery.enqueue({
      recipientId: "lead",
      messageId: "from-cr",
      source: { kind: "change-request-update", url: "https://github.com/org/repo/pull/1" },
      text: "CI failed",
      activeTurnBehavior: "queue",
      deliveryClass: 2,
    });
    await hExcluded.advance(3_600_000);
    expect(hExcluded.dispatches).toEqual([]);
    await hExcluded.delivery.close();

    const hNoSteer = createHarness({ running: true, canSteer: false });
    await hNoSteer.delivery.enqueue({
      recipientId: "lead",
      messageId: "ag-1",
      source: { kind: "agent-message", agentId: "w1" },
      text: "Antigravity waits",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await hNoSteer.advance(600_000);
    expect(hNoSteer.dispatches).toEqual([]);
    hNoSteer.setRunning(false);
    await hNoSteer.flushMicrotasks();
    expect(hNoSteer.dispatches).toHaveLength(1);
    expect(hNoSteer.dispatches[0]).toMatchObject({ messageIds: ["ag-1"], idleOnly: true });
    await hNoSteer.delivery.close();
  });

  test("AgentTurnBusyError on soft-steer backs off cleanly without holding or spinning", async () => {
    const h = createHarness({ running: true, canSteer: true, busyOnce: true });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "busy-1",
      source: { kind: "agent-message", agentId: "w1" },
      text: "BLOCKED",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await h.flushMicrotasks();
    expect(h.dispatches).toEqual([]);
    expect((await h.delivery.list("lead")).held).toBe(false);

    // Does not spin before the 5s busy retry cooldown.
    await h.advance(4000);
    expect(h.dispatches).toEqual([]);

    // Retries cleanly after cooldown and succeeds.
    await h.advance(1000);
    expect(h.dispatches).toHaveLength(1);
    expect(h.dispatches[0]).toMatchObject({ messageIds: ["busy-1"], replaceRunning: false });
    await h.delivery.close();
  });

  test("toQueuedAgentMessagePayload surfaces deliveryClass, maxQueueWaitMs, steerEligibleAt, and originTransport", () => {
    const payload = toQueuedAgentMessagePayload({
      id: "m1",
      recipientId: "lead",
      seq: 1,
      enqueuedAt: "2026-12-10T12:00:00.000Z",
      text: "BLOCKED",
      attachments: [],
      source: { kind: "agent-message", agentId: "w1" },
      deliveryClass: 1,
      maxQueueWaitMs: 120_000,
      originTransport: "local",
      unarchive: false,
      clearPendingPermissions: false,
      urgency: null,
      held: false,
      state: "queued",
    });

    expect(payload).toMatchObject({
      deliveryClass: 1,
      maxQueueWaitMs: 120_000,
      steerEligibleAt: "2026-12-10T12:02:00.000Z",
      originTransport: "local",
    });

    // Paired-host peer messages without explicit deliveryClass surface default 600s steerEligibleAt.
    expect(
      toQueuedAgentMessagePayload({
        id: "m-remote",
        recipientId: "lead",
        seq: 3,
        enqueuedAt: "2026-12-10T12:00:00.000Z",
        text: "remote update",
        attachments: [],
        source: { kind: "agent-message", agentId: "w1", serverId: "srv_remote" },
        unarchive: false,
        clearPendingPermissions: false,
        urgency: null,
        held: false,
        state: "queued",
      }).steerEligibleAt,
    ).toBe("2026-12-10T12:10:00.000Z");

    // Plain human prompts without policy metadata keep steerEligibleAt omitted.
    expect(
      toQueuedAgentMessagePayload({
        id: "m-human",
        recipientId: "lead",
        seq: 4,
        enqueuedAt: "2026-12-10T12:00:00.000Z",
        text: "human follow-up",
        attachments: [],
        source: null,
        unarchive: true,
        clearPendingPermissions: false,
        urgency: null,
        held: false,
        state: "queued",
      }),
    ).not.toHaveProperty("steerEligibleAt");

    // Urgent queued items use the urgent release path, not the cooperative 600s timer.
    expect(
      toQueuedAgentMessagePayload({
        id: "m-urgent",
        recipientId: "lead",
        seq: 5,
        enqueuedAt: "2026-12-10T12:00:00.000Z",
        text: "Worker finished",
        attachments: [],
        source: { kind: "agent-notification", agentId: "w1", event: "finished" },
        unarchive: false,
        clearPendingPermissions: false,
        urgency: "steer",
        held: false,
        state: "queued",
      }),
    ).not.toHaveProperty("steerEligibleAt");

    // Non-local originTransport without explicit deliveryClass/maxQueueWaitMs reports steerEligibleAt: null.
    expect(
      toQueuedAgentMessagePayload({
        id: "m-cloud-default",
        recipientId: "lead",
        seq: 6,
        enqueuedAt: "2026-12-10T12:00:00.000Z",
        text: "Cloud notification",
        attachments: [],
        source: { kind: "agent-message", agentId: "w1" },
        originTransport: "cloud",
        unarchive: false,
        clearPendingPermissions: false,
        urgency: null,
        held: false,
        state: "queued",
      }).steerEligibleAt,
    ).toBeNull();

    // Held or sessionMode items report steerEligibleAt: null.
    expect(
      toQueuedAgentMessagePayload({
        id: "m2",
        recipientId: "lead",
        seq: 2,
        enqueuedAt: "2026-12-10T12:00:00.000Z",
        text: "plan mode",
        attachments: [],
        source: { kind: "agent-message", agentId: "w1" },
        sessionMode: "plan",
        deliveryClass: 0,
        maxQueueWaitMs: 0,
        originTransport: "local",
        unarchive: false,
        clearPendingPermissions: false,
        urgency: null,
        held: false,
        state: "queued",
      }).steerEligibleAt,
    ).toBeNull();
  });

  test("SQLite persistence preserves maxQueueWaitMs=null opt-out separately from omitted default 600s across restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-soft-steer-sqlite-"));
    const dbPath = path.join(dir, "daemon.db");
    const db = openDaemonDatabase({ path: dbPath, modules: [agentMessageQueueSchema] });
    try {
      const store = createSqliteAgentMessageQueueStore(db);
      const t0 = Date.parse("2026-12-10T12:00:00.000Z");
      const first = createAgentMessageDelivery({
        store,
        now: () => t0,
        schedule: () => () => {},
        isRunning: () => true,
        canSteer: () => true,
        dispatch: async () => "steered",
        onError: () => {},
      });
      await first.enqueue({
        recipientId: "lead",
        messageId: "sqlite-optout",
        source: { kind: "agent-message", agentId: "w1", serverId: "srv_remote" },
        text: "Never soft-steer",
        activeTurnBehavior: "queue",
        deliveryClass: 3,
        maxQueueWaitMs: null,
      });
      await first.enqueue({
        recipientId: "lead",
        messageId: "sqlite-default",
        source: { kind: "agent-message", agentId: "w1", serverId: "srv_remote" },
        text: "Default 10m soft-steer",
        activeTurnBehavior: "queue",
      });
      await first.close();

      let nowMs = t0;
      const timers: Array<{ at: number; callback: () => void; canceled: boolean }> = [];
      const dispatches: string[][] = [];
      const restarted = createAgentMessageDelivery({
        store,
        now: () => nowMs,
        schedule: (delayMs, callback) => {
          const entry = { at: nowMs + delayMs, callback, canceled: false };
          timers.push(entry);
          return () => {
            entry.canceled = true;
          };
        },
        isRunning: () => true,
        canSteer: () => true,
        dispatch: async (req) => {
          req.admit();
          dispatches.push([...req.messageIds]);
          return "steered";
        },
        onError: () => {},
      });
      await restarted.start();
      for (let i = 0; i < 4; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const target = t0 + 3_600_000;
      for (;;) {
        const next = timers
          .filter((timer) => !timer.canceled && timer.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        next.canceled = true;
        nowMs = next.at;
        next.callback();
        for (let i = 0; i < 4; i += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      expect(dispatches).toEqual([["sqlite-default"]]);
      const remaining = await restarted.list("lead");
      expect(remaining.items.map((item) => ({ id: item.id, wait: item.maxQueueWaitMs }))).toEqual([
        { id: "sqlite-optout", wait: null },
      ]);
      await restarted.close();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("explicit activeTurnBehavior steer with soft-steer policy never sweeps Class 3/non-local items or overtakes on turn end", async () => {
    const h = createHarness({ running: true, canSteer: true });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "ack-3",
      source: { kind: "agent-message", agentId: "w1" },
      text: "ack",
      activeTurnBehavior: "queue",
      deliveryClass: 3,
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "nats-0",
      source: { kind: "agent-message", agentId: "w2" },
      text: "nats",
      activeTurnBehavior: "steer",
      originTransport: "nats",
    });
    await h.delivery.enqueue({
      recipientId: "lead",
      messageId: "ctrl-0",
      source: { kind: "agent-message", agentId: "w3" },
      text: "HOLD",
      activeTurnBehavior: "steer",
      deliveryClass: 0,
    });
    await h.flushMicrotasks();

    // Only ctrl-0 soft-steers; ack-3 and nats-0 are never swept into the running turn.
    expect(h.dispatches).toEqual([
      {
        messageIds: ["ctrl-0"],
        activeTurnBehavior: "steer",
        idleOnly: false,
        steerOnly: true,
        replaceRunning: false,
        clearPendingPermissions: false,
      },
    ]);
    expect((await h.delivery.list("lead")).items.map((item) => item.id)).toEqual([
      "ack-3",
      "nats-0",
    ]);
    await h.delivery.close();

    // Turn ending right as soft-steer dispatches hands back and drains strictly FIFO on idle.
    const hRace = createHarness({ running: true, canSteer: true, turnChangedOnce: true });
    await hRace.delivery.enqueue({
      recipientId: "lead",
      messageId: "human-1",
      text: "Human prompt",
      activeTurnBehavior: "queue",
    });
    await hRace.delivery.enqueue({
      recipientId: "lead",
      messageId: "ctrl-race",
      source: { kind: "agent-message", agentId: "w1" },
      text: "HOLD",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await hRace.advance(2000);
    expect(hRace.dispatches).toHaveLength(1);
    expect(hRace.dispatches[0]).toMatchObject({
      messageIds: ["human-1", "ctrl-race"],
      idleOnly: true,
      steerOnly: false,
    });
    await hRace.delivery.close();
  });

  test("respects sessionMode boundaries, clamps >24.8d nosteer timers, and persists external-review sender exclusion", async () => {
    const hMode = createHarness({ running: true, canSteer: true });
    await hMode.delivery.enqueue({
      recipientId: "lead",
      messageId: "plan-1",
      source: { kind: "agent-message", agentId: "w1" },
      text: "switch to plan",
      sessionMode: "plan",
      activeTurnBehavior: "queue",
    });
    await hMode.delivery.enqueue({
      recipientId: "lead",
      messageId: "after-plan",
      source: { kind: "agent-message", agentId: "w2" },
      text: "HOLD",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    await hMode.advance(60_000);
    expect(hMode.dispatches).toEqual([]);
    await hMode.delivery.close();

    // Long future nosteer_until (> 2^31-1 ms) clamps scheduled delay instead of overflowing to 1ms.
    const hFar = createHarness({
      startMs: Date.parse("2026-12-10T12:00:00.000Z"),
      running: true,
      canSteer: true,
      labelsByAgent: { lead: { "ade.nosteer_until": "2099-01-01T00:00:00.000Z" } },
    });
    await hFar.delivery.enqueue({
      recipientId: "lead",
      messageId: "far-1",
      source: { kind: "agent-message", agentId: "w1" },
      text: "HOLD",
      activeTurnBehavior: "queue",
      deliveryClass: 0,
    });
    const maxScheduledDelay = Math.max(...hFar.timers.map((t) => t.delayMs));
    expect(maxScheduledDelay).toBeLessThanOrEqual(2_147_483_647);
    await hFar.delivery.close();

    // External-review sender exclusion persists even if sender labels are later cleared/unloaded.
    const hExt = createHarness({
      running: true,
      canSteer: true,
      labelsByAgent: { "ext-1": { "ade.kind": "external-review" } },
    });
    await hExt.delivery.enqueue({
      recipientId: "lead",
      messageId: "ext-msg",
      source: { kind: "agent-message", agentId: "ext-1" },
      text: "Review comment",
      activeTurnBehavior: "queue",
      deliveryClass: 1,
    });
    hExt.setLabels("ext-1", {});
    await hExt.advance(300_000);
    expect(hExt.dispatches).toEqual([]);
    expect((await hExt.delivery.list("lead")).items[0]?.maxQueueWaitMs).toBeNull();
    await hExt.delivery.close();
  });
});
