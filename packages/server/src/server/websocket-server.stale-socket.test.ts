import { EventEmitter } from "node:events";
import type { Server as HTTPServer } from "http";
import type pino from "pino";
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
  createTestServerAuth,
  createTestServerResources,
} from "./test-utils/session-stubs.js";
import { APPLICATION_SOCKET_LEASE_MS } from "./websocket/physical-socket.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    on() {
      return this;
    }
    close() {}
  }
  return { MockWebSocketServer };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

class SilentCloseSocket extends EventEmitter {
  readyState = 1;
  terminated = false;
  closed = false;
  sent: unknown[] = [];

  send(data: unknown) {
    this.sent.push(data);
  }

  // Deliberately does NOT emit "close" to reproduce #15806.
  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }
}

interface ServerInternals {
  sessions: Map<unknown, { sockets: Set<unknown>; session: { getSessionId(): string } }>;
  applicationSocketLease: {
    claim(ws: unknown): void;
    deadlines: Map<unknown, number>;
  };
  resumeSession(params: {
    ws: unknown;
    message: { type: "hello"; clientId: string; clientType: "browser"; protocolVersion: 1 };
    pending: {
      identity: { sessionId: string | null; clientId: string };
      connectionLogger: ReturnType<typeof createLogger>;
      admission: {
        principalId: string;
        permissions: unknown[];
        permissionCeiling: undefined;
        scope: string;
        expiresAt: undefined;
      };
    };
    existing: Record<string, unknown>;
  }): void;
  startApplicationSocketLeaseInterval(): void;
  close(): Promise<void>;
}

function createLogger() {
  const logger = {
    child: vi.fn(() => logger),
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return logger;
}

function createServer() {
  const logger = createLogger();
  const agentManager = {
    subscribe: vi.fn(() => () => {}),
    onStop: () => () => {},
    setQueuedFollowUpHook: vi.fn(),
    releasePendingTurnClaim: vi.fn(),
    setAgentAttentionCallback: vi.fn(),
    listAgents: vi.fn(() => []),
    listAllAgents: vi.fn(() => []),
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
    createStub<pino.Logger>(logger),
    "srv-test",
    createStub<AgentManager>(agentManager),
    createStub<AgentStorage>({ onRecordChange: () => () => {} }),
    createStub<DownloadTokenStore>({}),
    "/tmp/paseo-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    { allowedOrigins: new Set(), ...serverResources },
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
  return { server, internals: asInternals<ServerInternals>(server), logger };
}

function createExistingConnection(sockets: SilentCloseSocket[]) {
  const session = {
    getSessionId: () => "sess-15806",
    updateAppVersion: vi.fn(),
    updateClientCapabilities: vi.fn(),
    clearAgentTimelineSubscription: vi.fn(),
    isRouted: () => false,
    sendServerInfo: vi.fn(),
    cleanup: vi.fn(),
    updateConnectionIdentity: vi.fn(),
    setSocketAuthorization: vi.fn(),
    setSocketTransport: vi.fn(),
    setPermissions: vi.fn(),
    setScope: vi.fn(),
    setRouted: vi.fn(),
    setHostSource: vi.fn(),
    setAppVersion: vi.fn(),
    getHostSourceId: () => "owner",
    getPermissions: () => [],
    getScope: () => "owner",
    delivery: { permits: () => true },
  };
  return {
    lifecycle: "reconnectable",
    clientId: "cid-15806",
    clientType: "browser",
    authMethod: "token",
    credentialId: null,
    accountId: null,
    permissions: [],
    appVersion: "0.23.3",
    clientCapabilities: null,
    externalDisconnectCleanupTimeout: null,
    connectionLogger: createLogger(),
    sockets: new Set<unknown>(sockets),
    session,
  };
}

describe("stale and lease-expired socket eviction (#15806)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("evicts dead and lease-expired sockets on resumeSession while keeping healthy sibling sockets", async () => {
    const { server, internals, logger } = createServer();
    const deadSocket = new SilentCloseSocket();
    deadSocket.readyState = 3;
    const expiredSocket = new SilentCloseSocket();
    const healthySibling = new SilentCloseSocket();
    const replacement = new SilentCloseSocket();

    const existing = createExistingConnection([deadSocket, expiredSocket, healthySibling]);
    internals.sessions.set(deadSocket, existing);
    internals.sessions.set(expiredSocket, existing);
    internals.sessions.set(healthySibling, existing);

    // Mark expiredSocket's lease as expired, keep healthySibling's lease fresh.
    internals.applicationSocketLease.claim(expiredSocket);
    internals.applicationSocketLease.deadlines.set(
      expiredSocket,
      Date.now() - APPLICATION_SOCKET_LEASE_MS - 1,
    );
    internals.applicationSocketLease.claim(healthySibling);

    internals.resumeSession({
      ws: replacement,
      message: { type: "hello", clientId: "cid-15806", clientType: "browser", protocolVersion: 1 },
      pending: {
        identity: { sessionId: null, clientId: "cid-15806" },
        connectionLogger: logger,
        admission: {
          principalId: "owner",
          permissions: [],
          permissionCeiling: undefined,
          scope: "owner",
          expiresAt: undefined,
        },
      },
      existing,
    });

    await vi.waitFor(() => {
      expect(existing.sockets.has(deadSocket)).toBe(false);
      expect(existing.sockets.has(expiredSocket)).toBe(false);
    });

    expect(expiredSocket.terminated).toBe(true);
    expect(existing.sockets.has(healthySibling)).toBe(true);
    expect(existing.sockets.has(replacement)).toBe(true);
    expect(internals.sessions.has(deadSocket)).toBe(false);
    expect(internals.sessions.has(expiredSocket)).toBe(false);
    expect(internals.sessions.has(healthySibling)).toBe(true);
    expect(internals.sessions.has(replacement)).toBe(true);

    await server.close();
  });

  it("retires lease-expired sockets immediately during the lease sweep even when close never fires", async () => {
    vi.useFakeTimers();
    const { server, internals } = createServer();
    const expiredSocket = new SilentCloseSocket();
    const healthySibling = new SilentCloseSocket();

    const existing = createExistingConnection([expiredSocket, healthySibling]);
    internals.sessions.set(expiredSocket, existing);
    internals.sessions.set(healthySibling, existing);

    internals.applicationSocketLease.claim(expiredSocket);
    internals.applicationSocketLease.deadlines.set(
      expiredSocket,
      Date.now() - APPLICATION_SOCKET_LEASE_MS - 1,
    );
    internals.applicationSocketLease.claim(healthySibling);

    internals.startApplicationSocketLeaseInterval();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(expiredSocket.terminated).toBe(true);
    expect(existing.sockets.has(expiredSocket)).toBe(false);
    expect(internals.sessions.has(expiredSocket)).toBe(false);
    expect(existing.sockets.has(healthySibling)).toBe(true);
    expect(internals.sessions.has(healthySibling)).toBe(true);

    vi.useRealTimers();
    await server.close();
  });
});
