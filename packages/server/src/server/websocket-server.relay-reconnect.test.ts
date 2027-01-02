import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { SessionDelivery } from "./session/owned-subscriptions/index.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Server as HTTPServer } from "http";
import type pino from "pino";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createTempDir } from "../test-utils/temp-dir.js";
import {
  asScheduleService,
  createProviderSnapshotManagerStub,
  createTestServerAuth,
  createTestServerResources,
} from "./test-utils/session-stubs.js";
import {
  asUint8Array,
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/terminal-stream-protocol";
import { FrameTransport } from "@getpaseo/protocol/frame-transport";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { APPLICATION_SOCKET_LEASE_MS } from "./websocket/physical-socket.js";

type SocketListener = (...args: unknown[]) => void;

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    static instances: MockWebSocketServer[] = [];
    readonly handlers = new Map<string, (...args: unknown[]) => void>();

    constructor(_options: unknown) {
      MockWebSocketServer.instances.push(this);
    }

    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }

    close() {
      // no-op
    }
  }

  return { MockWebSocketServer };
});

const sessionMock = vi.hoisted(() => {
  const instances: MockSession[] = [];

  class MockSession {
    readonly delivery = new SessionDelivery((source, message) => {
      const send = this.args.onMessageToSource as (source: object, message: unknown) => void;
      send(source, message);
    });
    cleanup = vi.fn(async () => {
      await this.delivery.close();
    });
    handleMessage = vi.fn(async () => {});
    handleBinaryFrame = vi.fn((_frame: unknown) => {});
    supports = vi.fn((capability: string) => this.args.clientCapabilities?.[capability] === true);
    updateClientCapabilities = vi.fn(
      (capabilities: Record<string, unknown> | null, source: object) => {
        this.args.clientCapabilities = capabilities;
        this.delivery.attach(source, capabilities?.owned_subscriptions === true);
      },
    );
    clearAgentTimelineSubscription = vi.fn((source: object) => {
      void this.delivery.detach(source);
    });
    getClientActivity = vi.fn(() => null);
    wantsSourceEvent = (source: object) => !this.delivery.isModern(source);
    getSessionId = vi.fn(() => "mock-session-id");
    getPermissions = vi.fn(() => this.args.permissions as string[]);
    setPermissions = (permissions: string[]) => {
      this.args.permissions = permissions;
    };
    setScope = (scope: unknown) => {
      this.args.scope = scope;
    };
    getScope = () => this.args.scope;
    applyScope = vi.fn(async (scope: unknown) => {
      this.args.scope = scope;
    });
    private routed = false;
    setRouted = (routed: boolean) => {
      this.routed = routed;
    };
    isRouted = () => this.routed;
    setHostSource = (sourceId: string) => {
      this.args.sourceId = sourceId;
    };
    getHostSourceId = () => this.args.sourceId as string;
    allowsInbound = vi.fn(() => true);
    allowsPermission = vi.fn(() => true);
    publish = vi.fn((message: unknown) => {
      const onMessage = this.args.onMessage as ((message: unknown) => void) | undefined;
      onMessage?.(message);
    });
    resetPeakInflight = vi.fn(() => {});
    getRuntimeMetrics = vi.fn(() => ({
      checkoutDiffTargetCount: 0,
      checkoutDiffSubscriptionCount: 0,
      checkoutDiffWatcherCount: 0,
      checkoutDiffFallbackRefreshTargetCount: 0,
      terminalDirectorySubscriptionCount: 0,
      terminalSubscriptionCount: 0,
      inflightRequests: 0,
      peakInflightRequests: 0,
    }));
    readonly args: Record<string, unknown>;

    constructor(args: Record<string, unknown>) {
      this.args = args;
      instances.push(this);
    }
  }

  return { MockSession, instances };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

vi.mock("./session.js", () => ({
  Session: sessionMock.MockSession,
}));

import { RecordingPushNotifications } from "./test-utils/recording-push-notifications.js";
import { z } from "zod";
import { VoiceAssistantWebSocketServer } from "./websocket-server";
import { DAEMON_PERMISSIONS, parseServerInfoStatusPayload } from "./messages.js";
import type { SpeechReadinessSnapshot } from "./speech/speech-runtime.js";

interface WebSocketServerInternals {
  attachSocket(ws: unknown, req: unknown): Promise<void>;
}

const TEST_DAEMON_VERSION = "1.2.3-test";

const WireEnvelopeSchema = z.object({
  type: z.string().optional(),
  message: z
    .object({
      type: z.string().optional(),
      payload: z.unknown().optional(),
    })
    .optional(),
});

function parseSentEnvelope(data: unknown): z.infer<typeof WireEnvelopeSchema> {
  if (typeof data !== "string") throw new Error("Expected string frame");
  return WireEnvelopeSchema.parse(JSON.parse(data));
}

function sentEnvelopes(socket: MockSocket): z.infer<typeof WireEnvelopeSchema>[] {
  return socket.sent.filter((data) => typeof data === "string").map(parseSentEnvelope);
}

function sentServerInfoEnvelopes(socket: MockSocket): z.infer<typeof WireEnvelopeSchema>[] {
  return sentEnvelopes(socket).filter(
    (envelope) => parseServerInfoStatusPayload(envelope.message?.payload) !== null,
  );
}

function sentBinaryFrames(socket: MockSocket): Uint8Array[] {
  return socket.sent.map(asUint8Array).filter((frame): frame is Uint8Array => frame !== null);
}

function sentTerminalFrames(
  socket: MockSocket,
): NonNullable<ReturnType<typeof decodeTerminalStreamFrame>>[] {
  return sentBinaryFrames(socket)
    .map(decodeTerminalStreamFrame)
    .filter(
      (frame): frame is NonNullable<ReturnType<typeof decodeTerminalStreamFrame>> => frame !== null,
    );
}

const BinaryFrameSchema = z.object({
  kind: z.literal("terminal"),
  frame: z.object({
    opcode: z.number(),
    slot: z.number(),
    payload: z.instanceof(Uint8Array),
  }),
});

class MockSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: unknown[] = [];
  private listeners = new Map<string, SocketListener[]>();

  on(event: "message" | "close" | "error", listener: SocketListener): void {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(listener);
    this.listeners.set(event, handlers);
  }

  once(event: "close" | "error", listener: SocketListener): void {
    const wrapped: SocketListener = (...args) => {
      this.off(event, wrapped);
      listener(...args);
    };
    this.on(event, wrapped);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.emit("close", code ?? 1000, reason ?? "");
  }

  emit(event: "message" | "close" | "error", ...args: unknown[]): void {
    const handlers = this.listeners.get(event) ?? [];
    for (const handler of handlers.slice()) {
      handler(...args);
    }
  }

  private off(event: "close" | "error", listener: SocketListener): void {
    const handlers = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      handlers.filter((handler) => handler !== listener),
    );
  }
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

function createWorkspaceAutoNameStub(): WorkspaceAutoName {
  return createStub<WorkspaceAutoName>({
    scheduleForWorktree: () => {},
    scheduleForDirectory: () => {},
  });
}

function createServer(options?: {
  speechReadiness?: SpeechReadinessSnapshot | null;
  logger?: ReturnType<typeof createLogger>;
  startPaused?: boolean;
  auth?: { password: string };
}) {
  const speechReadiness = options?.speechReadiness ?? null;
  const daemonConfigStore = {
    onApply: vi.fn(() => () => {}),
    onChange: vi.fn(() => () => {}),
  };
  const logger = options?.logger ?? createLogger();
  const serverResources = createTestServerResources();
  return new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({}),
    createStub<pino.Logger>(logger),
    "srv_test",
    createStub<AgentManager>({
      subscribe: vi.fn(() => () => {}),
      onStop: () => () => {},
      setQueuedFollowUpHook: vi.fn(),
      releasePendingTurnClaim: vi.fn(),
      setAgentAttentionCallback: vi.fn(),
      getAgent: vi.fn(() => null),
      getMetricsSnapshot: vi.fn(() => ({
        totalAgents: 0,
        idleAgents: 0,
        runningAgents: 0,
        pendingPermissionAgents: 0,
        erroredAgents: 0,
      })),
    }),
    createStub<AgentStorage>({ onRecordChange: () => () => {} }),
    createStub<DownloadTokenStore>({}),
    "/tmp/paseo-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    {
      allowedOrigins: new Set(),
      startPaused: options?.startPaused,
      ...serverResources,
    },
    createWorkspaceAutoNameStub(),
    createWorkspaceRuntimeStore(),
    createTestServerAuth({
      database: serverResources.database,
      password: options?.auth?.password,
      serverId: "srv_test",
    }),
    speechReadiness
      ? {
          resolveStt: () => null,
          resolveSttLanguage: () => "en",
          resolveTts: () => null,
          resolveTurnDetection: () => null,
          resolveDictationStt: () => null,
          resolveDictationSttLanguage: () => "en",
          getReadiness: () => speechReadiness,
          onReadinessChange: vi.fn(() => () => {}),
          start: vi.fn(),
          stop: vi.fn(),
          ready: Promise.resolve(),
        }
      : undefined,
    undefined,
    undefined,
    TEST_DAEMON_VERSION,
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
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    new RecordingPushNotifications(),
  );
}

