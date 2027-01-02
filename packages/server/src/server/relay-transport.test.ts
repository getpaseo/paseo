import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import pino from "pino";
import { startRelayTransport } from "./relay-transport";

function createMockLogger() {
  const messages: { level: "debug" | "info" | "warn" | "error"; args: unknown[] }[] = [];
  const logger = {
    messages,
    child: () => logger,
    debug: (...args: unknown[]) => messages.push({ level: "debug", args }),
    info: (...args: unknown[]) => messages.push({ level: "info", args }),
    warn: (...args: unknown[]) => messages.push({ level: "warn", args }),
    error: (...args: unknown[]) => messages.push({ level: "error", args }),
  };
  return logger;
}

type TestLogger = ReturnType<typeof createMockLogger>;

function hasLogMessage(logger: TestLogger, level: "info" | "warn", message: string): boolean {
  return logger.messages.some((entry) => {
    return entry.level === level && entry.args.some((arg) => arg === message);
  });
}

class FakeRelayWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState = FakeRelayWebSocket.CONNECTING;
  sent: Array<string | Uint8Array | ArrayBuffer> = [];
  terminateCalls = 0;
  pingCalls = 0;
  deferSendCompletion = false;
  deferTerminateClose = false;
  ignoresClose = false;
  onSend: ((data: string | Uint8Array | ArrayBuffer) => void) | null = null;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  private readonly pendingSendCallbacks: Array<(error?: Error) => void> = [];

  constructor(readonly url: string) {}

  on(event: string, listener: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(listener);
    this.listeners.set(event, handlers);
  }

  once(event: string, listener: (...args: unknown[]) => void) {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      listener(...args);
    };
    this.on(event, wrapped);
  }

  close(code?: number, reason?: string) {
    if (this.ignoresClose) return;
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", code ?? 1000, reason ?? "");
  }

  terminate() {
    this.terminateCalls += 1;
    this.readyState = FakeRelayWebSocket.CLOSED;
    if (this.deferTerminateClose) return;
    this.emit("close", 1006, "");
  }

  emitDeferredClose(code = 1006, reason = "") {
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", code, reason);
  }

  send(data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) {
    if (this.readyState !== FakeRelayWebSocket.OPEN) {
      throw new Error(`WebSocket not open (readyState=${this.readyState})`);
    }
    this.sent.push(data);
    this.onSend?.(data);
    if (!callback) return;
    if (this.deferSendCompletion) {
      this.pendingSendCallbacks.push(callback);
      return;
    }
    callback();
  }

  completeNextSend() {
    this.pendingSendCallbacks.shift()?.();
  }

  ping() {
    if (this.readyState !== FakeRelayWebSocket.OPEN) {
      throw new Error(`WebSocket not open (readyState=${this.readyState})`);
    }
    this.pingCalls += 1;
  }

  fail(error: Error) {
    this.emit("error", error);
    this.close(1006);
  }

  open() {
    this.readyState = FakeRelayWebSocket.OPEN;
    this.emit("open");
  }

  message(data: unknown, isBinary = data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    this.emit("message", data, isBinary);
  }

  pong() {
    this.emit("pong");
  }

  private off(event: string, listener: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      handlers.filter((handler) => handler !== listener),
    );
  }

  private emit(event: string, ...args: unknown[]) {
    const handlers = this.listeners.get(event) ?? [];
    for (const handler of handlers.slice()) {
      handler(...args);
    }
  }
}

function createFakeWebSockets() {
  const sockets: FakeRelayWebSocket[] = [];
  return {
    sockets,
    createWebSocket(url: string) {
      const socket = new FakeRelayWebSocket(url);
      sockets.push(socket);
      return socket;
    },
  };
}

