import { once } from "node:events";
import { Agent, createServer } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, test } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import { createHostTransportFactory, HostTransportBudget } from "./index.js";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});
async function endpoint() {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  return { wss, url: `ws://127.0.0.1:${address.port}/ws` };
}
test("connector retains per-attempt headers and WebSocket subprotocols", async () => {
  const server = await endpoint();
  const connected = once(server.wss, "connection");
  const transport = createHostTransportFactory(server.url)({
    url: server.url,
    headers: { Authorization: "Bearer example" },
    protocols: ["paseo-test"],
  });
  cleanup.push(async () => transport.close());
  const [socket, request] = (await connected) as [WebSocket, import("node:http").IncomingMessage];
  expect(request.headers.authorization).toBe("Bearer example");
  expect(socket.protocol).toBe("paseo-test");
});
test("connector reports a loopback daemon connection as local", async () => {
  const server = await endpoint();
  const connected = once(server.wss, "connection");
  const transport = createHostTransportFactory(server.url)({ url: server.url });
  cleanup.push(async () => transport.close());
  await connected;
  expect(transport.local).toBe(true);
});
test("a slow consumer cannot exceed the shared byte budget and close releases reserved bytes", async () => {
  const server = await endpoint();
  const budget = new HostTransportBudget(4 * 1024 * 1024);
  const connected = once(server.wss, "connection");
  const transport = createHostTransportFactory(server.url, budget)({ url: server.url });
  cleanup.push(async () => transport.close());
  const ready = new Promise<void>((resolve) => transport.onOpen(resolve));
  const [socket] = (await connected) as [WebSocket];
  socket.pause();
  await ready;
  const frame = new Uint8Array(1024 * 1024);
  const writes = Array.from({ length: 4 }, () => transport.send(frame));
  const drained = Promise.allSettled(writes);
  expect(budget.bufferedBytes).toBe(4 * 1024 * 1024);
  expect(() => transport.send(frame)).toThrow("Connected host buffer limit reached");
  expect(budget.bufferedBytes).toBeLessThanOrEqual(budget.limit);
  transport.close();
  await expect.poll(() => budget.bufferedBytes).toBe(0);
  await drained;
});
test("direct connector preserves 25 MiB binary frames in both directions", async () => {
  const server = await endpoint();
  const connected = once(server.wss, "connection");
  const transport = createHostTransportFactory(server.url)({ url: server.url });
  cleanup.push(async () => transport.close());
  const ready = new Promise<void>((resolve) => transport.onOpen(resolve));
  const received = new Promise<Uint8Array>((resolve, reject) => {
    transport.onMessage((bytes, binary) => binary && resolve(bytes as Uint8Array));
    transport.onError(reject);
  });
  const [socket] = (await connected) as [WebSocket];
  await ready;
  const bytes = new Uint8Array(25 * 1024 * 1024).fill(173);
  const echoed = once(socket, "message");
  const sending = transport.send(bytes);
  const [sent, binary] = await echoed;
  expect(binary).toBe(true);
  expect(Buffer.from(sent as Uint8Array).equals(bytes)).toBe(true);
  socket.send(bytes);
  expect(Buffer.from(await received).equals(bytes)).toBe(true);
  await sending;
});