function createReadySpeechReadinessSnapshot(): SpeechReadinessSnapshot {
  return {
    generatedAt: "2026-02-14T00:00:00.000Z",
    requiredLocalModelIds: [],
    missingLocalModelIds: [],
    download: {
      inProgress: false,
      error: null,
    },
    dictation: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Dictation is ready.",
      retryable: false,
      missingModelIds: [],
    },
    realtimeVoice: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Realtime voice is ready.",
      retryable: false,
      missingModelIds: [],
    },
    voiceFeature: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Voice features are ready.",
      retryable: false,
      missingModelIds: [],
    },
  };
}

function createDownloadInProgressSpeechReadinessSnapshot(): SpeechReadinessSnapshot {
  return {
    generatedAt: "2026-02-14T00:00:00.000Z",
    requiredLocalModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    missingLocalModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    download: {
      inProgress: true,
      error: null,
    },
    dictation: {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: "Dictation is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    },
    realtimeVoice: {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: "Realtime voice is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    },
    voiceFeature: {
      enabled: true,
      available: false,
      reasonCode: "model_download_in_progress",
      message:
        "Voice features are unavailable while models download in the background (parakeet-tdt-0.6b-v2-int8).",
      retryable: true,
      missingModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    },
  };
}

function createHelloMessage(
  clientId: string,
  options?: { capabilities?: Record<string, boolean> },
) {
  return {
    type: "hello" as const,
    clientId,
    clientType: "cli" as const,
    protocolVersion: 1,
    ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
  };
}

function createDirectRequest() {
  return {
    headers: {
      host: "localhost:6767",
      origin: "http://localhost:6767",
      "user-agent": "vitest",
    },
    socket: {
      remoteAddress: "127.0.0.1",
    },
    url: "/ws",
  };
}

async function attachRelayAndHello(params: {
  server: VoiceAssistantWebSocketServer;
  socket: MockSocket;
  clientId: string;
}) {
  await params.server.attachExternalSocket(params.socket, { transport: "relay" });
  params.socket.emit("message", JSON.stringify(createHelloMessage(params.clientId)));
  await vi.waitFor(() => expect(params.socket.sent.length).toBeGreaterThan(0));
  const envelope = parseSentEnvelope(params.socket.sent[0]);
  expect(envelope.type).toBe("session");
  const serverInfo = parseServerInfoStatusPayload(envelope.message?.payload);
  expect(envelope.message?.type).toBe("status");
  expect(serverInfo).not.toBeNull();
  return serverInfo!;
}

async function attachDirectAndHello(params: {
  server: VoiceAssistantWebSocketServer;
  socket: MockSocket;
  clientId: string;
}) {
  await asInternals<WebSocketServerInternals>(params.server).attachSocket(
    params.socket,
    createDirectRequest(),
  );
  params.socket.emit("message", JSON.stringify(createHelloMessage(params.clientId)));
  await vi.waitFor(() => expect(params.socket.sent.length).toBeGreaterThan(0));
  const envelope = parseSentEnvelope(params.socket.sent[0]);
  expect(envelope.type).toBe("session");
  const serverInfo = parseServerInfoStatusPayload(envelope.message?.payload);
  expect(envelope.message?.type).toBe("status");
  expect(serverInfo).not.toBeNull();
  return serverInfo!;
}

function holdNextSessionMessage(session: (typeof sessionMock.instances)[number]): {
  finish: () => void;
} {
  let finish = () => {};
  session.handleMessage.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  return {
    finish: () => finish(),
  };
}

function holdSessionCleanup(session: (typeof sessionMock.instances)[number]): {
  finish: () => void;
} {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  session.cleanup.mockImplementationOnce(() => pending);
  return { finish };
}

describe("relay external socket reconnect behavior", () => {
  test("closes only a hello socket when post-admission setup throws", async () => {
    const server = createServer();
    class ThrowOnceSocket extends MockSocket {
      private firstClose = true;
      override close(code?: number, reason?: string): void {
        if (this.firstClose) {
          this.firstClose = false;
          throw new Error("socket close failed during hello");
        }
        super.close(code, reason);
      }
    }
    const failed = new ThrowOnceSocket();
    try {
      await server.attachExternalSocket(failed, { transport: "relay" });
      failed.emit("message", JSON.stringify(createHelloMessage("plugin:not-a-plugin")));
      await vi.waitFor(() => expect(failed.readyState).toBe(3));
      const initiallyFailed = new ThrowOnceSocket();
      await server.attachExternalSocket(
        initiallyFailed,
        { transport: "relay" },
        null,
        createHelloMessage("plugin:initially-invalid"),
      );
      await vi.waitFor(() => expect(initiallyFailed.readyState).toBe(3));
      const healthy = new MockSocket();
      await attachRelayAndHello({ server, socket: healthy, clientId: "still-running" });
    } finally {
      await server.close();
    }
  });

  test("does not log malformed pre-admission credential frames", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();
    try {
      await server.attachExternalSocket(socket, { transport: "relay" });
      socket.emit("message", '{"type":"hello","auth":{"kind":"password","password":"log-secret"},');
      await vi.waitFor(() => expect(socket.readyState).toBe(3));
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain("log-secret");
    } finally {
      await server.close();
    }
  });
  test("admits a relay hello password, but rejects a wrong or missing password", async () => {
    const server = createServer({
      auth: {
        password: "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW",
      },
    });
    try {
      const passwordSocket = new MockSocket();
      await server.attachExternalSocket(passwordSocket, { transport: "relay" });
      passwordSocket.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("relay-password"),
          auth: { kind: "password", password: "correct-password" },
        }),
      );
      await vi.waitFor(() => expect(sentServerInfoEnvelopes(passwordSocket)).toHaveLength(1));

      const legacySocket = new MockSocket();
      await server.attachExternalSocket(legacySocket, { transport: "relay" });
      legacySocket.emit("message", JSON.stringify(createHelloMessage("relay-legacy")));
      await vi.waitFor(() => expect(legacySocket.readyState).toBe(3));
      expect(sentServerInfoEnvelopes(legacySocket)).toHaveLength(0);

      const wrongSocket = new MockSocket();
      await server.attachExternalSocket(wrongSocket, { transport: "relay" });
      wrongSocket.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("relay-wrong"),
          auth: { kind: "password", password: "wrong" },
        }),
      );
      await vi.waitFor(() => expect(wrongSocket.readyState).toBe(3));
      expect(wrongSocket.sent.map((frame) => JSON.parse(frame))).toContainEqual(
        expect.objectContaining({
          type: "hello.rejected",
          reason: "incorrect_password",
          accepts: ["password"],
        }),
      );
    } finally {
      await server.close();
    }
  });

  test("rejects localCredential on non-loopback direct TCP and admits stale localCredential on passwordless daemons", async () => {
    const protectedServer = createServer({
      auth: {
        password: "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW",
      },
    });
    const passwordlessServer = createServer({
      auth: {
        password: "",
      },
    });
    try {
      const nonLoopbackRequest = {
        headers: {
          host: "192.168.1.50:6767",
          origin: "http://192.168.1.50:6767",
          "user-agent": "vitest",
        },
        socket: { remoteAddress: "192.168.1.50" },
        url: "/ws",
      };
      const protectedSocket = new MockSocket();
      await asInternals<WebSocketServerInternals>(protectedServer).attachSocket(
        protectedSocket,
        nonLoopbackRequest,
      );
      protectedSocket.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("nonloopback-local-cred"),
          auth: { kind: "localCredential", token: "local-token" },
        }),
      );
      await vi.waitFor(() => expect(protectedSocket.readyState).toBe(3));
      expect(sentServerInfoEnvelopes(protectedSocket)).toHaveLength(0);
      const passwordlessStaleSocket = new MockSocket();
      await asInternals<WebSocketServerInternals>(passwordlessServer).attachSocket(
        passwordlessStaleSocket,
        nonLoopbackRequest,
      );
      passwordlessStaleSocket.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("passwordless-stale-local-cred"),
          auth: { kind: "localCredential", token: "stale-token" },
        }),
      );
      await vi.waitFor(() =>
        expect(sentServerInfoEnvelopes(passwordlessStaleSocket)).toHaveLength(1),
      );
      expect(
        parseServerInfoStatusPayload(
          sentServerInfoEnvelopes(passwordlessStaleSocket)[0]?.message?.payload,
        )?.localCredentialAuth,
      ).toBe(false);
    } finally {
      await protectedServer.close();
      await passwordlessServer.close();
    }
  });
  beforeEach(() => {
    sessionMock.instances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("keeps the same session when relay reconnects within grace window", async () => {
    const server = createServer();
    const clientId = "cid-relay-reconnect";

    const socket1 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    const socket2 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket2,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    await server.close();
  });

  test("gives every plugin socket an exclusively owned session and cleans it immediately", async () => {
    const server = createServer();
    const firstSocket = new MockSocket();
    const firstAttachment = await server.attachPluginSocket("exclusive", firstSocket);
    firstSocket.emit("message", JSON.stringify(createHelloMessage("plugin:exclusive")));

    const secondSocket = new MockSocket();
    const secondAttachment = await server.attachPluginSocket("exclusive", secondSocket);
    secondSocket.emit("message", JSON.stringify(createHelloMessage("plugin:exclusive")));

    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(2));
    firstSocket.emit("close", 1000, "plugin stopped");
    await firstAttachment.closed;
    expect(sessionMock.instances[0]?.cleanup).toHaveBeenCalledOnce();
    expect(sessionMock.instances[1]?.cleanup).not.toHaveBeenCalled();

    secondSocket.emit("close", 1000, "plugin stopped");
    await secondAttachment.closed;
    expect(sessionMock.instances[1]?.cleanup).toHaveBeenCalledOnce();
    await server.close();
  });

  test("keeps a plugin socket whose heartbeat stalls past the application lease", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await server.attachPluginSocket("stalled", socket);
    socket.emit("message", JSON.stringify(createHelloMessage("plugin:stalled")));
    await vi.waitFor(() => expect(sentServerInfoEnvelopes(socket)).toHaveLength(1));
    socket.emit("message", JSON.stringify({ type: "ping" }));

    // Event loop starved past the lease: no further ping arrives.
    await vi.advanceTimersByTimeAsync(APPLICATION_SOCKET_LEASE_MS * 2);

    expect(socket.readyState).toBe(1);
    await server.close();
  });

  test("still reaps an ordinary socket whose heartbeat stalls past the application lease", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({ server, socket, clientId: "cid-stalled" });
    socket.emit("message", JSON.stringify({ type: "ping" }));

    await vi.advanceTimersByTimeAsync(APPLICATION_SOCKET_LEASE_MS * 2);

    expect(socket.readyState).toBe(3);
    await server.close();
  });

  test("rejects ordinary sockets that claim the reserved plugin client id", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await server.attachExternalSocket(socket, { transport: "relay" });
    socket.emit("message", JSON.stringify(createHelloMessage("plugin:not-a-plugin")));

    await vi.waitFor(() => expect(socket.readyState).toBe(3));
    expect(sessionMock.instances).toHaveLength(0);
    await server.close();
  });

  test("passes hello capabilities through to the created session", async () => {
    const server = createServer();
    const socket = new MockSocket();

    await asInternals<WebSocketServerInternals>(server).attachSocket(socket, createDirectRequest());
    socket.emit(
      "message",
      JSON.stringify(
        createHelloMessage("client-capabilities", {
          capabilities: { [CLIENT_CAPS.reasoningMergeEnum]: true },
        }),
      ),
    );
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));
    const session = sessionMock.instances[0];
    expect(session.args.clientCapabilities).toEqual({
      [CLIENT_CAPS.reasoningMergeEnum]: true,
    });

    await server.close();
  });

  test("closing a live session at shutdown does not schedule another cleanup after reconnect grace", async () => {
    const server = createServer();
    await attachRelayAndHello({ server, socket: new MockSocket(), clientId: "shutdown-client" });
    const session = sessionMock.instances[0];
    await server.close();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.cleanup).toHaveBeenCalledTimes(1);
  });

  test("rejects sockets attached after shutdown begins", async () => {
    const server = createServer();
    const existingSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: existingSocket,
      clientId: "existing-client",
    });

    const heldCleanup = holdSessionCleanup(sessionMock.instances[0]);
    const closePromise = server.close();

    const lateSocket = new MockSocket();
    try {
      await server.attachExternalSocket(lateSocket, { transport: "relay" });
      lateSocket.emit("message", JSON.stringify(createHelloMessage("late-client")));

      expect({
        readyState: lateSocket.readyState,
        sessionCount: sessionMock.instances.length,
      }).toEqual({
        readyState: 3,
        sessionCount: 1,
      });
    } finally {
      heldCleanup.finish();
      await closePromise;
    }
  });

  test("accepts plugin startup sessions while application sessions remain paused", async () => {
    const server = createServer({ startPaused: true });
    const applicationSocket = new MockSocket();
    await server.attachExternalSocket(applicationSocket, { transport: "relay" });
    expect(applicationSocket.readyState).toBe(3);

    const pluginSocket = new MockSocket();
    const attachment = await server.attachPluginSocket("startup", pluginSocket);
    pluginSocket.emit("message", JSON.stringify(createHelloMessage("plugin:startup")));
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

    server.beginAcceptingConnections();
    const readySocket = new MockSocket();
    await attachRelayAndHello({ server, socket: readySocket, clientId: "ready-client" });
    expect(sessionMock.instances).toHaveLength(2);

    pluginSocket.emit("close", 1000, "done");
    await attachment.closed;
    await server.close();
  });

  test("closes pending connection when hello timeout elapses", async () => {
    const server = createServer();

    const socket = new MockSocket();
    let closeCode: number | null = null;
    let closeReason = "";
    socket.on("close", (code: unknown, reason: unknown) => {
      closeCode = typeof code === "number" ? code : null;
      closeReason = typeof reason === "string" ? reason : "";
    });

    await asInternals<WebSocketServerInternals>(server).attachSocket(socket, createDirectRequest());
    await vi.advanceTimersByTimeAsync(15_000);

    expect(closeCode).toBe(4001);
    expect(closeReason).toBe("Hello timeout");
    expect(sessionMock.instances).toHaveLength(0);

    await server.close();
  });

  test("returns server_info when clientId reconnects with existing session", async () => {
    const server = createServer();
    const clientId = "cid-resume-flag";

    const firstSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: firstSocket,
      clientId,
    });

    firstSocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);

    const secondSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: secondSocket,
      clientId,
    });

    await server.close();
  });

  test("returns server_info for distinct clientIds", async () => {
    const server = createServer();

    const firstSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: firstSocket,
      clientId: "cid-new-1",
    });

    const secondSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: secondSocket,
      clientId: "cid-new-2",
    });
    expect(sessionMock.instances).toHaveLength(2);

    await server.close();
  });

  test("isolates resumable sessions by principal while sharing hello bootstrap", async () => {
    const server = createServer();
    const clientId = "shared-client-id";
    const ownerSocket = new MockSocket();
    const hubSocket = new MockSocket();

    const ownerInfo = await attachRelayAndHello({ server, socket: ownerSocket, clientId });
    await server.attachExternalSocket(
      hubSocket,
      { transport: "hub", hubDaemonId: "daemon-1" },
      { principalId: "hub:daemon-1", permissions: ["hub.execute"] },
    );
    hubSocket.emit("message", JSON.stringify(createHelloMessage(clientId)));
    await vi.waitFor(() => expect(hubSocket.sent.length).toBeGreaterThan(0));
    const hubEnvelope = parseSentEnvelope(hubSocket.sent[0]);
    const hubInfo = parseServerInfoStatusPayload(hubEnvelope.message?.payload);

    expect(sessionMock.instances).toHaveLength(2);
    expect(ownerInfo.permissions).toEqual(DAEMON_PERMISSIONS);
    expect(hubInfo?.permissions).toEqual(["hub.execute"]);
    await server.close();
  });

  test("rejects session messages before hello", async () => {
    const server = createServer();
    const socket = new MockSocket();
    let closeCode: number | null = null;
    let closeReason = "";
    socket.on("close", (code: unknown, reason: unknown) => {
      closeCode = typeof code === "number" ? code : null;
      closeReason = typeof reason === "string" ? reason : "";
    });

    await server.attachExternalSocket(socket, { transport: "relay" });
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "ping",
        },
      }),
    );
    expect(closeCode).toBe(4002);
    expect(["Invalid hello", "Session message before hello"]).toContain(closeReason);
    expect(sessionMock.instances).toHaveLength(0);

    await server.close();
  });

  test("logs control RPCs with the socket identity", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();

    await server.attachExternalSocket(socket, {
      transport: "relay",
      relayConnectionId: "relay-conn-1",
    });
    socket.emit("message", JSON.stringify(createHelloMessage("cid-control-log")));
    await vi.waitFor(() => expect(sentServerInfoEnvelopes(socket)).toHaveLength(1));
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "shutdown_server_request",
          requestId: "shutdown-1",
        },
      }),
    );
    await Promise.resolve();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: expect.stringMatching(/^conn_/),
        transport: "relay",
        relayConnectionId: "relay-conn-1",
        clientId: "cid-control-log",
        sessionId: "mock-session-id",
        requestType: "shutdown_server_request",
        requestId: "shutdown-1",
        reason: "client_shutdown_rpc",
      }),
      "ws_control_rpc_received",
    );

    await server.close();
  });

  test("responds to top-level ping while provider diagnostic is still running", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-ping-during-provider-diagnostic",
    });

    const session = sessionMock.instances[0];
    const providerDiagnostic = holdNextSessionMessage(session);

    const sentBeforeDiagnostic = socket.sent.length;
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "slow-provider-diagnostic",
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(1);
    });

    socket.emit("message", JSON.stringify({ type: "ping" }));
    await Promise.resolve();

    expect(sentEnvelopes(socket).slice(sentBeforeDiagnostic)).toContainEqual({ type: "pong" });

    providerDiagnostic.finish();
    await Promise.resolve();
    await server.close();
  });

  test("routes later session requests while provider diagnostic is still running", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-session-request-during-provider-diagnostic",
    });

    const session = sessionMock.instances[0];
    const providerDiagnostic = holdNextSessionMessage(session);

    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "slow-provider-diagnostic",
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(1);
    });

    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "ping",
          requestId: "second-session-request",
          clientSentAt: Date.now(),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(2);
    });

    providerDiagnostic.finish();
    await Promise.resolve();
    await server.close();
  });

  test("sends rpc_error when an async session request fails", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-session-request-failure",
    });

    const session = sessionMock.instances[0];
    session.handleMessage.mockRejectedValueOnce(new Error("handler exploded"));

    const sentBeforeRequest = socket.sent.length;
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "failing-provider-diagnostic",
        },
      }),
    );

    await vi.waitFor(() => {
      expect(sentEnvelopes(socket).slice(sentBeforeRequest)).toContainEqual({
        type: "session",
        message: {
          type: "rpc_error",
          payload: {
            requestId: "failing-provider-diagnostic",
            requestType: "provider_diagnostic_request",
            error: "Invalid message: handler exploded",
            code: "invalid_message",
          },
        },
      });
    });

    await server.close();
  });

  test("reuses direct session when same clientId reconnects within grace window", async () => {
    const server = createServer();
    const clientId = "cid-direct-reconnect";

    const socket1 = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    const socket2 = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: socket2,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    await server.close();
  });

  test("reuses one session when switching from direct to relay with the same clientId", async () => {
    const server = createServer();
    const clientId = "cid-switch-path";

    const directSocket = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: directSocket,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    const relaySocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: relaySocket,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    const { onMessage } = session.args;
    expect(onMessage).toBeTypeOf("function");
    if (typeof onMessage === "function") {
      onMessage({
        type: "status",
        payload: { status: "ok" },
      });
    }

    expect(directSocket.sent.length).toBeGreaterThan(0);
    expect(relaySocket.sent.length).toBeGreaterThan(0);

    directSocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    relaySocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.cleanup).toHaveBeenCalledTimes(1);

    await server.close();
  });

  test("cleans up relay session when reconnect grace expires", async () => {
    const server = createServer();
    const clientId = "cid-relay-grace-expire";

    const socket1 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.cleanup).toHaveBeenCalledTimes(1);

    await server.close();
  });

  test("advertises current features in initial server_info", async () => {
    const server = createServer();
    const socket = new MockSocket();

    const serverInfo = await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-stable-project-identity",
    });

    expect(serverInfo.features?.stableProjectIdentity).toBe(true);
    expect(serverInfo.features?.canonicalSubmittedPrompts).toBe(true);
    expect(serverInfo.features?.providersSnapshotCwd).toBe(true);
    expect(serverInfo.features?.daemonToolsConfig).toBe(true);
    expect(serverInfo.features?.hopliteProvider).toBe(false);
    expect(serverInfo.features?.fxProvider).toBe(false);
    expect(serverInfo.features?.pluginLogs).toBe(true);
    expect(serverInfo.features?.pushNotificationPreferences).toBe(true);
    expect(serverInfo.features?.pushNotificationHidePreviews).toBe(true);
    expect(serverInfo.features?.workspaceMarkUnread).toBe(true);
    expect(serverInfo.features?.["terminal-input-mode-replay"]).toBe(true);
    expect(serverInfo.features?.["terminal-size-ownership"]).toBe(true);
    expect(serverInfo.features?.["terminal-palette-ownership"]).toBe(true);
    expect(serverInfo.features?.["terminal-grapheme-widths"]).toBe(true);
    expect(serverInfo.features?.agentMessageQueue).toBe(true);
    expect(serverInfo.features?.providerInstances).toBe(true);
    expect(serverInfo.features?.providerOrder).toBe(true);
    expect(serverInfo.features?.terminalCreateWithId).toBe(true);
    expect(serverInfo.features?.agentTurnIdentity).toBeUndefined();
    expect(serverInfo.permissions).toEqual(DAEMON_PERMISSIONS);
    await server.close();
  });

  test("includes voice capabilities in initial server_info when speech readiness exists", async () => {
    const speechReadiness = createReadySpeechReadinessSnapshot();
    const server = createServer({ speechReadiness });

    const socket = new MockSocket();
    const serverInfo = (await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-capabilities",
    })) as {
      version?: unknown;
      capabilities?: {
        voice?: {
          dictation?: { enabled?: unknown; reason?: unknown };
          voice?: { enabled?: unknown; reason?: unknown };
        };
      };
    };
    expect(serverInfo.version).toBe(TEST_DAEMON_VERSION);
    expect(serverInfo.capabilities?.voice?.dictation?.enabled).toBe(
      speechReadiness.dictation.enabled,
    );
    expect(serverInfo.capabilities?.voice?.dictation?.reason).toBe("");
    expect(serverInfo.capabilities?.voice?.voice?.enabled).toBe(
      speechReadiness.realtimeVoice.enabled,
    );
    expect(serverInfo.capabilities?.voice?.voice?.reason).toBe("");

    await server.close();
  });

  test("broadcasts updated server_info when capabilities change", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-broadcast",
    });
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(1);

    const speechReadiness = createReadySpeechReadinessSnapshot();
    server.publishSpeechReadiness(speechReadiness);
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    const secondEnvelope = sentServerInfoEnvelopes(socket)[1];
    const secondPayload = parseServerInfoStatusPayload(secondEnvelope.message?.payload);
    expect(secondPayload?.capabilities?.voice?.dictation.enabled).toBe(true);
    expect(secondPayload?.capabilities?.voice?.voice.enabled).toBe(true);

    // Same readiness should not produce another server_info broadcast.
    server.publishSpeechReadiness(speechReadiness);
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    await server.close();
  });

  test("includes temporary retry guidance while models are downloading", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-download-guidance",
    });
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(1);

    server.publishSpeechReadiness(createDownloadInProgressSpeechReadinessSnapshot());
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    const envelope = sentServerInfoEnvelopes(socket)[1];
    const payload = parseServerInfoStatusPayload(envelope.message?.payload);
    expect(payload?.capabilities?.voice?.dictation.enabled).toBe(true);
    expect(payload?.capabilities?.voice?.voice.enabled).toBe(true);
    expect(payload?.capabilities?.voice?.dictation.reason).toContain("Try again in a few minutes.");
    expect(payload?.capabilities?.voice?.voice.reason).toContain("Try again in a few minutes.");

    await server.close();
  });

  test("routes inbound terminal frames to session.handleBinaryFrame", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-inbound",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket.emit(
      "message",
      Buffer.from(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 9,
          payload: new TextEncoder().encode("ls\r"),
        }),
      ),
    );
    expect(session.handleBinaryFrame).toHaveBeenCalledTimes(1);
    const { frame } = BinaryFrameSchema.parse(session.handleBinaryFrame.mock.calls[0]?.[0]);
    expect(frame.opcode).toBe(TerminalStreamOpcode.Input);
    expect(frame.slot).toBe(9);
    expect(new TextDecoder().decode(frame.payload)).toBe("ls\r");

    await server.close();
  });

  test("sends status error when async binary frame handling fails", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-inbound-failure",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];
    session.handleBinaryFrame.mockRejectedValueOnce(new Error("binary exploded"));

    const sentBeforeFrame = socket.sent.length;
    socket.emit(
      "message",
      Buffer.from(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 11,
          payload: new TextEncoder().encode("pwd\r"),
        }),
      ),
    );

    await vi.waitFor(() => {
      expect(sentEnvelopes(socket).slice(sentBeforeFrame)).toContainEqual({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "error",
            message: "Invalid message: binary exploded",
          },
        },
      });
    });

    await server.close();
  });

  test("sends outbound terminal frames from session over websocket", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-outbound",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    const { onBinaryMessage } = session.args;
    expect(onBinaryMessage).toBeTypeOf("function");
    if (typeof onBinaryMessage === "function") {
      onBinaryMessage(new Uint8Array([TerminalStreamOpcode.Output, 12, 0x6f, 0x6b]));
    }

    const terminalFrames = sentTerminalFrames(socket);
    expect(terminalFrames).toHaveLength(1);
    const frame = terminalFrames[0];
    expect(frame.opcode).toBe(TerminalStreamOpcode.Output);
    expect(frame.slot).toBe(12);
    expect(new TextDecoder().decode(frame.payload ?? new Uint8Array())).toBe("ok");

    await server.close();
  });

  test("derives isSourceLocalClient only for direct non-routed loopback sockets", async () => {
    const server = createServer();

    const loopbackSocket = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: loopbackSocket,
      clientId: "cid-local-loopback",
    });

    const externalIpSocket = new MockSocket();
    await asInternals<WebSocketServerInternals>(server).attachSocket(externalIpSocket, {
      ...createDirectRequest(),
      socket: { remoteAddress: "203.0.113.10" },
    });
    externalIpSocket.emit("message", JSON.stringify(createHelloMessage("cid-direct-external")));
    await vi.waitFor(() => expect(externalIpSocket.sent.length).toBeGreaterThan(0));

    const relaySocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: relaySocket,
      clientId: "cid-relay-external",
    });

    const localIpcSocket = new MockSocket();
    await asInternals<WebSocketServerInternals>(server).attachSocket(localIpcSocket, {
      headers: createDirectRequest().headers,
      socket: {},
      url: "/ws",
    });
    localIpcSocket.emit("message", JSON.stringify(createHelloMessage("cid-local-ipc")));
    await vi.waitFor(() => expect(localIpcSocket.sent.length).toBeGreaterThan(0));

    expect(sessionMock.instances).toHaveLength(4);
    const [loopbackSession, externalSession, relaySession, ipcSession] = sessionMock.instances;
    expect(loopbackSession?.args.isSourceLocalClient?.(loopbackSocket)).toBe(true);
    expect(externalSession?.args.isSourceLocalClient?.(externalIpSocket)).toBe(false);
    expect(relaySession?.args.isSourceLocalClient?.(relaySocket)).toBe(false);
    expect(ipcSession?.args.isSourceLocalClient?.(localIpcSocket)).toBe(false);

    // Loopback with proxy forwarding headers or non-loopback Host must also return false.
    for (const headerName of [
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-real-ip",
    ]) {
      const proxiedSocket = new MockSocket();
      await asInternals<WebSocketServerInternals>(server).attachSocket(proxiedSocket, {
        headers: {
          ...createDirectRequest().headers,
          [headerName]: "203.0.113.42",
        },
        socket: { remoteAddress: "127.0.0.1" },
        url: "/ws",
      });
      proxiedSocket.emit("message", JSON.stringify(createHelloMessage(`cid-proxy-${headerName}`)));
      await vi.waitFor(() => expect(proxiedSocket.sent.length).toBeGreaterThan(0));
      const session = sessionMock.instances.at(-1);
      expect(session?.args.isSourceLocalClient?.(proxiedSocket), headerName).toBe(false);
    }

    const remoteHostSocket = new MockSocket();
    await asInternals<WebSocketServerInternals>(server).attachSocket(remoteHostSocket, {
      headers: {
        ...createDirectRequest().headers,
        host: "devbox.example.com:6767",
      },
      socket: { remoteAddress: "127.0.0.1" },
      url: "/ws",
    });
    remoteHostSocket.emit("message", JSON.stringify(createHelloMessage("cid-non-loopback-host")));
    await vi.waitFor(() => expect(remoteHostSocket.sent.length).toBeGreaterThan(0));
    expect(sessionMock.instances.at(-1)?.args.isSourceLocalClient?.(remoteHostSocket)).toBe(false);

    // Spoofing isLocalClient: true from a relay/external/proxied socket still results in isLocalClient: false.
    const { AuthenticationSession } = await import("./authentication/internal/session.js");
    const { AuthenticationService } = await import("./authentication/index.js");
    const authService = new AuthenticationService();
    let observedLocalClient: boolean | undefined;
    authService.registerSource({
      id: "spoof-check",
      label: "Spoof check",
      methods: [{ id: "default", label: "Default" }],
      async status() {
        return { status: "sign_in_required", reason: "missing" };
      },
      async authenticate(_method, flow) {
        observedLocalClient = flow.isLocalClient;
        await flow.commit(async () => {});
      },
      async disconnect() {},
    });
    const authSession = new AuthenticationSession({
      service: authService,
      owner: "owner-spoof",
      delivery: new SessionDelivery(() => {}),
      emit: () => {},
      isSourceLocalClient: (source) =>
        Boolean(
          relaySession?.args.isSourceLocalClient &&
          (relaySession.args.isSourceLocalClient as (s?: object) => boolean)(source),
        ),
    });
    await authSession.handle(
      {
        type: "authentication.start.request",
        requestId: "req-spoof",
        sourceId: "spoof-check",
        methodId: "default",
        isLocalClient: true,
      },
      relaySocket,
    );
    await vi.waitFor(() => expect(observedLocalClient).toBe(false));
    authService.close();

    // Real verified owner IPC socket (via startOwnerListener / isOwnerSocket) returns true.
    if (process.platform !== "win32") {
      const { createServer: createHttpServer } = await import("node:http");
      const { createConnection } = await import("node:net");
      const { startOwnerListener } = await import("./owner-ipc.js");
      const ownerRoot = await createTempDir("p-ws-owner-");
      const httpServer = createHttpServer();
      const listener = await startOwnerListener(ownerRoot, httpServer, { env: {} });
      try {
        expect(listener).not.toBeNull();
        const serverSocketPromise = new Promise<import("node:net").Socket>((resolve) => {
          httpServer.once("connection", resolve);
        });
        const clientConn = createConnection(listener!.endpoint);
        const ownerNetSocket = await serverSocketPromise;
        const ownerWs = Object.assign(new MockSocket(), {
          pause() {},
          resume() {},
        });
        await (
          server as unknown as {
            attachAuthenticatedSocket(ws: unknown, req: unknown): Promise<void>;
          }
        ).attachAuthenticatedSocket(ownerWs, {
          headers: createDirectRequest().headers,
          socket: ownerNetSocket,
          url: "/ws",
        });
        ownerWs.emit("message", JSON.stringify(createHelloMessage("cid-real-owner-ipc")));
        await vi.waitFor(() => expect(ownerWs.sent.length).toBeGreaterThan(0));
        expect(sessionMock.instances.at(-1)?.args.isSourceLocalClient?.(ownerWs)).toBe(true);
        clientConn.destroy();
        ownerNetSocket.destroy();
      } finally {
        await listener?.close();
      }
    }

    await server.close();
  });
});

