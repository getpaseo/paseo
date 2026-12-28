import type { Server as HTTPServer } from "node:http";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import {
  asScheduleService,
  createProviderSnapshotManagerStub,
} from "./test-utils/session-stubs.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    on() {
      return this;
    }

    close() {
      // no-op
    }
  }

  return { MockWebSocketServer };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

import { createTestServerAuth, createTestServerResources } from "./test-utils/session-stubs.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import { SuspendGapDetector } from "../utils/suspend-gap-detector.js";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface SlowRequestLog {
  msg: string;
  requestType?: string;
  durationMs?: number;
  inflightRequests?: number;
  inflightAtStart?: number;
  daemonInflightRequests?: number;
  spannedSuspend?: boolean;
  suspendGapMs?: number;
}

function createSlowRequestHarness(options?: {
  monotonicNow?: () => number;
  suspendGapDetector?: SuspendGapDetector;
}) {
  const logs: SlowRequestLog[] = [];
  const logger = pino(
    { level: "warn" },
    {
      write(line: string) {
        logs.push(JSON.parse(line) as SlowRequestLog);
      },
    },
  );
  const agentManager = {
    subscribe: vi.fn(() => () => {}),
    onStop: () => () => {},
    setQueuedFollowUpHook: vi.fn(),
    releasePendingTurnClaim: vi.fn(),
    setAgentAttentionCallback: vi.fn(),
    getMetricsSnapshot: vi.fn(() => ({
      total: 0,
      byLifecycle: {},
      withActiveForegroundTurn: 0,
      timelineStats: { totalItems: 0, maxItemsPerAgent: 0 },
    })),
  };
  const daemonConfigStore = {
    onApply: vi.fn(() => () => {}),
    onChange: vi.fn(() => () => {}),
  };

  const serverResources = createTestServerResources();
  const server = new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({}),
    logger,
    "srv-test",
    createStub<AgentManager>(agentManager),
    createStub<AgentStorage>({ onRecordChange: () => () => {} }),
    createStub<DownloadTokenStore>({}),
    "/tmp/paseo-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    {
      allowedOrigins: new Set(),
      ...serverResources,
      getBoundTcpAddresses: () => [],
      ...(options?.monotonicNow ? { monotonicNow: options.monotonicNow } : {}),
      ...(options?.suspendGapDetector ? { suspendGapDetector: options.suspendGapDetector } : {}),
    } as never,
    createStub<WorkspaceAutoName>({
      scheduleForWorktree: () => {},
      scheduleForDirectory: () => {},
    }),
    createWorkspaceRuntimeStore(),
    createTestServerAuth({ database: serverResources.database }),
    undefined,
    undefined,
    undefined,
    "1.2.3-test",
    undefined,
    undefined,
    undefined,
    asScheduleService(),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: vi.fn(),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    createProviderSnapshotManagerStub().manager,
  );

  return { server, logs, logger };
}

function attachFakeSession(
  server: VoiceAssistantWebSocketServer,
  logger: pino.Logger,
  handleImpl: () => Promise<void>,
) {
  const ws = { readyState: 1, send: vi.fn(), close: vi.fn(), on: vi.fn(), once: vi.fn() };
  let inflight = 0;
  let peakInflight = 0;
  const session = {
    handleMessage: async () => {
      inflight += 1;
      peakInflight = Math.max(peakInflight, inflight);
      try {
        await handleImpl();
      } finally {
        inflight -= 1;
      }
    },
    getRuntimeMetrics: () => ({
      terminalDirectorySubscriptionCount: 0,
      terminalSubscriptionCount: 0,
      workspaceGitWatchedDirectoryCount: 0,
      workspaceGitWorkspaceRecordCount: 0,
      workspaceGitSubscriptionCount: 0,
      inflightRequests: inflight,
      peakInflightRequests: peakInflight,
    }),
    resetPeakInflight: () => {
      peakInflight = inflight;
    },
    cleanup: vi.fn(),
    delivery: {
      request: async (_src: unknown, _msg: unknown, fn: () => Promise<void>) => fn(),
      protocolFailure: vi.fn(),
      isModern: () => true,
    },
  };
  const connection = {
    clientId: "client-1",
    connectionLogger: logger,
    session,
    sockets: new Set([ws]),
    externalDisconnectCleanupTimeout: null,
    servesHostLink: false,
  };
  const internals = asInternals<{
    sessions: Map<unknown, unknown>;
    dispatchSessionMessage(
      socket: unknown,
      activeConnection: unknown,
      message: { type: "session"; message: { type: string; requestId: string } },
    ): Promise<void>;
  }>(server);
  internals.sessions.set(ws, connection);

  return {
    send(requestId: string, type = "checkout_status_request") {
      return internals.dispatchSessionMessage(ws, connection, {
        type: "session",
        message: { type, requestId },
      });
    },
  };
}

