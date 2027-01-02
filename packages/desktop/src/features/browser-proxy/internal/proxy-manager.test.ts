import net from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import {
  decodeNetworkTunnelFrame,
  encodeNetworkTunnelFrame,
  type DecodedNetworkTunnelFrame,
  type NetworkTunnelFrame,
} from "@getpaseo/protocol/network-tunnel";
import { getBrowserPartition } from "../../browser-partition.js";
import {
  createBrowserProxyManager,
  type BrowserProxyManager,
  type BrowserProxyManagerDeps,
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

function createEchoTunnelWire() {
  const binaryListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  const openedTargets: Array<{ host: string; port: number }> = [];
  let closed = false;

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
        queueMicrotask(() => {
          emit({ type: "opened", streamId: frame.streamId, initialWindowBytes: 512 * 1024 });
        });
      } else if (frame.type === "data") {
        queueMicrotask(() => {
          emit({
            type: "data",
            streamId: frame.streamId,
            data: Buffer.concat([Buffer.from("ECHO:"), Buffer.from(frame.data)]),
          });
        });
      } else if (frame.type === "half_close") {
        queueMicrotask(() => {
          emit({ type: "half_close", streamId: frame.streamId });
        });
      }
    },
    onBinary: (handler) => {
      binaryListeners.add(handler);
      return () => binaryListeners.delete(handler);
    },
    onClose: (handler) => {
      if (closed) {
        handler();
        return () => {};
      }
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
    isClosed: () => closed,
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

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function waitForWireClose(wire: TunnelWireConnection): Promise<void> {
    return new Promise<void>((resolve) => {
      wire.onClose(() => resolve());
    });
  }

  function createPendingDialHarness() {
    const dialedTargets: string[] = [];
    const firstDialStarted = createGate();
    const firstDial = createDeferred<TunnelWireConnection>();
    let replacementWire: ReturnType<typeof createEchoTunnelWire> | null = null;

    const openTunnelWire: NonNullable<BrowserProxyManagerDeps["openTunnelWire"]> = async ({
      target,
    }) => {
      dialedTargets.push(String(target));
      if (dialedTargets.length === 1) {
        firstDialStarted.resolve();
        return await firstDial.promise;
      }
      replacementWire = createEchoTunnelWire();
      return replacementWire.wire;
    };

    return {
      dialedTargets,
      firstDialStarted,
      firstDial,
      getReplacementWire: () => replacementWire,
      openTunnelWire,
    };
  }

  test("retargeting mid-dial via ensureHostProxy dials the new target immediately and closes a late stale wire", async () => {
    const session = createFakeSession();
    const dial = createPendingDialHarness();
    const staleWire = createEchoTunnelWire();

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: dial.openTunnelWire,
      getSessionForPartition: () => session,
    });
    managers.push(manager);

    const targetA = "tcp://10.0.0.30:6767";
    const targetB = "tcp://10.0.0.31:6767";

    const firstEnsure = manager.ensureHostProxy({ serverId: "remote-retarget", target: targetA });
    await dial.firstDialStarted.promise;

    // Retarget while targetA is still hanging; both callers must become ready on targetB
    // without waiting for targetA to settle.
    const secondEnsure = manager.ensureHostProxy({ serverId: "remote-retarget", target: targetB });
    const [firstResult, secondResult] = await Promise.all([firstEnsure, secondEnsure]);

    expect(firstResult.status).toBe("ready");
    expect(secondResult.status).toBe("ready");
    expect(firstResult.socksPort).toBeGreaterThan(0);
    expect(secondResult.socksPort).toBe(firstResult.socksPort);
    expect(dial.dialedTargets).toEqual([targetA, targetB]);

    // When the stale dial eventually finishes, its wire must be closed without displacing targetB.
    const staleClosed = waitForWireClose(staleWire.wire);
    dial.firstDial.resolve(staleWire.wire);
    await staleClosed;
    expect(staleWire.isClosed()).toBe(true);
    expect(dial.getReplacementWire()?.isClosed()).toBe(false);
    expect(manager.getHostProxyStatus("remote-retarget")?.status).toBe("ready");

    const reply = await socks5ConnectAndExchange(
      secondResult.socksPort!,
      "localhost",
      5173,
      "retarget",
    );
    expect(reply).toBe("ECHO:retarget");
    expect(dial.getReplacementWire()?.openedTargets).toEqual([{ host: "localhost", port: 5173 }]);
    expect(staleWire.openedTargets).toEqual([]);
  });

  test("forceReconnect on the same target supersedes a hanging dial immediately", async () => {
    const session = createFakeSession();
    const dial = createPendingDialHarness();
    const staleWire = createEchoTunnelWire();

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: dial.openTunnelWire,
      getSessionForPartition: () => session,
    });
    managers.push(manager);

    const target = "tcp://10.0.0.37:6767";
    const firstEnsure = manager.ensureHostProxy({ serverId: "remote-force", target });
    await dial.firstDialStarted.promise;

    const secondEnsure = manager.ensureHostProxy({
      serverId: "remote-force",
      target,
      forceReconnect: true,
    });
    const [firstResult, secondResult] = await Promise.all([firstEnsure, secondEnsure]);

    expect(firstResult.status).toBe("ready");
    expect(secondResult.status).toBe("ready");
    expect(secondResult.socksPort).toBe(firstResult.socksPort);
    expect(dial.dialedTargets).toEqual([target, target]);

    const staleClosed = waitForWireClose(staleWire.wire);
    dial.firstDial.resolve(staleWire.wire);
    await staleClosed;
    expect(staleWire.isClosed()).toBe(true);
    expect(dial.getReplacementWire()?.isClosed()).toBe(false);

    const reply = await socks5ConnectAndExchange(
      secondResult.socksPort!,
      "localhost",
      5173,
      "forced",
    );
    expect(reply).toBe("ECHO:forced");
    expect(dial.getReplacementWire()?.openedTargets).toEqual([{ host: "localhost", port: 5173 }]);
  });

  test("updateHostProxyTarget mid-dial immediately redials the new target and ignores late stale dial failure", async () => {
    const session = createFakeSession();
    const dial = createPendingDialHarness();
    const statuses: BrowserProxyStatusSnapshot[] = [];

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: dial.openTunnelWire,
      getSessionForPartition: () => session,
      onStatusChange: (status) => statuses.push(status),
    });
    managers.push(manager);

    const targetA = "tcp://10.0.0.32:6767";
    const targetB = "tcp://10.0.0.33:6767";

    const ensurePromise = manager.ensureHostProxy({ serverId: "remote-update", target: targetA });
    await dial.firstDialStarted.promise;

    manager.updateHostProxyTarget({ serverId: "remote-update", target: targetB });
    const ready = await ensurePromise;

    expect(ready.status).toBe("ready");
    expect(ready.error).toBeNull();
    expect(ready.socksPort).toBeGreaterThan(0);
    expect(dial.dialedTargets).toEqual([targetA, targetB]);

    // Late rejection of the superseded dial must not overwrite the ready status or error.
    dial.firstDial.reject(new Error("old target connect timeout"));
    const reply = await socks5ConnectAndExchange(ready.socksPort!, "localhost", 5173, "updated");
    expect(reply).toBe("ECHO:updated");
    expect(manager.getHostProxyStatus("remote-update")?.status).toBe("ready");
    expect(manager.getHostProxyStatus("remote-update")?.error).toBeNull();
    expect(statuses.some((s) => s.status === "error")).toBe(false);
    expect(dial.getReplacementWire()?.openedTargets).toEqual([{ host: "localhost", port: 5173 }]);
  });

  test("redials cleanly when the tunnel drops during session setup instead of returning reconnecting", async () => {
    const bindStarted = createGate();
    const releaseBind = createGate();
    const wires: Array<ReturnType<typeof createEchoTunnelWire>> = [];
    const baseSession = createFakeSession();
    const session: BrowserProxySessionLike = {
      ...baseSession,
      setProxy: async (config) => {
        bindStarted.resolve();
        await releaseBind.promise;
        await baseSession.setProxy(config);
      },
    };

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => `ticket-${wires.length + 1}`,
      openTunnelWire: async () => {
        const created = createEchoTunnelWire();
        wires.push(created);
        return created.wire;
      },
      getSessionForPartition: () => session,
    });
    managers.push(manager);

    const ensurePromise = manager.ensureHostProxy({
      serverId: "remote-bind-drop",
      target: "tcp://10.0.0.34:6767",
    });

    await bindStarted.promise;
    expect(wires).toHaveLength(1);
    wires[0]!.drop();
    releaseBind.resolve();

    const ready = await ensurePromise;
    expect(ready.status).toBe("ready");
    expect(ready.socksPort).toBeGreaterThan(0);
    expect(wires).toHaveLength(2);
    expect(wires[1]!.isClosed()).toBe(false);

    const reply = await socks5ConnectAndExchange(ready.socksPort!, "localhost", 5173, "after-drop");
    expect(reply).toBe("ECHO:after-drop");
    expect(wires[1]!.openedTargets).toEqual([{ host: "localhost", port: 5173 }]);
  });

  test("releaseHostProxy settles a hanging dial immediately and closes any wire that resolves later", async () => {
    const session = createFakeSession();
    const dial = createPendingDialHarness();
    const lateWire = createEchoTunnelWire();

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: dial.openTunnelWire,
      getSessionForPartition: () => session,
    });
    managers.push(manager);

    const ensurePromise = manager.ensureHostProxy({
      serverId: "remote-dispose-hanging",
      target: "tcp://10.0.0.35:6767",
    });
    await dial.firstDialStarted.promise;

    await manager.releaseHostProxy("remote-dispose-hanging");
    await ensurePromise;
    expect(manager.getHostProxyStatus("remote-dispose-hanging")).toBeNull();

    const lateClosed = waitForWireClose(lateWire.wire);
    dial.firstDial.resolve(lateWire.wire);
    await lateClosed;
    expect(lateWire.isClosed()).toBe(true);
  });

  test("concurrent callers share a single non-superseded failing dial without redialing", async () => {
    const session = createFakeSession();
    const dial = createPendingDialHarness();

    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      requestTicket: async () => "ticket",
      openTunnelWire: dial.openTunnelWire,
      getSessionForPartition: () => session,
    });
    managers.push(manager);

    const target = "tcp://10.0.0.36:6767";
    const first = manager.ensureHostProxy({ serverId: "remote-fail-once", target });
    const second = manager.ensureHostProxy({
      serverId: "remote-fail-once",
      target,
      profileSlug: "work",
    });
    await dial.firstDialStarted.promise;

    dial.firstDial.reject(new Error("connect ECONNREFUSED"));
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(dial.dialedTargets).toEqual([target]);
    expect(firstResult.status).toBe("error");
    expect(secondResult.status).toBe("error");
    expect(firstResult.error).toContain("ECONNREFUSED");
  });
});
