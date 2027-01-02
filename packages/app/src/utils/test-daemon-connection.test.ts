import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClientConfig } from "@getpaseo/client/internal/daemon-client";
import {
  DaemonAuthenticationError,
  DaemonHelloRejectedError,
} from "@getpaseo/client/internal/daemon-client";
import type { RelaySocketState } from "@getpaseo/client/internal/daemon-client-transport-types";
import type { DaemonConnectionDependencies, DaemonProbeClient } from "./test-daemon-connection";
import { createHostLogger } from "@/runtime/host-logger";
import { createDeferred, type Deferred } from "@/test-utils/deferred";

interface HeldConnect {
  /** The host has admitted the client, which has not finished connecting yet. */
  admitted: boolean;
  started: Deferred;
  answer: Deferred;
}

class FakeDaemonClient implements DaemonProbeClient {
  readonly lastError: string | null;
  private connected = false;

  constructor(
    private readonly probe: FakeDaemonProbe,
    readonly config: DaemonClientConfig,
  ) {
    this.lastError = probe.nextLastError;
  }

  async connect(): Promise<void> {
    for (const state of this.probe.nextRelaySocket) this.config.e2ee?.onRelaySocket?.(state);
    if (this.probe.nextConnectError) {
      throw this.probe.nextConnectError;
    }
    const held = this.probe.held;
    if (held?.admitted) this.connected = true;
    if (held) {
      held.started.resolve();
      await held.answer.promise;
    }
    this.connected = true;
  }

  getLastServerInfoMessage() {
    if (!this.connected) return null;
    return {
      serverId: "srv_probe_test",
      hostname: "probe-host",
    };
  }

  async close(): Promise<void> {
    this.connected = false;
    this.probe.closedClients.push(this);
  }
}

class FakeDaemonProbe {
  diagnosticLines: string[] = [];
  createdClients: FakeDaemonClient[] = [];
  closedClients: FakeDaemonClient[] = [];
  clientIdsRequested = 0;
  nextConnectError: Error | null = null;
  nextLastError: string | null = null;
  nextRelaySocket: RelaySocketState[] = [];
  held: HeldConnect | null = null;

  readonly deps: DaemonConnectionDependencies<FakeDaemonClient> = {
    createLogger: (readServerId) => {
      const capture = (...values: unknown[]) => {
        this.diagnosticLines.push(values.map(String).join(" "));
      };
      return createHostLogger(readServerId, { log: capture, warn: capture, error: capture });
    },
    getClientId: async () => {
      this.clientIdsRequested += 1;
      return "cid_shared_probe_test";
    },
    resolveAppVersion: () => null,
    createDesktopTransportFactory: () => null,
    buildDesktopTransportUrl: (target) => {
      if (target.transportType === "ssh") {
        return `paseo+desktop://ssh?host=${encodeURIComponent(target.host)}`;
      }
      return `paseo+desktop://${target.transportType}?path=${encodeURIComponent(target.transportPath)}`;
    },
    createClient: (config) => {
      const client = new FakeDaemonClient(this, config);
      this.createdClients.push(client);
      return client;
    },
  };

  failNextConnection(error: Error, lastError: string | null): void {
    this.nextConnectError = error;
    this.nextLastError = lastError;
  }

  /** The next `connect()` stays open until the test answers it. */
  holdConnect({ admitted }: { admitted: boolean }): HeldConnect {
    this.held = { admitted, started: createDeferred(), answer: createDeferred() };
    return this.held;
  }

  createdConfigs(): DaemonClientConfig[] {
    return this.createdClients.map((client) => client.config);
  }
}