describe("ws_slow_request concurrency and suspend-gap telemetry", () => {
  const servers: VoiceAssistantWebSocketServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    vi.useRealTimers();
  });

  it("logs non-zero inflightRequests, inflightAtStart, and daemonInflightRequests for lone and same-tick coalesced slow requests", async () => {
    let now = 1_000;
    const { server, logs, logger } = createSlowRequestHarness({ monotonicNow: () => now });
    servers.push(server);

    const loneGate = createDeferred();
    const sharedGate = createDeferred();
    let mode: "lone" | "coalesced" = "lone";
    const clientA = attachFakeSession(server, logger, () =>
      mode === "lone" ? loneGate.promise : sharedGate.promise,
    );

    // 1. Lone slow request must log inflightRequests: 1 (not 0 after Session finally decrement).
    const lonePromise = clientA.send("req-lone", "daemon.get_status.request");
    now += 650;
    loneGate.resolve();
    await lonePromise;

    const loneLog = logs.find((entry) => entry.msg === "ws_slow_request");
    expect(loneLog).toMatchObject({
      requestType: "daemon.get_status.request",
      durationMs: 650,
      inflightRequests: 1,
      inflightAtStart: 1,
      daemonInflightRequests: 1,
    });
    expect(loneLog?.spannedSuspend).toBeUndefined();

    // 2. Staggered 4-request coalesced wave resolving on the same tick must report accurate
    // start and peak concurrency instead of 0.
    logs.length = 0;
    mode = "coalesced";
    const p1 = clientA.send("req-1");
    now += 100;
    const p2 = clientA.send("req-2");
    now += 100;
    const p3 = clientA.send("req-3");
    now += 100;
    const p4 = clientA.send("req-4");
    now += 500;
    sharedGate.resolve();
    await Promise.all([p1, p2, p3, p4]);

    const waveLogs = logs.filter((entry) => entry.msg === "ws_slow_request");
    expect(waveLogs).toHaveLength(4);
    expect(waveLogs.map((entry) => entry.inflightAtStart)).toEqual([1, 2, 3, 4]);
    expect(waveLogs.map((entry) => entry.inflightRequests)).toEqual([4, 4, 4, 4]);
    expect(waveLogs.map((entry) => entry.daemonInflightRequests)).toEqual([4, 4, 4, 4]);
  });

  it("logs cross-session daemonInflightRequests accurately alongside per-session concurrency", async () => {
    let now = 5_000;
    const { server, logs, logger } = createSlowRequestHarness({ monotonicNow: () => now });
    servers.push(server);

    const gateA = createDeferred();
    const gateB = createDeferred();
    const sessionA = attachFakeSession(server, logger, () => gateA.promise);
    const sessionB = attachFakeSession(server, logger, () => gateB.promise);

    const reqA = sessionA.send("req-a", "read_project_config_request");
    now += 200;
    const reqB = sessionB.send("req-b", "usage.list_reports.request");
    now += 600;
    gateA.resolve();
    gateB.resolve();
    await Promise.all([reqA, reqB]);

    const slowLogs = logs.filter((entry) => entry.msg === "ws_slow_request");
    expect(slowLogs).toHaveLength(2);
    expect(slowLogs[0]).toMatchObject({
      requestType: "read_project_config_request",
      inflightAtStart: 1,
      inflightRequests: 1,
      daemonInflightRequests: 2,
    });
    expect(slowLogs[1]).toMatchObject({
      requestType: "usage.list_reports.request",
      inflightAtStart: 1,
      inflightRequests: 1,
      daemonInflightRequests: 2,
    });
  });

  it("marks ws_slow_request with spannedSuspend and suspendGapMs when an OS sleep gap occurs", async () => {
    let now = 10_000;
    const { server, logs, logger } = createSlowRequestHarness({ monotonicNow: () => now });
    servers.push(server);

    const gate = createDeferred();
    const session = attachFakeSession(server, logger, () => gate.promise);

    const req = session.send("req-sleep", "workspace.recovery.restore.request");
    now += 60_500;
    gate.resolve();
    await req;

    const sleepLog = logs.find((entry) => entry.msg === "ws_slow_request");
    expect(sleepLog).toMatchObject({
      requestType: "workspace.recovery.restore.request",
      durationMs: 60_500,
      inflightRequests: 1,
      spannedSuspend: true,
    });
    expect(sleepLog?.suspendGapMs).toBeGreaterThanOrEqual(58_000);

    // Post-wake slow request without a suspend gap must not report spannedSuspend.
    logs.length = 0;
    const postWakeGate = createDeferred();
    const sessionAfter = attachFakeSession(server, logger, () => postWakeGate.promise);
    const postReq = sessionAfter.send("req-after", "daemon.get_status.request");
    now += 700;
    postWakeGate.resolve();
    await postReq;

    const postLog = logs.find((entry) => entry.msg === "ws_slow_request");
    expect(postLog?.spannedSuspend).toBeUndefined();
    expect(postLog?.suspendGapMs).toBeUndefined();
  });

  it("calling close() twice stops the suspend gap detector only once", async () => {
    let now = 1_000;
    const detector = new SuspendGapDetector({
      now: () => now,
      intervalMs: 1_000,
      suspendThresholdMs: 5_000,
    });
    detector.start();
    try {
      const { server } = createSlowRequestHarness({
        monotonicNow: () => now,
        suspendGapDetector: detector,
      });

      await server.close();
      await server.close();

      const startMs = now;
      now += 20_000;
      const overlap = detector.measureOverlap(startMs, now);
      expect(overlap.spannedSuspend).toBe(true);
      expect(overlap.suspendGapMs).toBeGreaterThanOrEqual(18_000);
    } finally {
      detector.stop();
    }
  });
});
