import { once } from "node:events";
import net from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import {
  decodeNetworkTunnelFrame,
  encodeNetworkTunnelFrame,
  NetworkTunnelCloseReason,
  type DecodedNetworkTunnelFrame,
  type NetworkTunnelFrame,
} from "@getpaseo/protocol/network-tunnel";
import { getBrowserPartition } from "../../browser-partition.js";
import {
  createBrowserProxyManager,
  type BrowserProxyManager,
  type BrowserProxySessionLike,
  type BrowserProxyStatusSnapshot,
} from "./proxy-manager.js";
import type { TunnelWireConnection } from "./tunnel-transport.js";

function createFakeSession(resolveProxyResult?: (url: string, proxyRules: string) => string) {
  const sessionObj: BrowserProxySessionLike & {
    lastProxyConfig: Parameters<BrowserProxySessionLike["setProxy"]>[0] | null;
    closeAllConnectionsCalls: number;
    resolvedUrls: string[];
  } = {
    lastProxyConfig: null,
    closeAllConnectionsCalls: 0,
    resolvedUrls: [],
    setProxy: async (config) => {
      sessionObj.lastProxyConfig = config;
    },
    closeAllConnections: async () => {
      sessionObj.closeAllConnectionsCalls += 1;
    },
    resolveProxy: async (url) => {
      sessionObj.resolvedUrls.push(url);
      const rules = sessionObj.lastProxyConfig?.proxyRules ?? "";
      if (resolveProxyResult) {
        return resolveProxyResult(url, rules);
      }
      const match = rules.match(/^socks5:\/\/(127\.0\.0\.1:\d+)$/);
      return match ? `SOCKS5 ${match[1]}` : "DIRECT";
    },
  };
  return sessionObj;
}

function createEchoTunnelWire({
  replyAfterEof = false,
  ipv6Only = false,
  deferOpen,
}: {
  replyAfterEof?: boolean;
  ipv6Only?: boolean;
  deferOpen?: (frame: Extract<DecodedNetworkTunnelFrame, { type: "open" }>) => boolean;
} = {}) {
  const binaryListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  const openedTargets: Array<{ host: string; port: number }> = [];
  const closeFrames: DecodedNetworkTunnelFrame[] = [];
  let closed = false;
  const uploaded = new Map<number, Buffer[]>();

  const emit = (frame: NetworkTunnelFrame) => {
    const encoded = encodeNetworkTunnelFrame(frame);
    for (const listener of binaryListeners) listener(encoded);
  };

  const wire: TunnelWireConnection = {
    ready: {
      maxFramePayloadBytes: 64 * 1024,
      initialStreamWindowBytes: 512 * 1024,
      initialConnectionWindowBytes: 4 * 1024 * 1024,
    },
    sendBinary: async (bytes) => {
      if (closed) throw new Error("Wire closed");
      const frame: DecodedNetworkTunnelFrame = decodeNetworkTunnelFrame(bytes);
      if (frame.type === "open") {
        openedTargets.push({ host: frame.host, port: frame.port });
        if (deferOpen?.(frame)) return;
        if (ipv6Only && frame.host === "127.0.0.1") {
          queueMicrotask(() =>
            emit({
              type: "close",
              streamId: frame.streamId,
              reason: NetworkTunnelCloseReason.ConnectRefused,
            }),
          );
          return;
        }
        queueMicrotask(() => {
          emit({ type: "opened", streamId: frame.streamId, initialWindowBytes: 512 * 1024 });
        });
      } else if (frame.type === "data") {
        if (replyAfterEof) {
          const chunks = uploaded.get(frame.streamId) ?? [];
          chunks.push(Buffer.from(frame.data));
          uploaded.set(frame.streamId, chunks);
          return;
        }
        queueMicrotask(() => {
          emit({
            type: "data",
            streamId: frame.streamId,
            data: Buffer.concat([Buffer.from("ECHO:"), Buffer.from(frame.data)]),
          });
        });
      } else if (frame.type === "half_close") {
        queueMicrotask(() => {
          if (replyAfterEof) {
            emit({
              type: "data",
              streamId: frame.streamId,
              data: Buffer.concat(uploaded.get(frame.streamId) ?? []),
            });
            uploaded.delete(frame.streamId);
          }
          emit({ type: "half_close", streamId: frame.streamId });
        });
      } else if (frame.type === "close") {
        closeFrames.push(frame);
      }
    },
    onBinary: (handler) => {
      binaryListeners.add(handler);
      return () => binaryListeners.delete(handler);
    },
    onClose: (handler) => {
      closeListeners.add(handler);
      return () => closeListeners.delete(handler);
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners) listener();
    },
  };

  return {
    wire,
    openedTargets,
    closeFrames,
    emit,
    drop: () => {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners) listener(new Error("dropped"));
    },
  };
}

