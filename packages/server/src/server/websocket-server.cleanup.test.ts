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
import { hashDaemonPassword } from "./auth.js";
import { DaemonPasswordStore } from "./auth/daemon-password-store.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { gate } from "./test-utils/gate.js";
import {
  createProviderSnapshotManagerStub,
  createTestServerAuth,
  createTestServerResources,
} from "./test-utils/session-stubs.js";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import {
  VoiceAssistantWebSocketServer,
  type WebSocketServerPluginRuntime,
} from "./websocket-server.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";

const WS_CLOSE_SERVER_SHUTDOWN = 1001;

interface CleanupServerInternals {
  sessions: Map<unknown, unknown>;
  pendingConnections: Map<unknown, unknown>;
  externalSessionsByKey: Map<unknown, unknown>;
  wss: { close: (callback?: (error?: Error) => void) => void };
}

interface LoggedErrorRecord {
  level?: number;
  msg?: string;
  err?: {
    type?: string;
    message?: string;
    aggregateErrors?: Array<{ message?: string }>;
  };
}

interface Harness {
  server: VoiceAssistantWebSocketServer;
  httpServer: HTTPServer;
  paseoHome: string;
  database: ReturnType<typeof createTestServerResources>["database"];
  checkoutDiffDispose: ReturnType<typeof vi.fn>;
  providerSnapshotDestroy: ReturnType<typeof vi.fn>;
  wssCloseCalls: () => number;
  errorLogs: LoggedErrorRecord[];
}

function createCleanupServer(options?: {
  password?: string;
  passwordStore?: DaemonPasswordStore;
  checkoutDiffDispose?: () => Promise<void>;
  pluginRuntime?: WebSocketServerPluginRuntime;
}): Harness {
  const paseoHome = createTempDirSync("paseo-ws-cleanup-", { cleanup: "manual" });
  const httpServer = createServer((_req, res) => {
    res.end();
  });
  const errorLogs: LoggedErrorRecord[] = [];
  const logger = pino(
    { level: "error" },
    {
      write(chunk: string) {
        const parsed = JSON.parse(chunk) as LoggedErrorRecord;
        errorLogs.push(parsed);
      },
    },
  );
  const checkoutDiffDispose = vi.fn(options?.checkoutDiffDispose ?? (async () => {}));
  const providerSnapshot = createProviderSnapshotManagerStub();
  const resources = createTestServerResources();
  const auth = createTestServerAuth({
    database: resources.database,
    paseoHome,
    serverId: "srv-cleanup-test",
    password: options?.password,
    passwordStore: options?.passwordStore,
  });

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
      ...resources,
    },
    createStub<WorkspaceAutoName>({
      scheduleForWorktree: () => {},
      scheduleForDirectory: () => {},
    }),
    createWorkspaceRuntimeStore(),
    auth,
    undefined,
    undefined,
    undefined,
    "1.2.3-test",
    undefined,
    undefined,
    undefined,
    createStub<ScheduleService>({
      onLiveHeartbeatsChanged: () => () => {},
    }),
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
    providerSnapshot.manager,
    undefined,
    undefined,
    undefined,
    undefined,
    options?.pluginRuntime,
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
    paseoHome,
    database: resources.database,
    checkoutDiffDispose,
    providerSnapshotDestroy: providerSnapshot.destroy,
    wssCloseCalls: () => wssCloseCalls,
    errorLogs,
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

