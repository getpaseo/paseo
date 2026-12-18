import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { createHostChannelTransport, createHostClient } from "@getpaseo/client/node";
import { createPaseoApi } from "@getpaseo/client";
import { serializeRelayConnectionUri } from "@getpaseo/protocol/daemon-endpoints";
import type { HostTransportSpec } from "@getpaseo/protocol/host-target";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { workspacePortForwardRequestSchema } from "@getpaseo/protocol/workspace-port-forward";
import {
  decodeNetworkTunnelFrame,
  encodeNetworkTunnelFrame,
  type DecodedNetworkTunnelFrame,
} from "@getpaseo/protocol/network-tunnel";
// Real isolated daemons; the same fixture the server's e2e suites use.
import {
  createTestPaseoDaemon,
  type TestPaseoDaemon,
} from "../../../../../server/src/server/test-utils/paseo-daemon.js";
import { hashDaemonPassword } from "../../../../../server/src/server/auth.js";
import { loadOrCreateDaemonKeyPair } from "../../../../../server/src/server/daemon-keypair.js";
import { createBrowserProxyManager, type BrowserProxySessionLike } from "./proxy-manager.js";
import {
  openTunnelWireConnection,
  resolveTunnelTarget,
  type TunnelWireConnection,
} from "./tunnel-transport.js";

// Every daemon-backed test starts real daemons (two for routed pairs). Windows CI runners take
// 4-8s for that, past Vitest's 5s default.
const DAEMON_TEST_TIMEOUT_MS = 30_000;

const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanup.length > 0) await cleanup.pop()!();
});

function closeServer(server: { close(callback: () => void): unknown }): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function daemon(
  options: Parameters<typeof createTestPaseoDaemon>[0] = {},
): Promise<TestPaseoDaemon> {
  const instance = await createTestPaseoDaemon(options);
  cleanup.push(() => instance.close());
  return instance;
}

async function client(connection: string, password?: string): Promise<DaemonClient> {
  const result = createHostClient(connection, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
    ...(password ? { password } : {}),
  });
  cleanup.push(() => result.close());
  await result.connect();
  return result;
}

async function ticketFor(instance: TestPaseoDaemon, password?: string): Promise<string> {
  const owner = await client(`127.0.0.1:${instance.port}`, password);
  return (await owner.createNetworkTunnelTicket()).ticket;
}

/** Daemon B registered as a connected host on daemon A, plus a ticket minted on B through A. */
async function routedPair(options: { originPassword?: string } = {}) {
  const b = await daemon();
  const a = await daemon(
    options.originPassword
      ? { auth: { password: hashDaemonPassword(options.originPassword) } }
      : {},
  );
  const origin = await client(`127.0.0.1:${a.port}`, options.originPassword);
  const paseo = createPaseoApi(origin);
  cleanup.push(() => paseo.dispose());
  await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]?.status, { timeout: 15_000 })
    .toBe("online");
  const serverId = (await paseo.hosts.list()).hosts[0]!.serverId!;
  const mintTicket = async () => {
    const routed = createHostClient("ws://host-route/ws", {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
      transportFactory: createHostChannelTransport(origin, serverId, crypto.randomUUID(), null),
    });
    try {
      await routed.connect();
      return (await routed.createNetworkTunnelTicket()).ticket;
    } finally {
      await routed.close();
    }
  };
  return { a, b, serverId, mintTicket };
}