async function socks5ConnectAndExchange(
  socksPort: number,
  targetHost: string,
  targetPort: number,
  payload: string,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: socksPort });
    let stage: "method" | "connect" | "data" = "method";
    let buffer = Buffer.alloc(0);
    const received: Buffer[] = [];

    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    socket.on("data", (chunk: Buffer) => {
      if (stage === "data") {
        received.push(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "method" && buffer.length >= 2) {
        if (buffer[0] !== 0x05 || buffer[1] !== 0x00) {
          socket.destroy();
          reject(new Error(`Unexpected method reply: ${buffer.subarray(0, 2).toString("hex")}`));
          return;
        }
        buffer = buffer.subarray(2);
        stage = "connect";
        const hostBuf = Buffer.from(targetHost, "utf8");
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        socket.write(
          Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]),
        );
      }
      if (stage === "connect" && buffer.length >= 10) {
        if (buffer[1] !== 0x00) {
          socket.destroy();
          reject(new Error(`SOCKS5 CONNECT failed with code ${buffer[1]}`));
          return;
        }
        const extra = buffer.subarray(10);
        if (extra.length > 0) received.push(extra);
        buffer = Buffer.alloc(0);
        stage = "data";
        socket.end(Buffer.from(payload, "utf8"));
      }
    });
    socket.once("end", () => {
      resolve(Buffer.concat(received).toString("utf8"));
    });
  });
}