describe("socket release error handling", () => {
  beforeEach(() => {
    sessionMock.instances.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function trackUnhandledRejections(): {
    flushAndStop: () => Promise<unknown[]>;
    stop: () => void;
  } {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    const stop = () => {
      process.off("unhandledRejection", onUnhandledRejection);
    };
    return {
      stop,
      async flushAndStop() {
        try {
          // Let Node's microtask checkpoint flush any pending rejection events before checking.
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        } finally {
          stop();
        }
        return unhandled;
      },
    };
  }

  test("handles session.cleanup rejection on socket close without unhandledRejection and finishes plugin cleanup", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();
    const cleanupError = new Error("session cleanup failed on close");
    const rejections = trackUnhandledRejections();

    try {
      const attachment = await server.attachPluginSocket("cleanup-close", socket);
      socket.emit("message", JSON.stringify(createHelloMessage("plugin:cleanup-close")));
      await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

      const session = sessionMock.instances[0];
      session.cleanup.mockRejectedValueOnce(cleanupError);

      socket.emit("close", 1000, "plugin stopped");
      await vi.waitFor(() => expect(session.cleanup).toHaveBeenCalledOnce());
      const unhandled = await rejections.flushAndStop();

      expect(unhandled).toEqual([]);
      await attachment.closed;
      expect(server.listSessions()).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: cleanupError }),
        expect.any(String),
      );
    } finally {
      rejections.stop();
      await server.close();
    }
  });

  test("handles session.cleanup rejection on socket error without unhandledRejection and finishes plugin cleanup", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();
    const socketError = new Error("ECONNRESET");
    const cleanupError = new Error("session cleanup failed on error");
    const rejections = trackUnhandledRejections();

    try {
      const attachment = await server.attachPluginSocket("cleanup-error", socket);
      socket.emit("message", JSON.stringify(createHelloMessage("plugin:cleanup-error")));
      await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

      const session = sessionMock.instances[0];
      session.cleanup.mockRejectedValueOnce(cleanupError);

      socket.emit("error", socketError);
      await vi.waitFor(() => expect(session.cleanup).toHaveBeenCalledOnce());
      const unhandled = await rejections.flushAndStop();

      expect(unhandled).toEqual([]);
      await attachment.closed;
      expect(server.listSessions()).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith({ err: socketError }, "Client error");
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: cleanupError }),
        expect.any(String),
      );
    } finally {
      rejections.stop();
      await server.close();
    }
  });

  test("handles transport.flushInbound rejection on socket close and still closes transport and detaches socket", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();
    const flushError = new Error("flushInbound failed on close");
    const rejections = trackUnhandledRejections();

    try {
      const attachment = await server.attachPluginSocket("flush-close", socket);
      socket.emit("message", JSON.stringify(createHelloMessage("plugin:flush-close")));
      await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

      const session = sessionMock.instances[0];
      const flushSpy = vi
        .spyOn(FrameTransport.prototype, "flushInbound")
        .mockRejectedValueOnce(flushError);
      const closeSpy = vi.spyOn(FrameTransport.prototype, "close");

      socket.emit("close", 1006, "");
      await vi.waitFor(() => expect(flushSpy).toHaveBeenCalledOnce());
      const unhandled = await rejections.flushAndStop();

      expect(unhandled).toEqual([]);
      await attachment.closed;
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(session.cleanup).toHaveBeenCalledOnce();
      expect(server.listSessions()).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: flushError }),
        expect.any(String),
      );
    } finally {
      rejections.stop();
      await server.close();
    }
  });

  test("handles transport.flushInbound rejection on socket error and still closes transport and detaches socket", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();
    const socketError = new Error("socket reset");
    const flushError = new Error("flushInbound failed on error");
    const rejections = trackUnhandledRejections();

    try {
      const attachment = await server.attachPluginSocket("flush-error", socket);
      socket.emit("message", JSON.stringify(createHelloMessage("plugin:flush-error")));
      await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

      const session = sessionMock.instances[0];
      const flushSpy = vi
        .spyOn(FrameTransport.prototype, "flushInbound")
        .mockRejectedValueOnce(flushError);
      const closeSpy = vi.spyOn(FrameTransport.prototype, "close");

      socket.emit("error", socketError);
      await vi.waitFor(() => expect(flushSpy).toHaveBeenCalledOnce());
      const unhandled = await rejections.flushAndStop();

      expect(unhandled).toEqual([]);
      await attachment.closed;
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(session.cleanup).toHaveBeenCalledOnce();
      expect(server.listSessions()).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith({ err: socketError }, "Client error");
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: flushError }),
        expect.any(String),
      );
    } finally {
      rejections.stop();
      await server.close();
    }
  });

  test("handles session.cleanup rejection when reconnect grace timeout expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();
    const cleanupError = new Error("session cleanup failed after grace timeout");
    const rejections = trackUnhandledRejections();

    try {
      await attachRelayAndHello({
        server,
        socket,
        clientId: "cid-grace-cleanup-error",
      });
      await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

      const session = sessionMock.instances[0];
      session.cleanup.mockRejectedValueOnce(cleanupError);

      socket.emit("close", 1006, "");
      await vi.advanceTimersByTimeAsync(90_000);
      await vi.waitFor(() => expect(session.cleanup).toHaveBeenCalledOnce());
      const unhandled = await rejections.flushAndStop();

      expect(unhandled).toEqual([]);
      expect(server.listSessions()).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: cleanupError }),
        expect.any(String),
      );
    } finally {
      rejections.stop();
      await server.close();
    }
  });
});
