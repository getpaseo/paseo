import { afterEach, describe, expect, it, vi } from "vitest";
import relayWorker, { RelayDurableObject } from "./cloudflare-adapter.js";

type DurableObjectStateArg = ConstructorParameters<typeof RelayDurableObject>[0];
type RelayEnvArg = Parameters<typeof relayWorker.fetch>[1];

type MockSocket = WebSocket & {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  serializeAttachment: ReturnType<typeof vi.fn>;
  deserializeAttachment: ReturnType<typeof vi.fn>;
};

function createMockSocket(attachment: unknown = null): MockSocket {
  let storedAttachment = attachment;
  return {
    send: vi.fn(),
    close: vi.fn(),
    serializeAttachment: vi.fn((value: unknown) => {
      storedAttachment = value;
    }),
    deserializeAttachment: vi.fn(() => storedAttachment),
  } as unknown as MockSocket;
}

function createMockState() {
  const socketsByTag = new Map<string, WebSocket[]>();
  const state = {
    acceptWebSocket: vi.fn(),
    getWebSockets: vi.fn((tag?: string): WebSocket[] => {
      if (!tag) {
        const out: WebSocket[] = [];
        for (const sockets of socketsByTag.values()) out.push(...sockets);
        return out;
      }
      return socketsByTag.get(tag) ?? [];
    }),
  };

  return {
    state,
    setTagSockets: (tag: string, sockets: WebSocket[]) => {
      socketsByTag.set(tag, sockets);
    },
  };
}