import {
  createDaemonChannel,
  generateKeyPair,
  exportPublicKey,
  type Transport,
} from "@getpaseo/relay/e2ee";
test("encrypted connector rejects overload synchronously and preserves the physical link for sibling traffic", async () => {
  const server = await endpoint();
  const keys = generateKeyPair();
  const received: (string | ArrayBuffer)[] = [];
  let peer!: WebSocket;
  let ready!: Promise<unknown>;
  server.wss.on("connection", (socket) => {
    peer = socket;
    const wire: Transport = {
      send: (data) => socket.send(data),
      close: () => socket.close(),
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    socket.on("message", (data, isBinary) => {
      const bytes = Buffer.from(data as Buffer);
      wire.onmessage?.({
        data: isBinary
          ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          : bytes.toString(),
        isBinary,
      });
    });
    ready = createDaemonChannel(wire, keys, {
      onmessage: (data) => {
        received.push(data);
      },
    });
  });
  const port = new URL(server.url).port;
  const budget = new HostTransportBudget(4 * 1024 * 1024);
  const transport = createHostTransportFactory(
    `relay://127.0.0.1:${port}/srv_slow?key=${encodeURIComponent(exportPublicKey(keys.publicKey))}`,
    budget,
  )({ url: server.url });
  cleanup.push(async () => transport.close());
  const errors: unknown[] = [];
  let closed = false;
  transport.onError((error) => errors.push(error));
  transport.onClose(() => {
    closed = true;
  });
  await new Promise<void>((resolve) => transport.onOpen(resolve));
  await ready;
  expect(transport.maxFrameBytes).toBeLessThan(32 * 1024 * 1024);
  peer.pause();
  const frame = new Uint8Array(1024 * 1024).fill(173);
  let rejected: unknown;
  const writes: (void | Promise<void>)[] = [];
  for (let index = 0; index < 8; index++) {
    try {
      writes.push(transport.send(frame));
    } catch (error) {
      rejected = error;
      break;
    }
  }
  const drained = Promise.allSettled(writes);
  expect(rejected).toMatchObject({ code: "resource_limit" });
  expect(budget.bufferedBytes).toBeLessThanOrEqual(budget.limit);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(errors).toEqual([]);
  expect(closed).toBe(false);
  const sibling = transport.send("sibling control");
  peer.resume();
  await drained;
  await sibling;
  await expect.poll(() => received.includes("sibling control")).toBe(true);
  expect(received.filter((data) => data instanceof ArrayBuffer).length).toBeGreaterThan(0);
  expect(
    received
      .filter((data) => data instanceof ArrayBuffer)
      .every((data) => Buffer.from(data).equals(frame)),
  ).toBe(true);
  expect(server.wss.clients.size).toBe(1);
});

import { openDaemonSecureChannel } from "@getpaseo/relay/e2ee";
test("encrypted connector refuses legacy endpoint security on a later attempt once protected was negotiated", async () => {
  const server = await endpoint();
  const keys = generateKeyPair();
  const legacyReceived: unknown[] = [];
  let connections = 0;
  server.wss.on("connection", (socket) => {
    connections += 1;
    const wire: Transport = {
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    socket.on("message", (data, isBinary) => {
      const bytes = Buffer.from(data as Buffer);
      wire.onmessage?.({
        data: isBinary
          ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          : bytes.toString(),
        isBinary,
      });
    });
    socket.on("close", (code, reason) => wire.onclose?.(code, reason.toString()));
    if (connections === 1) {
      void openDaemonSecureChannel(wire, { daemonKeyPair: keys }).catch(() => {});
    } else {
      // The daemon behind the relay now only speaks the legacy construction.
      void createDaemonChannel(wire, keys, {
        onmessage: (data) => legacyReceived.push(data),
      }).catch(() => {});
    }
  });
  const port = new URL(server.url).port;
  const factory = createHostTransportFactory(
    `relay://127.0.0.1:${port}/srv_latch?key=${encodeURIComponent(exportPublicKey(keys.publicKey))}`,
  );

  const first = factory({ url: server.url });
  cleanup.push(async () => first.close());
  await new Promise<void>((resolve) => first.onOpen(resolve));
  first.close();

  const second = factory({ url: server.url });
  cleanup.push(async () => second.close());
  let opened = false;
  second.onOpen(() => {
    opened = true;
  });
  const closed = await new Promise<unknown>((resolve) => second.onClose(resolve));
  expect(closed).toMatchObject({ code: 4002, reason: expect.stringContaining("legacy") });
  expect(opened).toBe(false);
  expect(legacyReceived).toEqual([]);
});

/** An origin daemon that admits one client, opens host routes, and echoes route text frames. */
async function fakeOriginDaemon() {
  const server = await endpoint();
  const hellos: { auth?: unknown }[] = [];
  const routedServerIds: string[] = [];
  const routedFrames: string[] = [];
  const sockets: WebSocket[] = [];
  const send = (socket: WebSocket, message: unknown) =>
    socket.send(JSON.stringify({ type: "session", message }));
  server.wss.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw, binary) => {
      if (binary) return;
      const frame = JSON.parse(raw.toString("utf8"));
      if (frame.type === "hello") {
        hellos.push(frame);
        send(socket, {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv-origin",
            hostname: "origin",
            version: "0.18.3",
            features: { connectedHosts: true },
          },
        });
        return;
      }
      const message = frame.type === "session" ? frame.message : null;
      if (message?.type === "hosts.route.open.request") {
        routedServerIds.push(message.serverId);
        send(socket, {
          type: "hosts.route.open.response",
          payload: { requestId: message.requestId, routeId: "route-1" },
        });
      }
      if (message?.type === "hosts.route.frame.request") {
        routedFrames.push(message.data);
        send(socket, {
          type: "hosts.route.frame",
          payload: { subscriptionId: message.routeId, data: `echo:${message.data}`, binary: false },
        });
      }
    });
  });
  return {
    listen: new URL(server.url).host,
    hellos,
    routedServerIds,
    routedFrames,
    live: () => sockets.filter((socket) => socket.readyState === WebSocket.OPEN).length,
  };
}