describe("test-daemon-connection connectToDaemon", () => {
  let probe: FakeDaemonProbe;

  beforeEach(() => {
    vi.stubGlobal("__DEV__", false);
    probe = new FakeDaemonProbe();
  });

  it.each([undefined, "srv_probe_test"])(
    "logs learned host identity on an adopted probe initially given %s",
    async (serverId) => {
      const { connectToDaemon } = await import("./test-daemon-connection");
      const result = await connectToDaemon(
        { id: "direct:test", type: "directTcp", endpoint: "localhost:6767" },
        { serverId },
        probe.deps,
      );
      try {
        result.client.config.logger!.error({ err: new Error("socket closed") }, "connection_error");
        const record = JSON.parse(probe.diagnosticLines[0]!.slice("connection_error ".length));
        expect(record.serverId).toBe("srv_probe_test");
        expect(record.err.message).toBe("socket closed");
        await result.client.close();
        expect(result.client.getLastServerInfoMessage()).toBeNull();
        result.client.config.logger!.error({ err: new Error("disconnected") }, "connection_error");
        const closedRecord = JSON.parse(
          probe.diagnosticLines[1]!.slice("connection_error ".length),
        );
        expect(closedRecord.serverId).toBe("srv_probe_test");
        expect(closedRecord.err.message).toBe("disconnected");
      } finally {
        await result.client.close();
      }
    },
  );

  it.each([
    { id: "direct:lan:6767", type: "directTcp" as const, endpoint: "lan:6767" },
    {
      id: "relay:test",
      type: "relay" as const,
      relayEndpoint: "relay.paseo.sh:443",
      daemonPublicKeyB64: "pubkey",
    },
  ])("adoptable $type probe clients use the app WebSocket factory", async (connection) => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const { createAppWebSocketFactory } = await import("@/runtime/websocket-factory");
    const result = await connectToDaemon(connection, { serverId: "srv_probe_test" }, probe.deps);
    try {
      expect(result.client.config.webSocketFactory).toBe(createAppWebSocketFactory());
    } finally {
      await result.client.close();
    }
  });

  const lanConnection = { id: "direct:lan:6767", type: "directTcp" as const, endpoint: "lan:6767" };

  it("closes a probe aborted while it waits for the host", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const held = probe.holdConnect({ admitted: false });
    const ended = new AbortController();
    const connecting = connectToDaemon(lanConnection, { signal: ended.signal }, probe.deps);
    await held.started.promise;

    ended.abort();

    await expect(connecting).rejects.toThrow("Connection attempt ended");
    expect(probe.closedClients).toEqual(probe.createdClients);
  });

  it("keeps a probe aborted after the host admitted it", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const held = probe.holdConnect({ admitted: true });
    const ended = new AbortController();
    const connecting = connectToDaemon(lanConnection, { signal: ended.signal }, probe.deps);
    await held.started.promise;

    ended.abort();
    held.answer.resolve();

    const result = await connecting;
    expect(result.serverId).toBe("srv_probe_test");
    expect(probe.closedClients).toEqual([]);
    await result.client.close();
  });

  it("reuses the app clientId for direct connections", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const first = await connectToDaemon(
      {
        id: "direct:lan:6767",
        type: "directTcp",
        endpoint: "lan:6767",
      },
      undefined,
      probe.deps,
    );
    await first.client.close();

    const second = await connectToDaemon(
      {
        id: "direct:lan:6767",
        type: "directTcp",
        endpoint: "lan:6767",
      },
      undefined,
      probe.deps,
    );
    await second.client.close();

    const [firstConfig, secondConfig] = probe.createdConfigs();
    expect(firstConfig?.clientId).toBe("cid_shared_probe_test");
    expect(secondConfig?.clientId).toBe("cid_shared_probe_test");
    expect(probe.clientIdsRequested).toBe(2);
  });

  it("keeps direct TCP probes on the renderer WebSocket", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const deps = {
      ...probe.deps,
      createWebSocketTransportFactory: () => {
        throw new Error("Direct TCP must not use the desktop WebSocket bridge");
      },
    };

    const result = await connectToDaemon(
      {
        id: "direct:lan:6767",
        type: "directTcp",
        endpoint: "lan:6767",
      },
      undefined,
      deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.transportFactory).toBeUndefined();
  });

  it("keeps the bundle cache factory on a probe client that the host runtime can adopt", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const createPluginClientBundleStore = () => ({
      sha256: async () => "",
      async load() {
        return [];
      },
      async replace() {},
    });
    const { client } = await connectToDaemon(
      { id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" },
      { createPluginClientBundleStore },
      probe.deps,
    );
    expect(client.config.createPluginClientBundleStore).toBe(createPluginClientBundleStore);
    await client.close();
  });

  it("encodes the local socket target into the client config", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const result = await connectToDaemon(
      {
        id: "socket:/tmp/paseo.sock",
        type: "directSocket",
        path: "/tmp/paseo.sock",
      },
      undefined,
      probe.deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.url).toBe("paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock");
  });

  it("uses the desktop transport for Remote SSH connections", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const transportFactory = vi.fn();
    const result = await connectToDaemon(
      {
        id: "ssh:deploy%40example.com:2222:%2Fkeys%2Fpaseo",
        type: "remoteSsh",
        host: "deploy@example.com",
        sshPort: 2222,
        daemonPort: 7777,
      },
      undefined,
      {
        ...probe.deps,
        createDesktopTransportFactory: () => transportFactory,
      },
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]).toMatchObject({
      url: "paseo+desktop://ssh?host=deploy%40example.com",
      transportFactory,
    });
  });

  it("passes the host password into the client config", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const result = await connectToDaemon(
      {
        id: "direct:lan:6767",
        type: "directTcp",
        endpoint: "lan:6767",
      },
      { password: "shared-secret" },
      probe.deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.password).toBe("shared-secret");
  });

  it("passes performance tracing into the connected client", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const trace = {
      isEnabled: () => true,
      beginSection: vi.fn(),
      endSection: vi.fn(),
    };
    const result = await connectToDaemon(
      {
        id: "direct:lan:6767",
        type: "directTcp",
        endpoint: "lan:6767",
      },
      { trace },
      probe.deps,
    );
    await result.client.close();

    expect(probe.createdConfigs()[0]?.trace).toBe(trace);
  });

  it("uses relay TLS from the stored connection", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    const tlsResult = await connectToDaemon(
      {
        id: "relay:wss:[::1]:443",
        type: "relay",
        relayEndpoint: "[::1]:443",
        useTls: true,
        daemonPublicKeyB64: "pubkey",
      },
      { serverId: "srv_probe_test" },
      probe.deps,
    );
    await tlsResult.client.close();

    const plainResult = await connectToDaemon(
      {
        id: "relay:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: false,
        daemonPublicKeyB64: "pubkey",
      },
      { serverId: "srv_probe_test" },
      probe.deps,
    );
    await plainResult.client.close();

    expect(probe.createdConfigs()[0]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
    expect(probe.createdConfigs()[1]?.url).toMatch(/^ws:\/\/relay\.paseo\.sh:443\/ws\?/);
  });

  it("surfaces auth rejection as an incorrect password", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    probe.failNextConnection(
      new DaemonAuthenticationError("incorrect_password"),
      "Transport closed (code 4001)",
    );

    await expect(
      connectToDaemon(
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
        { password: "wrong-secret" },
        probe.deps,
      ),
    ).rejects.toMatchObject({
      message: "Incorrect password",
      authFailureReason: "incorrect_password",
      helloRejection: { reason: "incorrect_password", accepts: ["password"] },
    });
  });

  it("propagates non-password hello.rejected refusals via getConnectionHelloRejection", async () => {
    const { connectToDaemon, getConnectionAuthFailureReason, getConnectionHelloRejection } =
      await import("./test-daemon-connection");
    probe.failNextConnection(
      new DaemonHelloRejectedError({
        reason: "pairing_required",
        accepts: ["invite"],
        message: "Pair again",
      }),
      "Connection refused (pairing_required)",
    );

    const error = await connectToDaemon(
      {
        id: "direct:lan:6767",
        type: "directTcp",
        endpoint: "lan:6767",
      },
      {},
      probe.deps,
    ).catch((caught: unknown) => caught);

    expect(getConnectionAuthFailureReason(error)).toBeNull();
    expect(getConnectionHelloRejection(error)).toEqual({
      reason: "pairing_required",
      accepts: ["invite"],
      message: "Pair again",
    });
  });

  it("keeps generic transport failures generic when a password was supplied", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    probe.failNextConnection(new Error("Transport error"), "Transport error");

    await expect(
      connectToDaemon(
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
        { password: "shared-secret" },
        probe.deps,
      ),
    ).rejects.toMatchObject({
      message: "Transport error",
    });
  });

  const relayConnection = {
    id: "relay:relay.paseo.sh:443",
    type: "relay" as const,
    relayEndpoint: "relay.paseo.sh:443",
    daemonPublicKeyB64: "pubkey",
  };

  it.each<{ name: string; socket: RelaySocketState[]; message: string; connectFailed: boolean }>([
    {
      name: "a relay whose TLS connection closes was never connected",
      socket: ["dialing"],
      message: "The operation couldn’t be completed. (OSStatus error -9806.)",
      connectFailed: true,
    },
    {
      name: "a relay that opened but has no host behind it was connected",
      socket: ["dialing", "open"],
      message: "Transport closed (code 1012)",
      connectFailed: false,
    },
    {
      name: "a failure before the relay was dialed says nothing about it",
      socket: [],
      message: "Device key unavailable",
      connectFailed: false,
    },
  ])("$name", async ({ socket, message, connectFailed }) => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    probe.nextRelaySocket = socket;
    probe.failNextConnection(new Error(message), message);

    await expect(
      connectToDaemon(relayConnection, { serverId: "srv_probe_test" }, probe.deps),
    ).rejects.toMatchObject({ message, relayConnectFailed: connectFailed });
  });

  it("reports a relay that never answers the dial as not connected", async () => {
    const { connectToDaemon } = await import("./test-daemon-connection");
    probe.nextRelaySocket = ["dialing"];
    probe.holdConnect({ admitted: false });

    await expect(
      connectToDaemon(relayConnection, { serverId: "srv_probe_test", timeoutMs: 1 }, probe.deps),
    ).rejects.toMatchObject({ message: "Connection timed out", relayConnectFailed: true });
  });

  it("uses resolved app client identity instead of hardcoding mobile on probe-adopted connections", async () => {
    const { buildClientConfig } = await import("./test-daemon-connection");
    const { resolveDesktopClientIdentity } = await import("@/devices/client-info-parsers");
    const config = await buildClientConfig(
      {
        id: "relay:test",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        daemonPublicKeyB64: "pubkey",
      },
      "srv_probe_test",
      {},
      {
        ...probe.deps,
        resolveClientIdentity: () =>
          resolveDesktopClientIdentity({
            platform: "darwin",
            deviceName: "Mo-MacBook-Pro",
            osVersion: "15.3.1",
            browserHostLabel: "Mo-MacBook-Pro · Window 1 (A1B2C3)",
          }),
      },
    );
    expect(config.clientType).toBe("browser");
    expect(config.clientInfo).toMatchObject({
      appKind: "desktop",
      platform: "macos",
      name: "Mo-MacBook-Pro",
      osName: "macOS",
      osVersion: "15.3.1",
    });
  });

  it("dials routeId in relay websocket URL when present on RelayHostConnection", async () => {
    const { buildClientConfig } = await import("./test-daemon-connection");
    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const config = await buildClientConfig(
      {
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pubkey",
        routeId,
      },
      "srv_probe_test",
      {},
      probe.deps,
    );
    expect(new URL(config.url).searchParams.get("serverId")).toBe(routeId);
  });

  it("wires deviceKeyStore, serverId, and transient invite into buildClientConfig", async () => {
    const { buildClientConfig } = await import("./test-daemon-connection");
    const { createMemoryDeviceKeyStore } = await import("@getpaseo/client");
    const keyStore = createMemoryDeviceKeyStore();
    const config = await buildClientConfig(
      {
        id: "direct:lan:6767",
        type: "directTcp",
        endpoint: "lan:6767",
      },
      "srv_probe_test",
      { invite: "inv_one_time_123" },
      {
        ...probe.deps,
        getDeviceKeyStore: () => keyStore,
      },
    );
    expect(config.deviceKeyStore).toBe(keyStore);
    expect(config.serverId).toBe("srv_probe_test");
    expect(config.invite).toBe("inv_one_time_123");
  });

  it("omits deviceKeyStore for owner local IPC socket and pipe probe configs", async () => {
    const { buildClientConfig } = await import("./test-daemon-connection");
    const getDeviceKeyStore = vi.fn(() => {
      throw new Error("AsyncStorage unavailable");
    });

    const socketConfig = await buildClientConfig(
      { id: "socket:/tmp/owner.sock", type: "directSocket", path: "/tmp/owner.sock" },
      "srv_owner",
      {},
      { ...probe.deps, getDeviceKeyStore },
    );
    const pipeConfig = await buildClientConfig(
      {
        id: "pipe:\\\\.\\pipe\\paseo-owner-123",
        type: "directPipe",
        path: "\\\\.\\pipe\\paseo-owner-123",
      },
      "srv_owner",
      {},
      { ...probe.deps, getDeviceKeyStore },
    );

    expect(socketConfig.deviceKeyStore).toBeUndefined();
    expect(pipeConfig.deviceKeyStore).toBeUndefined();
    expect(getDeviceKeyStore).not.toHaveBeenCalled();
  });
});