describe("relay-transport control lifecycle", () => {
  const controllers: Array<{ stop: () => Promise<void> }> = [];
  let relay: ReturnType<typeof createFakeWebSockets>;
  let attached: unknown[];

  beforeEach(() => {
    relay = createFakeWebSockets();
    attached = [];
  });

  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.stop()));
    controllers.length = 0;
    vi.useRealTimers();
  });

  test("logs relay_control_connected only after first valid control message", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    expect(control).toBeDefined();

    control.open();
    expect(hasLogMessage(logger, "info", "relay_control_connected")).toBe(false);
    expect(control.pingCalls).toBeGreaterThan(0);

    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(hasLogMessage(logger, "info", "relay_control_connected")).toBe(true);
  });

  test("terminates and reconnects when control socket opens but never becomes ready", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const firstControl = relay.sockets[0];
    firstControl.open();

    vi.advanceTimersByTime(8_000);
    expect(hasLogMessage(logger, "warn", "relay_control_ready_timeout_terminating")).toBe(true);
    expect(firstControl.terminateCalls).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(relay.sockets.length).toBeGreaterThanOrEqual(2);
  });

  test("terminates stale control sockets in under one minute", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    logger.messages.length = 0;

    vi.advanceTimersByTime(40_000);
    expect(hasLogMessage(logger, "warn", "relay_control_stale_terminating")).toBe(true);
    expect(control.terminateCalls).toBe(1);
  });

  test("passes stable relay external session metadata when attaching data socket", async () => {
    const logger = createMockLogger();
    const attachedSockets: unknown[] = [];
    const attachedMetadata: unknown[] = [];
    const attachSocket = async (socket: unknown, metadata: unknown) => {
      attachedSockets.push(socket);
      attachedMetadata.push(metadata);
    };
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket,
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    const dataSocket = relay.sockets[1];
    expect(dataSocket).toBeDefined();
    dataSocket.open();

    await Promise.resolve();

    expect(attachedSockets).toEqual([dataSocket]);
    expect(attachedMetadata).toEqual([
      {
        transport: "relay",
        externalSessionKey: "session:clt_test",
        relayConnectionId: "clt_test",
      },
    ]);
  });

  test("uses relayUseTls for control and data socket URLs", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "[::1]:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    expect(relay.sockets[0]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
    expect(relay.sockets[1]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
  });

  test("never logs raw relay URLs on timeouts or disconnects", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_secret_slot",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const firstControl = relay.sockets[0];
    firstControl.open();
    vi.advanceTimersByTime(8_000);

    vi.advanceTimersByTime(1_000);
    const secondControl = relay.sockets[1];
    secondControl.open();
    secondControl.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    secondControl.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));
    const dataSocket = relay.sockets[2];
    dataSocket.open();
    dataSocket.close(1006, "dropped");

    vi.advanceTimersByTime(40_000);

    const serializedLogs = JSON.stringify(logger.messages);
    expect(serializedLogs).not.toContain("wss://");
    expect(serializedLogs).not.toContain("srv_secret_slot");
    expect(serializedLogs).not.toContain('"url"');
  });

  function startTransport() {
    const controller = startRelayTransport({
      logger: createMockLogger() as unknown as pino.Logger,
      attachSocket: async (socket) => {
        attached.push(socket);
      },
      relayEndpoint: "relay.example.test:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);
    return controller;
  }

  test("reports connecting, connected, reconnecting, then connected again", () => {
    vi.useFakeTimers();
    const controller = startTransport();
    expect(controller.status()).toEqual({ state: "connecting", lastError: null });

    const first = relay.sockets[0];
    first.open();
    expect(controller.status().state).toBe("connecting");
    first.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(controller.status()).toEqual({ state: "connected", lastError: null });

    first.close(1012, "Restarting");
    expect(controller.status()).toEqual({
      state: "reconnecting",
      lastError: "Relay closed the connection: Restarting (1012)",
    });

    vi.advanceTimersByTime(1_000);
    const second = relay.sockets[1];
    second.open();
    second.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(controller.status()).toEqual({ state: "connected", lastError: null });
  });

  test("reports why a relay cannot be reached", () => {
    vi.useFakeTimers();
    const controller = startTransport();

    relay.sockets[0].fail(new Error("connect ECONNREFUSED 127.0.0.1:9"));

    expect(controller.status()).toEqual({
      state: "error",
      lastError: "connect ECONNREFUSED 127.0.0.1:9",
    });
  });

  test("stopping cuts off a client connection that is still opening and leaves no timer", async () => {
    vi.useFakeTimers();
    const controller = startTransport();
    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: ["clt_test"] }));
    const opening = relay.sockets[1];

    await controller.stop();

    expect(opening.terminateCalls).toBe(1);
    expect(control.readyState).toBe(FakeRelayWebSocket.CLOSED);
    expect(vi.getTimerCount()).toBe(0);
    opening.open();
    expect(attached).toEqual([]);
  });

  test("stopping cuts off a relay that does not answer the close", async () => {
    vi.useFakeTimers();
    const controller = startTransport();
    const control = relay.sockets[0];
    control.open();
    control.ignoresClose = true;

    const stopped = controller.stop();
    expect(control.terminateCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await stopped;

    expect(control.terminateCalls).toBe(1);
  });

  test("stopping clears pending data-socket open timers immediately without waiting for close", async () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async (socket) => {
        attached.push(socket);
      },
      relayEndpoint: "relay.example.test:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: ["clt_test"] }));
    const opening = relay.sockets[1];
    opening.deferTerminateClose = true;

    const stopping = controller.stop();

    expect(opening.terminateCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(15_000);
    expect(opening.terminateCalls).toBe(1);
    expect(hasLogMessage(logger, "warn", "relay_data_open_timeout_terminating")).toBe(false);

    opening.emitDeferredClose();
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
  });

  test("stopping clears pending data-socket open timers after a client disconnects before opening", async () => {
    vi.useFakeTimers();
    const controller = startTransport();
    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));
    const opening = relay.sockets[1];
    opening.ignoresClose = true;

    control.message(JSON.stringify({ type: "disconnected", connectionId: "clt_test" }));
    await controller.stop();

    expect(vi.getTimerCount()).toBe(0);
  });

  test("unrefs control ready, keepalive, data open, reconnect, and stop grace timers", async () => {
    const countRefdTimeouts = () =>
      process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;

    const before = countRefdTimeouts();
    const controller = startTransport();

    const control = relay.sockets[0];
    control.open();
    expect(countRefdTimeouts()).toBe(before);

    control.message(JSON.stringify({ type: "sync", connectionIds: ["clt_opening", "clt_open"] }));
    expect(countRefdTimeouts()).toBe(before);

    const openDataSocket = relay.sockets[2];
    openDataSocket.open();
    openDataSocket.ignoresClose = true;

    control.close(1012, "Restarting");
    expect(countRefdTimeouts()).toBe(before);

    const stopping = controller.stop();
    expect(countRefdTimeouts()).toBe(before);

    openDataSocket.terminate();
    await stopping;
    expect(countRefdTimeouts()).toBe(before);
  });
});