test.each([["the origin password", { kind: "password", password: "origin-secret" }]])(
  "a routed spec opens a host channel through its origin authenticated with %s, and closing it releases the origin session",
  async (_name, auth) => {
    const origin = await fakeOriginDaemon();
    const transport = createHostTransportFactory({
      via: `tcp://${origin.listen}`,
      serverId: "srv-destination",
      originPassword: "origin-secret",
    })({ url: "ws://host-connector/ws" });
    cleanup.push(async () => transport.close());
    const received: unknown[] = [];
    transport.onMessage((data) => received.push(data));
    const closed = new Promise<void>((resolve) => transport.onClose(() => resolve()));
    await new Promise<void>((resolve) => transport.onOpen(resolve));

    expect(origin.hellos).toMatchObject([{ auth }]);
    expect(origin.routedServerIds).toEqual(["srv-destination"]);
    await transport.send("tunnel_hello");
    await expect.poll(() => received).toEqual(["echo:tunnel_hello"]);
    expect(origin.routedFrames).toEqual(["tunnel_hello"]);

    transport.close();
    await closed;
    await expect.poll(() => origin.live()).toBe(0);
  },
);

test("a routed spec whose origin is unreachable reports an error and closes", async () => {
  const server = await endpoint();
  const listen = new URL(server.url).host;
  await new Promise<void>((resolve) => server.wss.close(() => resolve()));
  for (const close of cleanup.splice(0).toReversed()) await close();
  const transport = createHostTransportFactory(
    { via: listen, serverId: "srv-destination" },
    undefined,
    {
      connectTimeoutMs: 2_000,
    },
  )({ url: "ws://host-connector/ws" });
  const errors: unknown[] = [];
  transport.onError((error) => errors.push(error));
  await new Promise<void>((resolve) => transport.onClose(() => resolve()));
  expect(errors).toHaveLength(1);
  expect(() => transport.send("x")).toThrow("Host transport is unavailable");
});

test("a connect that fails synchronously from a timer reports an error and closes instead of crashing", async () => {
  // macOS fails connect() at once for a host it already knows is down (EHOSTDOWN, EHOSTUNREACH).
  // Node then emits the socket error from the nextTick queue, ahead of promise callbacks.
  class HostDownAgent extends Agent {
    override createConnection(): Socket {
      const socket = new Socket();
      process.nextTick(() =>
        socket.destroy(Object.assign(new Error("connect EHOSTDOWN"), { code: "EHOSTDOWN" })),
      );
      return socket;
    }
  }
  const factory = createHostTransportFactory("127.0.0.1:9", undefined, {
    webSocketAgent: () => new HostDownAgent(),
  });
  const errors: unknown[] = [];
  const closed = new Promise<void>((resolve) => {
    // A reconnect starts its attempt from a timer callback, not from a promise callback.
    setTimeout(() => {
      const transport = factory({ url: "ws://127.0.0.1:9/ws" });
      transport.onError((error) => errors.push(error));
      transport.onClose(() => resolve());
    }, 0);
  });
  await closed;
  expect(errors).toHaveLength(1);
});

test("dials IPC directly even when the path contains spaces", async () => {
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\paseo-test-${process.pid}`
      : `/tmp/paseo test-${process.pid}.sock`;
  const server = createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });
  server.listen(path);
  await once(server, "listening");
  const connected = once(wss, "connection");
  const transport = createHostTransportFactory(path)({ url: "ws://host-connector/ws" });
  cleanup.push(async () => {
    transport.close();
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    server.close();
  });
  const [, request] = await connected;
  expect(request.headers.authorization).toBeUndefined();
  expect(request.socket.remoteAddress).toBeUndefined();
});