async function connectClient(port: number): Promise<{
  client: WebSocket;
  received: string[];
  firstMessage: Promise<string>;
  closed: Promise<{ code: number; reason: string }>;
}> {
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const received: string[] = [];
  const firstMessageDeferred = Promise.withResolvers<string>();
  client.on("message", (data) => {
    const text = data.toString("utf8");
    received.push(text);
    firstMessageDeferred.resolve(text);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    client.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
  });
  await new Promise<void>((resolve, reject) => {
    client.once("open", resolve);
    client.once("error", reject);
  });
  return { client, received, firstMessage: firstMessageDeferred.promise, closed };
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
      harness.database.close();
      removeTempDirSync(harness.paseoHome);
    }
  });

  test("close() runs the final disposes, clears state, and logs errors when a session cleanup rejects", async () => {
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
    expect(harness.errorLogs).toHaveLength(1);
    expect(harness.errorLogs[0]?.err?.message).toBe("session cleanup failed");
  });

  test("close() logs all failures via AggregateError when multiple shutdown steps reject", async () => {
    const harness = createCleanupServer({
      checkoutDiffDispose: async () => {
        throw new Error("checkout diff dispose failed");
      },
    });
    harnesses.push(harness);
    insertFakeConnection(harness.server, async () => {
      throw new Error("session cleanup failed");
    });

    await harness.server.close();

    expect(harness.providerSnapshotDestroy).toHaveBeenCalledOnce();
    expect(harness.checkoutDiffDispose).toHaveBeenCalledOnce();
    expect(harness.wssCloseCalls()).toBe(1);
    expect(harness.errorLogs).toHaveLength(1);
    expect(harness.errorLogs[0]?.err?.type).toBe("AggregateError");
    expect(harness.errorLogs[0]?.err?.aggregateErrors?.map((error) => error.message)).toEqual([
      "session cleanup failed",
      "checkout diff dispose failed",
    ]);
  });

  test("a hello whose password admission finishes after shutdown starts creates no session and closes with 1001", async () => {
    const verifyGate = gate();
    pendingGates.push(() => verifyGate.release());
    const initialHash = hashDaemonPassword("secret-123");
    const passwordStore = new DaemonPasswordStore({
      initialHash,
      comparePassword: async (candidate) => {
        await verifyGate.pass();
        return candidate === "secret-123";
      },
    });
    const harness = createCleanupServer({
      password: initialHash,
      passwordStore,
    });
    harnesses.push(harness);
    const port = await listen(harness.httpServer);

    const { client, received, firstMessage, closed } = await connectClient(port);
    client.send(
      JSON.stringify({
        type: "hello",
        clientId: "shutdown-race-client",
        clientType: "browser",
        protocolVersion: 1,
        auth: { kind: "password", password: "secret-123" },
      }),
    );
    await verifyGate.entered;

    // Shutdown starts while password verification is still in flight.
    harness.server.prepareForShutdown();
    verifyGate.release();

    const outcome = await Promise.race([
      closed.then((event) => ({ kind: "closed" as const, ...event })),
      firstMessage.then((message) => ({ kind: "message" as const, message })),
    ]);
    expect(outcome).toEqual({
      kind: "closed",
      code: WS_CLOSE_SERVER_SHUTDOWN,
      reason: "Server shutting down",
    });
    expect(received).toEqual([]);
    const internals = asInternals<CleanupServerInternals>(harness.server);
    expect(internals.sessions.size).toBe(0);
    expect(internals.pendingConnections.size).toBe(0);
    expect(client.readyState).toBe(WebSocket.CLOSED);
  });

  test("a hello whose access.admit.before hook finishes after shutdown starts creates no session and closes with 1001", async () => {
    const admitGate = gate();
    pendingGates.push(() => admitGate.release());
    const pluginRuntime: WebSocketServerPluginRuntime = {
      listPlugins: async () => [],
      getLogs: () => [],
      installDirectory: async () => {
        throw new Error("not used");
      },
      inspectDirectory: async () => {
        throw new Error("not used");
      },
      reloadPlugin: async () => {
        throw new Error("not used");
      },
      enablePlugin: async () => {
        throw new Error("not used");
      },
      disablePlugin: async () => {
        throw new Error("not used");
      },
      setPluginRequired: async () => {
        throw new Error("not used");
      },
      removePlugin: async () => {},
      subscribe: () => () => {},
      catalog: () => [],
      invokePluginRpc: async () => {
        throw new Error("not used");
      },
      listUsageReports: async () => [],
      listLegacyUsage: async () => ({ fetchedAt: new Date(0).toISOString(), providers: [] }),
      checkAccessAdmitBefore: async () => {
        await admitGate.pass();
        return { outcome: "allow" };
      },
    };
    const harness = createCleanupServer({ pluginRuntime });
    harnesses.push(harness);
    const port = await listen(harness.httpServer);

    const { client, received, firstMessage, closed } = await connectClient(port);
    client.send(
      JSON.stringify({
        type: "hello",
        clientId: "shutdown-admit-race-client",
        clientType: "browser",
        protocolVersion: 1,
      }),
    );
    await admitGate.entered;

    harness.server.prepareForShutdown();
    admitGate.release();

    const outcome = await Promise.race([
      closed.then((event) => ({ kind: "closed" as const, ...event })),
      firstMessage.then((message) => ({ kind: "message" as const, message })),
    ]);
    expect(outcome).toEqual({
      kind: "closed",
      code: WS_CLOSE_SERVER_SHUTDOWN,
      reason: "Server shutting down",
    });
    expect(received).toEqual([]);
    const internals = asInternals<CleanupServerInternals>(harness.server);
    expect(internals.sessions.size).toBe(0);
    expect(internals.pendingConnections.size).toBe(0);
    expect(client.readyState).toBe(WebSocket.CLOSED);
  });
});