async function withMockWebSocketPair(
  run: (sockets: { clientWs: MockSocket; serverWs: MockSocket }) => Promise<void> | void,
): Promise<void> {
  const serverWs = createMockSocket();
  const clientWs = createMockSocket();
  const WebSocketPairMock = class {
    [index: number]: WebSocket;
    constructor() {
      this[0] = clientWs as unknown as WebSocket;
      this[1] = serverWs as unknown as WebSocket;
    }
  };

  const previousPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
  (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = WebSocketPairMock;
  try {
    await run({ clientWs, serverWs });
  } finally {
    if (previousPair === undefined) {
      delete (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
    } else {
      (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = previousPair;
    }
  }
}

const swallow = () => undefined;

describe("RelayDurableObject versioning", () => {
  it("accepts legacy v1 client sockets without connectionId", async () => {
    const { state } = createMockState();
    await withMockWebSocketPair(async () => {
      const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
      const req = new Request("https://relay.test/ws?role=client&serverId=srv_test&v=1", {
        headers: {
          Upgrade: "websocket",
        },
      });
      await relay.fetch(req).catch(swallow);
      expect(state.acceptWebSocket).toHaveBeenCalled();
    });
  });

  it("assigns a connectionId when v2 client connects without one", async () => {
    const { state } = createMockState();
    await withMockWebSocketPair(async ({ serverWs }) => {
      const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
      const req = new Request("https://relay.test/ws?role=client&serverId=srv_test&v=2", {
        headers: { Upgrade: "websocket" },
      });
      await relay.fetch(req).catch(swallow);
      expect(state.acceptWebSocket).toHaveBeenCalled();
      const attachment = serverWs.deserializeAttachment();
      expect(attachment).toMatchObject({
        role: "client",
        connectionId: expect.stringMatching(/^conn_/),
      });
    });
  });
});

describe("RelayDurableObject control nudge/reset behavior", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not nudge or reset control after the client already disconnected", () => {
    vi.useFakeTimers();
    const clientId = "clt_stale_timer";
    const control = createMockSocket();
    const { state, setTagSockets } = createMockState();

    setTagSockets("server-control", [control]);
    setTagSockets("client", []);
    setTagSockets(`client:${clientId}`, []);
    setTagSockets(`server:${clientId}`, []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    (
      relay as unknown as { nudgeOrResetControlForConnection(id: string): void }
    ).nudgeOrResetControlForConnection(clientId);

    vi.advanceTimersByTime(15_000);

    expect(control.send).not.toHaveBeenCalled();
    expect(control.close).not.toHaveBeenCalled();
  });

  it("resets control when the client remains connected but no server-data socket appears", () => {
    vi.useFakeTimers();
    const clientId = "clt_waiting_for_daemon";
    const control = createMockSocket();
    const client = createMockSocket({
      role: "client",
      connectionId: clientId,
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const { state, setTagSockets } = createMockState();

    setTagSockets("server-control", [control]);
    setTagSockets("client", [client]);
    setTagSockets(`client:${clientId}`, [client]);
    setTagSockets(`server:${clientId}`, []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    (
      relay as unknown as { nudgeOrResetControlForConnection(id: string): void }
    ).nudgeOrResetControlForConnection(clientId);

    vi.advanceTimersByTime(10_000);
    expect(control.send).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5_000);
    expect(control.close).toHaveBeenCalledWith(1011, "Control unresponsive");
  });

  it("does not replace existing client sockets for the same connectionId", async () => {
    const existingClient = createMockSocket({
      version: "2",
      role: "client",
      connectionId: "clt_same_session",
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const { state, setTagSockets } = createMockState();
    setTagSockets("client:clt_same_session", [existingClient]);
    setTagSockets("client", [existingClient]);

    await withMockWebSocketPair(async () => {
      const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
      const req = new Request(
        "https://relay.test/ws?role=client&serverId=srv_test&connectionId=clt_same_session&v=2",
        {
          headers: {
            Upgrade: "websocket",
          },
        },
      );

      await relay.fetch(req).catch(swallow);
      expect(existingClient.close).not.toHaveBeenCalled();
    });
  });

  it("keeps server data socket alive while at least one client socket remains", () => {
    const clientId = "clt_multi";
    const disconnectedClient = createMockSocket({
      version: "2",
      role: "client",
      connectionId: clientId,
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const stillConnectedClient = createMockSocket({
      version: "2",
      role: "client",
      connectionId: clientId,
      serverId: "srv_test",
      createdAt: Date.now(),
    });
    const serverData = createMockSocket();
    const control = createMockSocket();
    const { state, setTagSockets } = createMockState();

    setTagSockets("server-control", [control]);
    setTagSockets(`server:${clientId}`, [serverData]);
    setTagSockets("client", [stillConnectedClient]);
    setTagSockets(`client:${clientId}`, [stillConnectedClient]);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    relay.webSocketClose(
      disconnectedClient as unknown as WebSocket,
      1001,
      "Client disconnected",
      true,
    );

    expect(serverData.close).not.toHaveBeenCalled();
    expect(control.send).not.toHaveBeenCalledWith(
      JSON.stringify({ type: "disconnected", connectionId: clientId }),
    );
  });
});

describe("RelayDurableObject frame buffering on send failure", () => {
  const clientAttachment = (connectionId: string) => ({
    version: "2",
    role: "client",
    connectionId,
    serverId: "srv_test",
    createdAt: Date.now(),
  });

  async function connectServerData(
    relay: InstanceType<typeof RelayDurableObject>,
    connectionId: string,
    send: MockSocket["send"],
  ): Promise<void> {
    await withMockWebSocketPair(async ({ serverWs }) => {
      serverWs.send = send;
      const req = new Request(
        `https://relay.test/ws?role=server&serverId=srv_test&connectionId=${connectionId}&v=2`,
        { headers: { Upgrade: "websocket" } },
      );
      await relay.fetch(req).catch(swallow);
    });
  }

  it("re-buffers the failed frame and every frame behind it, in order, when a flush send throws", async () => {
    const connectionId = "clt_flush_fails";
    const client = createMockSocket(clientAttachment(connectionId));
    const { state, setTagSockets } = createMockState();
    setTagSockets(`server:${connectionId}`, []);
    setTagSockets("server-control", []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    for (const frame of ["f1", "f2", "f3"]) {
      relay.webSocketMessage(client as unknown as WebSocket, frame);
    }

    const firstAttempt: string[] = [];
    let calls = 0;
    await connectServerData(
      relay,
      connectionId,
      vi.fn((frame: unknown) => {
        calls += 1;
        if (calls === 2) throw new Error("send failed");
        firstAttempt.push(String(frame));
      }) as unknown as MockSocket["send"],
    );
    expect(firstAttempt).toEqual(["f1"]);

    const secondAttempt: string[] = [];
    await connectServerData(
      relay,
      connectionId,
      vi.fn((frame: unknown) => {
        secondAttempt.push(String(frame));
      }) as unknown as MockSocket["send"],
    );
    expect(secondAttempt).toEqual(["f2", "f3"]);
    expect([...firstAttempt, ...secondAttempt]).toEqual(["f1", "f2", "f3"]);
  });

  it("buffers a client frame whose forward to the server socket throws, and delivers it on reconnect", async () => {
    const connectionId = "clt_forward_fails";
    const client = createMockSocket(clientAttachment(connectionId));
    const deadServer = createMockSocket();
    deadServer.send = vi.fn(() => {
      throw new Error("send failed");
    });
    const { state, setTagSockets } = createMockState();
    setTagSockets(`server:${connectionId}`, [deadServer]);
    setTagSockets("server-control", []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    relay.webSocketMessage(client as unknown as WebSocket, "forwarded-later");

    setTagSockets(`server:${connectionId}`, []);
    const delivered: string[] = [];
    await connectServerData(
      relay,
      connectionId,
      vi.fn((frame: unknown) => {
        delivered.push(String(frame));
      }) as unknown as MockSocket["send"],
    );
    expect(delivered).toEqual(["forwarded-later"]);
  });

  it("buffers behind unsent frames instead of letting a direct send overtake them", async () => {
    const connectionId = "clt_buffer_aware";
    const client = createMockSocket(clientAttachment(connectionId));
    const deadServer = createMockSocket();
    deadServer.send = vi.fn(() => {
      throw new Error("send failed");
    });
    const { state, setTagSockets } = createMockState();
    setTagSockets(`server:${connectionId}`, [deadServer]);
    setTagSockets("server-control", []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);
    relay.webSocketMessage(client as unknown as WebSocket, "f1");

    const healthyServer = createMockSocket();
    setTagSockets(`server:${connectionId}`, [healthyServer]);
    relay.webSocketMessage(client as unknown as WebSocket, "f2");
    expect(healthyServer.send).not.toHaveBeenCalled();

    setTagSockets(`server:${connectionId}`, []);
    const delivered: string[] = [];
    await connectServerData(
      relay,
      connectionId,
      vi.fn((frame: unknown) => {
        delivered.push(String(frame));
      }) as unknown as MockSocket["send"],
    );
    expect(delivered).toEqual(["f1", "f2"]);
  });

  it("buffers a client frame only when no registered server socket delivers it", async () => {
    const client = createMockSocket(clientAttachment("clt_multi_partial"));
    const deadServer = createMockSocket();
    deadServer.send = vi.fn(() => {
      throw new Error("send failed");
    });
    const liveServer = createMockSocket();
    const { state, setTagSockets } = createMockState();
    setTagSockets("server-control", []);

    const relay = new RelayDurableObject(state as unknown as DurableObjectStateArg);

    // One of two registered sockets delivers: nothing is buffered, so a reconnect
    // flush must not redeliver a duplicate.
    setTagSockets("server:clt_multi_partial", [deadServer, liveServer]);
    relay.webSocketMessage(client as unknown as WebSocket, "delivered-once");
    expect(liveServer.send).toHaveBeenCalledWith("delivered-once");

    setTagSockets("server:clt_multi_partial", []);
    const redelivered: string[] = [];
    await connectServerData(
      relay,
      "clt_multi_partial",
      vi.fn((frame: unknown) => {
        redelivered.push(String(frame));
      }) as unknown as MockSocket["send"],
    );
    expect(redelivered).toEqual([]);

    // No registered socket delivers: the frame is buffered exactly once.
    const secondDead = createMockSocket();
    secondDead.send = vi.fn(() => {
      throw new Error("send failed");
    });
    setTagSockets("server:clt_multi_partial", [deadServer, secondDead]);
    relay.webSocketMessage(client as unknown as WebSocket, "buffered-once");

    setTagSockets("server:clt_multi_partial", []);
    const bufferedDelivery: string[] = [];
    await connectServerData(
      relay,
      "clt_multi_partial",
      vi.fn((frame: unknown) => {
        bufferedDelivery.push(String(frame));
      }) as unknown as MockSocket["send"],
    );
    expect(bufferedDelivery).toEqual(["buffered-once"]);
  });
});

describe("relay worker endpoint routing", () => {
  it("routes missing v to legacy v1 isolated DO ids", async () => {
    const fetch = vi.fn(
      async (request: Request) => new Response(`ok:${new URL(request.url).searchParams.get("v")}`),
    );
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const response = await relayWorker.fetch(
      new Request("https://relay.test/ws?serverId=srv_test&role=server"),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(idFromName).toHaveBeenCalledWith("relay-v1:srv_test");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(response.text()).resolves.toBe("ok:1");
  });

  it("routes v=2 to v2 isolated DO ids", async () => {
    const fetch = vi.fn(
      async (request: Request) => new Response(`ok:${new URL(request.url).searchParams.get("v")}`),
    );
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const response = await relayWorker.fetch(
      new Request("https://relay.test/ws?serverId=srv_test&role=server&v=2"),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(idFromName).toHaveBeenCalledWith("relay-v2:srv_test");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(response.text()).resolves.toBe("ok:2");
  });

  it("rejects invalid v values", async () => {
    const fetch = vi.fn();
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const response = await relayWorker.fetch(
      new Request("https://relay.test/ws?serverId=srv_test&role=server&v=nope"),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe("Invalid v parameter (expected 1 or 2)");
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects role=server rt-* connections without auth before touching Durable Objects", async () => {
    const fetch = vi.fn();
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const response = await relayWorker.fetch(
      new Request(`https://relay.test/ws?serverId=${routeId}&role=server&v=2`),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("x-paseo-relay-error")).toBe("missing_auth");
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects role=server rt-* connections with malformed auth before touching Durable Objects", async () => {
    const fetch = vi.fn();
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const response = await relayWorker.fetch(
      new Request(`https://relay.test/ws?serverId=${routeId}&role=server&v=2`, {
        headers: { Authorization: "Bearer preimage.v1.bad" },
      }),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("x-paseo-relay-error")).toBe("invalid_auth");
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects role=server bad-grammar rt-* routes with route_denied before touching Durable Objects", async () => {
    const fetch = vi.fn();
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const response = await relayWorker.fetch(
      new Request("https://relay.test/ws?serverId=rt-bad&role=server&v=2"),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("x-paseo-relay-error")).toBe("route_denied");
    expect(idFromName).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("admits role=server rt-* connections with matching preimage auth to the DO", async () => {
    const fetch = vi.fn(async () => new Response("ok"));
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const response = await relayWorker.fetch(
      new Request(`https://relay.test/ws?serverId=${routeId}&role=server&v=2`, {
        headers: { Authorization: `Bearer preimage.v1.${"A".repeat(43)}` },
      }),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith(`relay-v2:${routeId}`);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("allows role=client rt-* connections without Authorization header", async () => {
    const fetch = vi.fn(async () => new Response("ok"));
    const get = vi.fn(() => ({ fetch }));
    const idFromName = vi.fn(() => ({ toString: () => "id" }));

    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const response = await relayWorker.fetch(
      new Request(`https://relay.test/ws?serverId=${routeId}&role=client&v=2`),
      { RELAY: { idFromName, get } } as unknown as RelayEnvArg,
    );

    expect(response.status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith(`relay-v2:${routeId}`);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
