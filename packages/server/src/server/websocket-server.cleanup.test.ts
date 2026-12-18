import { createServer, type Server as HTTPServer } from "node:http";
import pino from "pino";
import { WebSocket } from "ws";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { ScheduleService } from "./schedule/service.js";
import { hashDaemonPassword, type DaemonAuthConfig } from "./auth.js";
import { DaemonPasswordStore } from "./auth/daemon-password-store.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import {
  createProviderSnapshotManagerStub,
  createTestProjectConfigResources,
} from "./test-utils/session-stubs.js";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";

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

interface CleanupServerInternals {
  sessions: Map<unknown, unknown>;
  pendingConnections: Map<unknown, unknown>;
  externalSessionsByKey: Map<unknown, unknown>;
  wss: { close: (callback?: (error?: Error) => void) => void };
}

interface Harness {
  server: VoiceAssistantWebSocketServer;
  httpServer: HTTPServer;
  port: number;
  paseoHome: string;
  checkoutDiffDispose: ReturnType<typeof vi.fn>;
  providerSnapshotDestroy: ReturnType<typeof vi.fn>;
  wssCloseCalls: () => number;
}

function createCleanupServer(options?: { auth?: DaemonAuthConfig }): Harness {
  const paseoHome = createTempDirSync("paseo-ws-cleanup-", { cleanup: "manual" });
  const httpServer = createServer((_req, res) => {
    res.end();
  });
  const logger = pino({ level: "silent" });
  const checkoutDiffDispose = vi.fn(async () => {});
  const providerSnapshot = createProviderSnapshotManagerStub();

  const agentManager = {
    subscribe: vi.fn(() => () => {}),
    onStop: () => () => {},
    setQueuedFollowUpHook: vi.fn(),
    setAgentAttentionCallback: vi.fn(),
    releasePendingTurnClaim: vi.fn(),
    removeArchivedQueueIds: vi.fn(),
    updateProviderRegistry: vi.fn(),
    getAgent: vi.fn(() => null),
    hasInFlightRun: vi.fn(() => false),
    listAgents: vi.fn(() => []),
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
    get: vi.fn(() => ({
      mcp: { injectIntoAgents: false },
      providers: {},
    })),
    readServicePorts: vi.fn(async () => undefined),
    persistAuthPasswordHash: vi.fn(async () => {}),
  };

  const server = new VoiceAssistantWebSocketServer(
    httpServer,
    logger,
    "srv-cleanup-test",
    createStub<AgentManager>(agentManager),
    createStub<AgentStorage>({
      get: vi.fn(async () => undefined),
      onRecordChange: () => () => {},
    }),
    createStub<DownloadTokenStore>({}),
    paseoHome,
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    {
      allowedOrigins: new Set(),
      ...createTestProjectConfigResources(),
    } as never,
    createStub<WorkspaceAutoName>({
      scheduleForWorktree: () => {},
      scheduleForDirectory: () => {},
    }),
    createWorkspaceRuntimeStore(),
    options?.auth,
    undefined,
    undefined,
    undefined,
    "1.2.3-test",
    undefined,
    undefined,
    undefined,
    createStub<ScheduleService>({}),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: checkoutDiffDispose,
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    providerSnapshot.manager,
  );

  let wssCloseCalls = 0;
  const internals = asInternals<CleanupServerInternals>(server);
  const originalWssClose = internals.wss.close.bind(internals.wss);
  internals.wss.close = (callback?: (error?: Error) => void) => {
    wssCloseCalls += 1;
    return originalWssClose(callback);
  };

  return {
    server,
    httpServer,
    port: 0,
    paseoHome,
    checkoutDiffDispose,
    providerSnapshotDestroy: providerSnapshot.destroy,
    wssCloseCalls: () => wssCloseCalls,
  };
}

async function listen(server: HTTPServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind a port");
  return address.port;
}

function insertFakeConnection(
  server: VoiceAssistantWebSocketServer,
  cleanup: () => Promise<void>,
): { ws: { readyState: number } } {
  const ws = { readyState: 3 };
  const logger = pino({ level: "silent" });
  const connection = {
    session: { cleanup },
    sockets: new Set([ws]),
    lifecycle: "reconnectable",
    externalDisconnectCleanupTimeout: null,
    connectionLogger: logger,
  };
  asInternals<CleanupServerInternals>(server).sessions.set(ws, connection);
  return { ws };
}

async function flushMacrotasks(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("websocket server shutdown cleanup", () => {
  const harnesses: Harness[] = [];
  const pendingGates: Array<() => void> = [];

  afterEach(async () => {
    for (const release of pendingGates.splice(0)) release();
    while (harnesses.length > 0) {
      const harness = harnesses.pop()!;
      await harness.server.close().catch(() => undefined);
      await new Promise<void>((resolve) => harness.httpServer.close(() => resolve()));
      removeTempDirSync(harness.paseoHome);
    }
  });

  test("close() runs the final disposes and clears state even when a session cleanup rejects", async () => {
    const harness = createCleanupServer();
    harnesses.push(harness);
    const cleanupError = new Error("session cleanup failed");
    insertFakeConnection(harness.server, async () => {
      throw cleanupError;
    });

    await harness.server.close();

    expect(harness.checkoutDiffDispose).toHaveBeenCalledOnce();
    expect(harness.providerSnapshotDestroy).toHaveBeenCalledOnce();
    expect(harness.wssCloseCalls()).toBe(1);
    const internals = asInternals<CleanupServerInternals>(harness.server);
    expect(internals.sessions.size).toBe(0);
    expect(internals.externalSessionsByKey.size).toBe(0);
  });

  test("a hello admitted while close() is in flight creates no session and receives no server_info", async () => {
    const verifyStarted = createDeferred();
    const verifyGate = createDeferred();
    const initialHash = hashDaemonPassword("secret-123");
    const passwordStore = new DaemonPasswordStore({
      initialHash,
      comparePassword: async (candidate) => {
        verifyStarted.resolve();
        await verifyGate.promise;
        return candidate === "secret-123";
      },
    });
    const harness = createCleanupServer({
      auth: { password: initialHash, passwordStore },
    });
    harnesses.push(harness);
    const port = await listen(harness.httpServer);

    // Blocker session: its deferred cleanup holds close() after the connection snapshot.
    const cleanupStarted = createDeferred();
    const cleanupGate = createDeferred();
    pendingGates.push(
      () => verifyGate.resolve(),
      () => cleanupGate.resolve(),
    );
    insertFakeConnection(harness.server, async () => {
      cleanupStarted.resolve();
      await cleanupGate.promise;
    });

    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const received: string[] = [];
    client.on("message", (data) => received.push(data.toString("utf8")));
    const clientClosed = new Promise<{ code: number }>((resolve) => {
      client.once("close", (code) => resolve({ code }));
    });
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    client.send(
      JSON.stringify({
        type: "hello",
        clientId: "shutdown-race-client",
        clientType: "browser",
        protocolVersion: 1,
        auth: { kind: "password", password: "secret-123" },
      }),
    );
    await verifyStarted.promise;

    const closePromise = harness.server.close();
    await cleanupStarted.promise;

    // Password verification finishes while close() is past its snapshot, blocked on cleanup.
    verifyGate.resolve();
    await flushMacrotasks();

    const internals = asInternals<CleanupServerInternals>(harness.server);
    expect(internals.sessions.size).toBe(1);
    expect(received.join("")).not.toContain("server_info");

    cleanupGate.resolve();
    await closePromise;
    await clientClosed;
    expect(client.readyState).toBe(WebSocket.CLOSED);
  });
});