async function httpTarget(body: string): Promise<number> {
  const server = createHttpServer((_request, response) => {
    response.setHeader("connection", "close");
    response.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => closeServer(server));
  return (server.address() as AddressInfo).port;
}

async function open(target: HostTransportSpec, ticket: string, options = {}) {
  const wire = await openTunnelWireConnection({ target, ticket, ...options });
  cleanup.push(() => wire.close());
  return wire;
}

/** Sends an HTTP GET to 127.0.0.1:port on the tunnel's daemon and returns the raw response. */
async function httpGetThroughWire(wire: TunnelWireConnection, port: number): Promise<string> {
  const frames: DecodedNetworkTunnelFrame[] = [];
  wire.onBinary((bytes) => frames.push(decodeNetworkTunnelFrame(bytes)));
  await wire.sendBinary(
    encodeNetworkTunnelFrame({ type: "open", streamId: 1, host: "127.0.0.1", port }),
  );
  await expect.poll(() => frames.some((frame) => frame.type === "opened")).toBe(true);
  await wire.sendBinary(
    encodeNetworkTunnelFrame({
      type: "data",
      streamId: 1,
      data: new TextEncoder().encode("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"),
    }),
  );
  await expect
    .poll(() => frames.some((frame) => frame.type === "half_close" || frame.type === "close"), {
      timeout: 10_000,
    })
    .toBe(true);
  return Buffer.concat(
    frames.flatMap((frame) => (frame.type === "data" ? [Buffer.from(frame.data)] : [])),
  ).toString("utf8");
}

/** A relay that pairs client and daemon sockets without decrypting, like relay.paseo.sh. */
async function localRelay() {
  const server = createHttpServer();
  const wss = new WebSocketServer({ server, path: "/ws" });
  let control: WebSocket | null = null;
  let markControlReady!: () => void;
  const controlReady = new Promise<void>((resolve) => {
    markControlReady = resolve;
  });
  const clients = new Map<string, { socket: WebSocket; queued: [RawData, boolean][] }>();
  let next = 0;
  wss.on("connection", (socket, request) => {
    const url = new URL(request.url ?? "/ws", "http://relay.test");
    const connectionId = url.searchParams.get("connectionId");
    if (url.searchParams.get("role") === "server" && !connectionId) {
      control = socket;
      socket.send(JSON.stringify({ type: "sync", connectionIds: [] }));
      markControlReady();
      return;
    }
    if (url.searchParams.get("role") === "client") {
      const id = `conn-${++next}`;
      const entry = { socket, queued: [] as [RawData, boolean][] };
      clients.set(id, entry);
      socket.on("message", (data, binary) => entry.queued.push([data, binary]));
      control?.send(JSON.stringify({ type: "connected", connectionId: id }));
      return;
    }
    const peer = connectionId ? clients.get(connectionId) : undefined;
    if (!peer) {
      socket.close(1008, "Unknown connectionId");
      return;
    }
    for (const [data, binary] of peer.queued) socket.send(data, { binary });
    peer.socket.removeAllListeners("message");
    peer.socket.on("message", (data, binary) => socket.send(data, { binary }));
    socket.on("message", (data, binary) => peer.socket.send(data, { binary }));
    peer.socket.on("close", () => socket.close());
    socket.on("close", () => peer.socket.close());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    await closeServer(server);
  });
  return { endpoint: `127.0.0.1:${(server.address() as AddressInfo).port}`, controlReady };
}

/**
 * Puts an `ssh` on PATH that bridges stdio to the `-W host:port` target, so the
 * real SSH transport path runs without an sshd.
 */
async function fakeSshOnPath(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-fake-ssh-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "ssh");
  await writeFile(
    script,
    `#!${process.execPath}
const net = require("node:net");
const [host, port] = process.argv[process.argv.indexOf("-W") + 1].split(":");
const socket = net.connect(Number(port), host);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on("close", () => process.exit(0));
socket.on("error", () => process.exit(1));
`,
  );
  await chmod(script, 0o755);
  vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
}