describe("BrowserProxyManager", () => {
  const managers: BrowserProxyManager[] = [];

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.disposeAll();
    }
  });

  test("forwards local TCP through the existing tunnel without a browser session", async () => {
    const tunnel = createEchoTunnelWire({ replyAfterEof: true, ipv6Only: true });
    let allowSocket = false;
    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => allowSocket,
      requestTicket: async () => "ticket",
      openTunnelWire: async () => tunnel.wire,
      getSessionForPartition: () => {
        throw new Error("Forwarding must not create a browser session");
      },
    });
    managers.push(manager);
    const scope = { serverId: "test-host", workspaceId: "ws", terminalId: "terminal", port: 43127 };
    const port = await manager.workspacePortForward(1, {
      ...scope,
      action: "start",
      target: "tcp://remote.test:6767",
    });
    if (!port) throw new Error("Expected a forwarding port");
    await expect(manager.workspacePortForward(2, { ...scope, action: "get" })).resolves.toBeNull();
    const denied = net.createConnection({ host: "127.0.0.1", port });
    await new Promise<void>((resolve) => {
      denied.once("error", () => {});
      denied.once("close", () => resolve());
    });
    expect(tunnel.openedTargets).toEqual([]);
    allowSocket = true;
    const reply = await new Promise<string>((resolve, reject) => {
      const client = net.createConnection({ host: "127.0.0.1", port });
      const chunks: Buffer[] = [];
      client.on("data", (chunk) => chunks.push(chunk));
      client.once("error", reject);
      client.once("end", () => resolve(Buffer.concat(chunks).toString()));
      client.end("request up to EOF");
    });
    expect(reply).toBe("request up to EOF");
    expect(tunnel.openedTargets).toEqual([
      { host: "127.0.0.1", port: scope.port },
      { host: "::1", port: scope.port },
    ]);

    tunnel.drop();
    await expect(manager.workspacePortForward(1, { ...scope, action: "get" })).resolves.toBeNull();
  });

  test("cancels a stopped forward's pending stream while another forward keeps the tunnel alive", async () => {
    const scope = { serverId: "test-host", workspaceId: "ws", terminalId: "first", port: 43127 };
    const other = { ...scope, terminalId: "second", port: 43128 };
    const target = "tcp://remote.test:6767" as const;
    let notifyOpen!: (streamId: number) => void;
    const pendingOpen = new Promise<number>((resolve) => {
      notifyOpen = resolve;
    });
    const tunnel = createEchoTunnelWire({
      deferOpen: (frame) => {
        if (frame.port !== scope.port) return false;
        notifyOpen(frame.streamId);
        return true;
      },
    });
    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: async () => tunnel.wire,
      getSessionForPartition: () => {
        throw new Error("Forwarding must not create a browser session");
      },
    });
    managers.push(manager);

    const port = await manager.workspacePortForward(1, { ...scope, action: "start", target });
    const otherPort = await manager.workspacePortForward(1, { ...other, action: "start", target });
    if (!port || !otherPort) throw new Error("Expected both forwarding ports");
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const closed = once(socket, "close");
    const streamId = await pendingOpen;
    await manager.workspacePortForward(1, { ...scope, action: "stop" });
    await closed;

    const reset = { type: "close", flags: 0, streamId, reason: NetworkTunnelCloseReason.Reset };
    expect(tunnel.closeFrames).toEqual([reset]);
    tunnel.emit({ type: "opened", streamId, initialWindowBytes: 512 * 1024 });
    expect(tunnel.closeFrames).toEqual([reset]);

    const survivingSocket = net.createConnection({ host: "127.0.0.1", port: otherPort });
    survivingSocket.end("still forwarding");
    const received: Buffer[] = [];
    for await (const chunk of survivingSocket) received.push(chunk);
    expect(Buffer.concat(received).toString()).toBe("ECHO:still forwarding");
  });

  test("shares one tunnel across browser profiles and private forwards until the host is released", async () => {
    const serverId = "shared-host";
    const scope = { serverId, workspaceId: "ws", terminalId: "web", port: 43127 };
    const target = "tcp://remote.test:6767" as const;
    const tunnel = createEchoTunnelWire();
    const sessions = new Map<string, BrowserProxySessionLike>();
    let tunnelCount = 0;
    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: async () => {
        tunnelCount += 1;
        return tunnel.wire;
      },
      getSessionForPartition: (partition) => {
        const session = createFakeSession();
        sessions.set(partition, session);
        return session;
      },
    });
    managers.push(manager);

    const start = { ...scope, action: "start", target } as const;
    const [port, defaultProfile, workProfile] = await Promise.all([
      manager.workspacePortForward(1, start),
      manager.ensureHostProxy({ serverId, target }),
      manager.ensureHostProxy({ serverId, target, profileSlug: "work" }),
    ]);
    if (!port || !defaultProfile.socksPort) throw new Error("Expected both loopback listeners");
    expect(workProfile.socksPort).toBe(defaultProfile.socksPort);
    expect(tunnelCount).toBe(1);

    manager.releaseProfile("work");
    expect(manager.isProxiedSession(sessions.get(workProfile.profilePartitions.work)!)).toBe(false);
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.end("private request");
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("ECHO:private request");

    await manager.closeWorkspaceForwardsForOwner(1);
    await expect(manager.workspacePortForward(1, { ...scope, action: "get" })).resolves.toBeNull();
    await expect(
      socks5ConnectAndExchange(defaultProfile.socksPort, "localhost", scope.port, "preview"),
    ).resolves.toBe("ECHO:preview");

    const restartedPort = await manager.workspacePortForward(1, start);
    if (!restartedPort) throw new Error("Expected a restarted forwarding listener");
    expect(tunnelCount).toBe(1);
    await manager.releaseHostProxy(serverId);
    expect(manager.getHostProxyStatus(serverId)).toBeNull();
    expect(manager.isProxiedSession(sessions.get(defaultProfile.profilePartitions.default)!)).toBe(
      false,
    );
    await expect(manager.workspacePortForward(1, { ...scope, action: "get" })).resolves.toBeNull();
    for (const closedPort of [defaultProfile.socksPort, restartedPort]) {
      const connection = net.createConnection({ host: "127.0.0.1", port: closedPort });
      const [error] = await once(connection, "error");
      expect(error).toMatchObject({ code: "ECONNREFUSED" });
    }
  });

  test("configures fixed-port SOCKS5 + session proxy, verifies resolveProxy, and keeps the same port across tunnel reconnect", async () => {
    const sessionsByPartition = new Map<string, ReturnType<typeof createFakeSession>>();
    const wires: Array<ReturnType<typeof createEchoTunnelWire>> = [];
    const requestedTickets: string[] = [];
    const statuses: BrowserProxyStatusSnapshot[] = [];

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async (serverId) => {
        requestedTickets.push(serverId);
        return `ticket-${requestedTickets.length}`;
      },
      openTunnelWire: async () => {
        const created = createEchoTunnelWire();
        wires.push(created);
        return created.wire;
      },
      getSessionForPartition: (partition) => {
        let session = sessionsByPartition.get(partition);
        if (!session) {
          session = createFakeSession();
          sessionsByPartition.set(partition, session);
        }
        return session;
      },
      onStatusChange: (status) => statuses.push(status),
    });
    managers.push(manager);

    const target = "tcp://10.0.0.5:6767";
    const ready = await manager.ensureHostProxy({ serverId: "remote-1", target });
    const expectedPartition = getBrowserPartition(
      { kind: "host", serverId: "remote-1" },
      "default",
    );

    expect(ready.status).toBe("ready");
    expect(ready.profilePartitions).toEqual({ default: expectedPartition });
    expect(ready.socksPort).toBeGreaterThan(0);
    expect(manager.isAllowedHostPartition(expectedPartition)).toBe(true);
    expect(manager.isProxiedSession(sessionsByPartition.get(expectedPartition)!)).toBe(true);

    const session = sessionsByPartition.get(expectedPartition)!;
    expect(session.lastProxyConfig).toEqual({
      mode: "fixed_servers",
      proxyRules: `socks5://127.0.0.1:${ready.socksPort}`,
      proxyBypassRules: "<-loopback>",
    });
    expect(session.closeAllConnectionsCalls).toBe(1);
    expect(session.resolvedUrls).toContain("http://localhost:80/");
    expect(session.resolvedUrls).toContain("http://127.0.0.1:80/");

    // First SOCKS5 connection goes through wire 1
    const firstReply = await socks5ConnectAndExchange(ready.socksPort!, "localhost", 5173, "hello");
    expect(firstReply).toBe("ECHO:hello");
    expect(wires).toHaveLength(1);
    expect(wires[0]!.openedTargets).toEqual([{ host: "localhost", port: 5173 }]);

    // Drop wire 1 -> status becomes reconnecting, SOCKS5 port stays fixed!
    wires[0]!.drop();
    expect(manager.getHostProxyStatus("remote-1")?.status).toBe("reconnecting");
    expect(manager.getHostProxyStatus("remote-1")?.socksPort).toBe(ready.socksPort);

    // Next SOCKS5 connection on the SAME fixed port transparently reconnects with a fresh ticket!
    const secondReply = await socks5ConnectAndExchange(
      ready.socksPort!,
      "app.localhost",
      6767,
      "again",
    );
    expect(secondReply).toBe("ECHO:again");
    expect(wires).toHaveLength(2);
    expect(requestedTickets).toEqual(["remote-1", "remote-1"]);
    expect(manager.getHostProxyStatus("remote-1")?.status).toBe("ready");
    expect(manager.getHostProxyStatus("remote-1")?.socksPort).toBe(ready.socksPort);
    expect(statuses.some((s) => s.status === "reconnecting")).toBe(true);
  });

  test("rejects SOCKS5 connections from unauthorized OS socket owners before handshake", async () => {
    const wire = createEchoTunnelWire();
    const session = createFakeSession();
    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => false,
      requestTicket: async () => "ticket-1",
      openTunnelWire: async () => wire.wire,
      getSessionForPartition: () => session,
    });
    managers.push(manager);

    const ready = await manager.ensureHostProxy({
      serverId: "remote-owner-check",
      target: "tcp://10.0.0.9:6767",
    });

    const outcome = await new Promise<"closed_without_data" | "received_data">((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ready.socksPort! });
      let sawData = false;
      socket.on("data", () => {
        sawData = true;
      });
      socket.once("connect", () => {
        socket.write(Buffer.from([0x05, 0x01, 0x00]));
      });
      socket.once("close", () => {
        resolve(sawData ? "received_data" : "closed_without_data");
      });
      socket.once("error", () => {
        // ECONNRESET after server destroys socket is expected
      });
    });

    expect(outcome).toBe("closed_without_data");
    expect(wire.openedTargets).toEqual([]);
  });

  test("fails closed when session.resolveProxy does not confirm the SOCKS5 proxy for loopback", async () => {
    const wire = createEchoTunnelWire();
    const brokenSession = createFakeSession(() => "DIRECT");
    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket-1",
      openTunnelWire: async () => wire.wire,
      getSessionForPartition: () => brokenSession,
    });
    managers.push(manager);

    const result = await manager.ensureHostProxy({
      serverId: "remote-broken-proxy",
      target: "tcp://10.0.0.10:6767",
    });

    expect(result.status).toBe("error");
    expect(result.socksPort).toBeNull();
    expect(result.error).toMatch(/resolveProxy|proxy/i);
    expect(result.profilePartitions).toEqual({});
    expect(
      manager.isAllowedHostPartition(
        getBrowserPartition({ kind: "host", serverId: "remote-broken-proxy" }, "default"),
      ),
    ).toBe(false);
  });

  test("keeps socksPort null on initial tunnel failure, and preserves socksPort across later reconnect errors", async () => {
    const session = createFakeSession();
    let wireCalls = 0;
    let failTicket = true;
    const wires: Array<ReturnType<typeof createEchoTunnelWire>> = [];

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => {
        if (failTicket) {
          throw new Error("host disconnected");
        }
        return `ticket-${wireCalls + 1}`;
      },
      openTunnelWire: async () => {
        wireCalls += 1;
        const created = createEchoTunnelWire();
        wires.push(created);
        return created.wire;
      },
      getSessionForPartition: () => session,
    });
    managers.push(manager);

    const target = "tcp://10.0.0.11:6767";
    const initialFail = await manager.ensureHostProxy({ serverId: "remote-flaky", target });
    expect(initialFail.status).toBe("error");
    expect(initialFail.socksPort).toBeNull();
    expect(initialFail.profilePartitions).toEqual({});

    failTicket = false;
    const ready = await manager.ensureHostProxy({ serverId: "remote-flaky", target });
    expect(ready.status).toBe("ready");
    expect(ready.socksPort).toBeGreaterThan(0);

    // Simulate outage + background page poll (e.g. HMR) failing tunnel reconnect.
    failTicket = true;
    wires[0]!.drop();
    await expect(
      socks5ConnectAndExchange(ready.socksPort!, "localhost", 5173, "hmr-poll"),
    ).rejects.toThrow(/SOCKS5 CONNECT failed/);
    const afterPollError = manager.getHostProxyStatus("remote-flaky");
    expect(afterPollError?.status).toBe("error");
    expect(afterPollError?.socksPort).toBe(ready.socksPort);

    // Host recovers -> next ensureHostProxy brings the same fixed port back to ready.
    failTicket = false;
    const recovered = await manager.ensureHostProxy({
      serverId: "remote-flaky",
      target,
      forceReconnect: true,
    });
    expect(recovered.status).toBe("ready");
    expect(recovered.socksPort).toBe(ready.socksPort);
  });

  test("binds every profile session on a host to the same SOCKS5 port and tunnel", async () => {
    const sessionsByPartition = new Map<string, ReturnType<typeof createFakeSession>>();
    const wires: Array<ReturnType<typeof createEchoTunnelWire>> = [];
    const statuses: BrowserProxyStatusSnapshot[] = [];
    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: async () => {
        const created = createEchoTunnelWire();
        wires.push(created);
        return created.wire;
      },
      getSessionForPartition: (partition) => {
        let session = sessionsByPartition.get(partition);
        if (!session) {
          session = createFakeSession();
          sessionsByPartition.set(partition, session);
        }
        return session;
      },
      onStatusChange: (status) => statuses.push(status),
    });
    managers.push(manager);

    const route = { kind: "host", serverId: "remote-profiles" } as const;
    const defaultPartition = getBrowserPartition(route, "default");
    const workPartition = getBrowserPartition(route, "work");
    const target = "tcp://10.0.0.20:6767";

    const [first, second] = await Promise.all([
      manager.ensureHostProxy({ serverId: "remote-profiles", target }),
      manager.ensureHostProxy({ serverId: "remote-profiles", target, profileSlug: "work" }),
    ]);

    expect(first.socksPort).toBeGreaterThan(0);
    expect(second.socksPort).toBe(first.socksPort);
    expect(second.profilePartitions).toEqual({ default: defaultPartition, work: workPartition });
    expect(manager.getHostProxyStatus("remote-profiles")?.profilePartitions).toEqual({
      default: defaultPartition,
      work: workPartition,
    });
    expect(statuses.at(-1)?.profilePartitions).toEqual({
      default: defaultPartition,
      work: workPartition,
    });
    for (const partition of [defaultPartition, workPartition]) {
      const session = sessionsByPartition.get(partition)!;
      expect(session.lastProxyConfig?.proxyRules).toBe(`socks5://127.0.0.1:${first.socksPort}`);
      expect(manager.isAllowedHostPartition(partition)).toBe(true);
      expect(manager.isProxiedSession(session)).toBe(true);
    }
    expect(manager.listKnownPartitions().sort()).toEqual([defaultPartition, workPartition].sort());
    expect(wires).toHaveLength(1);

    const reply = await socks5ConnectAndExchange(first.socksPort!, "localhost", 5173, "work");
    expect(reply).toBe("ECHO:work");
    expect(wires).toHaveLength(1);

    await manager.releaseHostProxy("remote-profiles");
    expect(manager.isAllowedHostPartition(defaultPartition)).toBe(false);
    expect(manager.isAllowedHostPartition(workPartition)).toBe(false);
  });

  test("refuses to bind an invalid profile slug", async () => {
    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: async () => createEchoTunnelWire().wire,
      getSessionForPartition: () => createFakeSession(),
    });
    managers.push(manager);

    await expect(
      manager.ensureHostProxy({
        serverId: "remote-invalid",
        target: "tcp://10.0.0.21:6767",
        profileSlug: "Not Valid",
      }),
    ).rejects.toThrow(/profile/i);
  });

  function createGate() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  test("releaseProfile revokes host partitions, blocks in-flight route and bind calls, and allows clean re-binding", async () => {
    const sessionsByPartition = new Map<string, ReturnType<typeof createFakeSession>>();
    const statuses: BrowserProxyStatusSnapshot[] = [];
    let setProxyCallsForWork = 0;
    let resolveProxyCallsForWork = 0;
    let bindStartedGate: ReturnType<typeof createGate> | null = null;
    let releaseBindGate: ReturnType<typeof createGate> | null = null;
    let routeStartedGate: ReturnType<typeof createGate> | null = null;
    let releaseRouteGate: ReturnType<typeof createGate> | null = null;

    const route = { kind: "host", serverId: "remote-release" } as const;
    const defaultPartition = getBrowserPartition(route, "default");
    const workPartition = getBrowserPartition(route, "work");
    const target = "tcp://10.0.0.22:6767";

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: async () => {
        if (routeStartedGate && releaseRouteGate) {
          routeStartedGate.resolve();
          await releaseRouteGate.promise;
        }
        return createEchoTunnelWire().wire;
      },
      getSessionForPartition: (partition) => {
        let session = sessionsByPartition.get(partition);
        if (!session) {
          const base = createFakeSession();
          session = {
            ...base,
            setProxy: async (config) => {
              if (partition === workPartition) {
                setProxyCallsForWork += 1;
                if (bindStartedGate && releaseBindGate) {
                  bindStartedGate.resolve();
                  await releaseBindGate.promise;
                }
              }
              await base.setProxy(config);
              session!.lastProxyConfig = base.lastProxyConfig;
            },
            resolveProxy: async (url) => {
              if (partition === workPartition) {
                resolveProxyCallsForWork += 1;
              }
              return base.resolveProxy(url);
            },
          };
          sessionsByPartition.set(partition, session);
        }
        return session;
      },
      onStatusChange: (status) => statuses.push(status),
    });
    managers.push(manager);

    await manager.ensureHostProxy({ serverId: "remote-release", target });
    await manager.ensureHostProxy({ serverId: "remote-release", target, profileSlug: "work" });

    const defaultSession = sessionsByPartition.get(defaultPartition)!;
    const workSession = sessionsByPartition.get(workPartition)!;
    expect(manager.isAllowedHostPartition(workPartition)).toBe(true);
    expect(manager.isProxiedSession(workSession)).toBe(true);
    expect(manager.listKnownPartitions()).toContain(workPartition);
    expect(setProxyCallsForWork).toBe(1);
    expect(resolveProxyCallsForWork).toBe(2);

    const statusCountBeforeRelease = statuses.length;
    manager.releaseProfile("work");

    expect(manager.isAllowedHostPartition(workPartition)).toBe(false);
    expect(manager.isProxiedSession(workSession)).toBe(false);
    expect(manager.listKnownPartitions()).not.toContain(workPartition);
    expect(manager.getHostProxyStatus("remote-release")?.profilePartitions).toEqual({
      default: defaultPartition,
    });
    expect(statuses.length).toBeGreaterThan(statusCountBeforeRelease);
    expect(statuses.at(-1)?.profilePartitions).toEqual({ default: defaultPartition });
    expect(manager.isAllowedHostPartition(defaultPartition)).toBe(true);
    expect(manager.isProxiedSession(defaultSession)).toBe(true);

    // An in-flight bind that finishes after releaseProfile must not re-insert the removed profile.
    bindStartedGate = createGate();
    releaseBindGate = createGate();
    const inFlight = manager.ensureHostProxy({
      serverId: "remote-release",
      target,
      profileSlug: "work",
    });
    await bindStartedGate.promise;
    manager.releaseProfile("work");
    releaseBindGate.resolve();
    bindStartedGate = null;
    releaseBindGate = null;
    await inFlight;

    expect(manager.isAllowedHostPartition(workPartition)).toBe(false);
    expect(manager.isProxiedSession(workSession)).toBe(false);
    expect(manager.listKnownPartitions()).not.toContain(workPartition);
    expect(manager.getHostProxyStatus("remote-release")?.profilePartitions).toEqual({
      default: defaultPartition,
    });

    // A request removed while waiting for route setup must not bind afterward.
    const pendingRouteServerId = "remote-release-route-race";
    const pendingRouteWorkPartition = getBrowserPartition(
      { kind: "host", serverId: pendingRouteServerId },
      "work",
    );
    routeStartedGate = createGate();
    releaseRouteGate = createGate();
    const inFlightRoute = manager.ensureHostProxy({
      serverId: pendingRouteServerId,
      target: "tcp://10.0.0.23:6767",
      profileSlug: "work",
    });
    await routeStartedGate.promise;
    manager.releaseProfile("work");
    releaseRouteGate.resolve();
    routeStartedGate = null;
    releaseRouteGate = null;
    await inFlightRoute;

    expect(manager.isAllowedHostPartition(pendingRouteWorkPartition)).toBe(false);
    expect(manager.listKnownPartitions()).not.toContain(pendingRouteWorkPartition);
    expect(manager.getHostProxyStatus(pendingRouteServerId)?.profilePartitions).toEqual({});

    // Recreating the same slug later re-runs setProxy + resolveProxy and re-binds cleanly.
    const setProxyBeforeRebind = setProxyCallsForWork;
    const resolveProxyBeforeRebind = resolveProxyCallsForWork;
    const rebound = await manager.ensureHostProxy({
      serverId: "remote-release",
      target,
      profileSlug: "work",
    });

    expect(rebound.status).toBe("ready");
    expect(rebound.profilePartitions).toEqual({
      default: defaultPartition,
      work: workPartition,
    });
    expect(setProxyCallsForWork).toBe(setProxyBeforeRebind + 1);
    expect(resolveProxyCallsForWork).toBe(resolveProxyBeforeRebind + 2);
    expect(manager.isAllowedHostPartition(workPartition)).toBe(true);
    expect(manager.isProxiedSession(workSession)).toBe(true);

    // releaseHostProxy also removes disposed sessions from isProxiedSession.
    await manager.releaseHostProxy("remote-release");
    expect(manager.isProxiedSession(defaultSession)).toBe(false);
    expect(manager.isProxiedSession(workSession)).toBe(false);
  });
});