/** A TCP forwarder in front of a daemon whose live connections the test can cut. */
async function cuttableForwarder(port: number) {
  const sockets = new Set<net.Socket>();
  const inbounds = new Set<net.Socket>();
  const server = net.createServer((inbound) => {
    const outbound = net.connect(port, "127.0.0.1");
    sockets.add(inbound).add(outbound);
    inbounds.add(inbound);
    inbound.on("close", () => inbounds.delete(inbound));
    inbound.pipe(outbound).pipe(inbound);
    for (const socket of [inbound, outbound]) {
      socket.on("error", () => undefined);
      socket.on("close", () => {
        inbound.destroy();
        outbound.destroy();
      });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cut = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };
  cleanup.push(() => {
    cut();
    return closeServer(server);
  });
  return {
    endpoint: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut,
    live: () => inbounds.size,
  };
}

describe("openTunnelWireConnection", { timeout: DAEMON_TEST_TIMEOUT_MS }, () => {
  test("direct TCP: tunnel_hello reaches the daemon and carries HTTP", async () => {
    const port = await httpTarget("direct ok");
    const b = await daemon();
    const wire = await open(`tcp://127.0.0.1:${b.port}`, await ticketFor(b));
    expect(wire.ready.maxFramePayloadBytes).toBe(64 * 1024);
    expect(await httpGetThroughWire(wire, port)).toMatch(/^HTTP\/1\.1 200 OK[\s\S]*direct ok$/);
  });

  test("relay: the handshake runs inside the E2EE channel", async () => {
    const port = await httpTarget("relay ok");
    const relay = await localRelay();
    const b = await daemon({
      relayEnabled: true,
      relayEndpoint: relay.endpoint,
      relayUseTls: false,
      relayRequireProtectedSecurity: true,
    });
    await relay.controlReady;
    const { publicKeyB64 } = await loadOrCreateDaemonKeyPair(b.paseoHome);
    const wire = await open(
      serializeRelayConnectionUri({
        offer: {
          v: 2,
          serverId: b.daemon.getServerId(),
          daemonPublicKeyB64: publicKeyB64,
          relay: { endpoint: relay.endpoint, useTls: false },
          minimumSecurityMode: "protected",
        },
      }),
      await ticketFor(b),
    );
    expect(await httpGetThroughWire(wire, port)).toMatch(/relay ok$/);
  });

  test.skipIf(process.platform === "win32")(
    "remote SSH: dials through the ssh binary on the desktop's SSH environment",
    async () => {
      await fakeSshOnPath();
      const port = await httpTarget("ssh ok");
      const b = await daemon();
      const wire = await open(`ssh://fake-ssh.test?daemonPort=${b.port}`, await ticketFor(b));
      expect(await httpGetThroughWire(wire, port)).toMatch(/ssh ok$/);
    },
  );

  test("routed: tunnel_hello runs on a host channel through a password-protected origin", async () => {
    const port = await httpTarget("hello from B through A");
    const pair = await routedPair({ originPassword: "origin-secret" });
    const wire = await open(
      {
        via: `tcp://127.0.0.1:${pair.a.port}`,
        serverId: pair.serverId,
        originPassword: "origin-secret",
      },
      await pair.mintTicket(),
    );
    expect(await httpGetThroughWire(wire, port)).toMatch(/hello from B through A$/);
  });

  test("routed: a local origin authenticates with the owner socket", async () => {
    const port = await httpTarget("local origin ok");
    const pair = await routedPair({ originPassword: "origin-secret" });
    const wire = await open(
      { via: pair.a.ownerEndpoint!, serverId: pair.serverId },
      await pair.mintTicket(),
    );
    expect(await httpGetThroughWire(wire, port)).toMatch(/local origin ok$/);
  });

  test("forwards a service through the local daemon's owner socket", async () => {
    const port = await httpTarget("owner socket service");
    const pair = await routedPair({ originPassword: "origin-secret" });
    const manager = createBrowserProxyManager({
      requestTicket: pair.mintTicket,
      getSessionForPartition: fakeElectronSession,
    });
    cleanup.push(() => manager.disposeAll());
    const scope = {
      serverId: pair.serverId,
      workspaceId: "workspace",
      terminalId: "terminal",
      port,
    };
    const localPort = await manager.workspacePortForward(1, {
      ...scope,
      action: "start",
      target: { via: pair.a.ownerEndpoint!, serverId: pair.serverId },
    });
    if (!localPort) throw new Error("Expected a local forwarding port");
    const url = `http://127.0.0.1:${localPort}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    expect(await response.text()).toBe("owner socket service");
    await manager.workspacePortForward(1, { ...scope, action: "stop" });
    await expect(fetch(url, { signal: AbortSignal.timeout(5_000) })).rejects.toMatchObject({
      cause: { code: "ECONNREFUSED" },
    });
  });

  test("routed: refreshes a rotated Windows owner pipe for a matching origin identity", async () => {
    const oldPipe = "\\\\.\\pipe\\paseo-owner-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newPipe = "\\\\.\\pipe\\paseo-owner-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const request = workspacePortForwardRequestSchema.parse({
      action: "start",
      serverId: "srv_dest",
      workspaceId: "workspace",
      terminalId: "terminal",
      port: 3000,
      target: { via: `pipe://${oldPipe}`, serverId: "srv_dest", originServerId: "srv_origin" },
    });
    if (request.action !== "start") throw new Error("Expected a forward start request");
    const refreshed = await resolveTunnelTarget(request.target, async (target) =>
      target.serverId === "srv_origin" ? newPipe : target.transportPath,
    );
    expect(refreshed).toEqual({
      via: `pipe://${newPipe}`,
      serverId: "srv_dest",
      originServerId: "srv_origin",
    });

    // Non-pipe origins pass through unchanged without calling the pipe resolver.
    const unixTarget = {
      via: "unix:///tmp/paseo.sock",
      serverId: "srv_dest",
      originServerId: "srv_origin",
    };
    expect(
      await resolveTunnelTarget(unixTarget, async () => {
        throw new Error("should not refresh non-pipe target");
      }),
    ).toBe(unixTarget);
  });

  test("routed: an invalid ticket rejects with tunnel_error and releases the origin session", async () => {
    const pair = await routedPair();
    const target = { via: `tcp://127.0.0.1:${pair.a.port}`, serverId: pair.serverId };
    const forwarder = await cuttableForwarder(pair.a.port);
    const rejected = await openTunnelWireConnection({
      target: { ...target, via: `tcp://${forwarder.endpoint}` },
      ticket: "not-a-valid-ticket",
    }).catch((error: unknown) => error);
    expect(rejected).toMatchObject({ name: "TunnelHandshakeError", code: "invalid_ticket" });
    await expect.poll(() => forwarder.live()).toBe(0);
    const wire = await open(target, await pair.mintTicket());
    expect(wire.ready.maxFramePayloadBytes).toBe(64 * 1024);
  });

  test("a daemon that never answers tunnel_hello times out", async () => {
    const silent = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(silent, "listening");
    cleanup.push(() => closeServer(silent));
    const started = Date.now();
    await expect(
      openTunnelWireConnection({
        target: `tcp://127.0.0.1:${(silent.address() as AddressInfo).port}`,
        ticket: "ticket",
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/Timed out waiting for tunnel_ready handshake/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("an unreachable daemon rejects instead of hanging", async () => {
    const closed = net.createServer();
    closed.listen(0, "127.0.0.1");
    await once(closed, "listening");
    const port = (closed.address() as AddressInfo).port;
    await closeServer(closed);
    await expect(
      openTunnelWireConnection({
        target: `tcp://127.0.0.1:${port}`,
        ticket: "ticket",
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow();
  });
});

function fakeElectronSession(): BrowserProxySessionLike {
  let rules = "";
  return {
    setProxy: async (config) => {
      rules = config.proxyRules;
    },
    closeAllConnections: async () => undefined,
    resolveProxy: async () => `SOCKS5 ${rules.replace("socks5://", "")}`,
  };
}

/** A browser request: SOCKS5 CONNECT to host:port, then an HTTP GET, returning the raw response. */
async function socks5HttpGet(socksPort: number, host: string, port: number): Promise<string> {
  const socket = net.connect(socksPort, "127.0.0.1");
  await once(socket, "connect");
  const replies: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => replies.push(chunk));
  const read = async (bytes: number) => {
    await expect.poll(() => Buffer.concat(replies).length).toBeGreaterThanOrEqual(bytes);
    const all = Buffer.concat(replies.splice(0));
    replies.push(all.subarray(bytes));
    return all.subarray(0, bytes);
  };
  socket.write(Buffer.from([0x05, 0x01, 0x00]));
  expect([...(await read(2))]).toEqual([0x05, 0x00]);
  const hostBytes = Buffer.from(host);
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port);
  socket.write(
    Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]), hostBytes, portBytes]),
  );
  const reply = await read(10);
  if (reply[1] !== 0x00) {
    socket.destroy();
    throw new Error(`SOCKS5 CONNECT failed with code ${reply[1]}`);
  }
  socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  await once(socket, "end");
  socket.destroy();
  return Buffer.concat(replies).toString("utf8");
}

test(
  "a routed browser proxy serves B's localhost through A over SOCKS5 and recovers when the tunnel drops",
  async () => {
    const port = await httpTarget("served by B");
    const pair = await routedPair();
    const forwarder = await cuttableForwarder(pair.a.port);
    const tickets: string[] = [];
    const manager = createBrowserProxyManager({
      verifySocketOwner: async () => true,
      getSessionForPartition: () => fakeElectronSession(),
      requestTicket: async (serverId) => {
        tickets.push(serverId);
        return await pair.mintTicket();
      },
    });
    cleanup.push(() => manager.disposeAll());

    const ready = await manager.ensureHostProxy({
      serverId: pair.serverId,
      target: { via: `tcp://${forwarder.endpoint}`, serverId: pair.serverId },
    });
    expect(ready).toMatchObject({ status: "ready", socksPort: expect.any(Number) });
    expect(await socks5HttpGet(ready.socksPort!, "localhost", port)).toMatch(/served by B$/);

    forwarder.cut();
    await expect.poll(() => manager.getHostProxyStatus(pair.serverId)?.status).toBe("reconnecting");

    expect(await socks5HttpGet(ready.socksPort!, "localhost", port)).toMatch(/served by B$/);
    expect(manager.getHostProxyStatus(pair.serverId)).toMatchObject({
      status: "ready",
      socksPort: ready.socksPort,
    });
    expect(tickets).toEqual([pair.serverId, pair.serverId]);
  },
  DAEMON_TEST_TIMEOUT_MS,
);
