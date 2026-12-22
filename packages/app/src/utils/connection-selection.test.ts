import { describe, expect, it } from "vitest";
import type { HostConnection } from "@/types/host-connection";
import {
  isLocalIpcConnection,
  orderConnectionsForProbe,
  selectBestConnection,
  selectPriorityUpgradeConnection,
  type ConnectionCandidate,
  type ConnectionProbeState,
} from "./connection-selection";

function makeDirect(id: string, endpoint: string): HostConnection {
  return { id, type: "directTcp", endpoint };
}

function makeSocket(id: string, path: string): HostConnection {
  return { id, type: "directSocket", path };
}

function makePipe(id: string, path: string): HostConnection {
  return { id, type: "directPipe", path };
}

function makeRelay(id: string, relayEndpoint: string, daemonPublicKeyB64 = "abc"): HostConnection {
  return { id, type: "relay", relayEndpoint, daemonPublicKeyB64 };
}

function probes(input: Record<string, ConnectionProbeState>): Map<string, ConnectionProbeState> {
  return new Map(Object.entries(input));
}

describe("selectBestConnection", () => {
  it("uses a route only when no non-routed connection is available", () => {
    const candidates: ConnectionCandidate[] = [
      {
        connectionId: "via:origin",
        connection: { id: "via:origin", type: "routed", originServerId: "origin" },
      },
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
    ];
    const probeByConnectionId = probes({
      "via:origin": { status: "available", latencyMs: 5 },
      "direct:a": { status: "available", latencyMs: 80 },
    });
    expect(selectBestConnection({ candidates, probeByConnectionId })).toBe("direct:a");
    probeByConnectionId.set("direct:a", { status: "unavailable", latencyMs: null });
    expect(selectBestConnection({ candidates, probeByConnectionId })).toBe("via:origin");
  });

  it("picks the available connection with lowest latency regardless of transport", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "available", latencyMs: 84 },
        "relay:b": { status: "available", latencyMs: 34 },
      }),
    });

    expect(selected).toBe("relay:b");
  });

  it("picks the lowest-latency connection among mixed transport candidates", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      { connectionId: "direct:c", connection: makeDirect("direct:c", "c:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "available", latencyMs: 84 },
        "direct:c": { status: "available", latencyMs: 41 },
        "relay:b": { status: "available", latencyMs: 12 },
      }),
    });

    expect(selected).toBe("relay:b");
  });

  it("ignores unavailable and pending probes", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
      { connectionId: "direct:c", connection: makeDirect("direct:c", "c:6767") },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "pending", latencyMs: null },
        "relay:b": { status: "unavailable", latencyMs: null },
        "direct:c": { status: "available", latencyMs: 41 },
      }),
    });

    expect(selected).toBe("direct:c");
  });

  it("returns null when no candidates are available", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "pending", latencyMs: null },
        "relay:b": { status: "unavailable", latencyMs: null },
      }),
    });

    expect(selected).toBeNull();
  });

  it("returns null when no probes are available even if candidates exist", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "unavailable", latencyMs: null },
        "relay:b": { status: "pending", latencyMs: null },
      }),
    });

    expect(selected).toBeNull();
  });

  it("prefers available local IPC over direct TCP even when TCP reports lower latency", () => {
    const tcp = makeDirect("direct:localhost:6767", "localhost:6767");
    const socket = makeSocket("socket:/tmp/owner.sock", "/tmp/owner.sock");
    const pipe = makePipe("pipe:\\\\.\\pipe\\paseo-owner-a", "\\\\.\\pipe\\paseo-owner-a");

    expect(
      selectBestConnection({
        candidates: [
          { connectionId: tcp.id, connection: tcp },
          { connectionId: socket.id, connection: socket },
        ],
        probeByConnectionId: probes({
          [tcp.id]: { status: "available", latencyMs: 1 },
          [socket.id]: { status: "available", latencyMs: 3 },
        }),
        preferredConnectionId: tcp.id,
      }),
    ).toBe(socket.id);

    expect(
      selectBestConnection({
        candidates: [
          { connectionId: tcp.id, connection: tcp },
          { connectionId: pipe.id, connection: pipe },
        ],
        probeByConnectionId: probes({
          [tcp.id]: { status: "available", latencyMs: 1 },
          [pipe.id]: { status: "available", latencyMs: 2 },
        }),
        preferredConnectionId: pipe.id,
      }),
    ).toBe(pipe.id);
  });

  it("prefers preferredConnectionId among available local IPC routes and breaks network latency ties", () => {
    const socketA = makeSocket("socket:/tmp/a.sock", "/tmp/a.sock");
    const socketB = makeSocket("socket:/tmp/b.sock", "/tmp/b.sock");

    expect(
      selectBestConnection({
        candidates: [
          { connectionId: socketA.id, connection: socketA },
          { connectionId: socketB.id, connection: socketB },
        ],
        probeByConnectionId: probes({
          [socketA.id]: { status: "available", latencyMs: 0.4 },
          [socketB.id]: { status: "available", latencyMs: 0.8 },
        }),
        preferredConnectionId: socketB.id,
      }),
    ).toBe(socketB.id);

    const directA = makeDirect("direct:a", "a:6767");
    const relayB = makeRelay("relay:b", "relay.example:443");
    expect(
      selectBestConnection({
        candidates: [
          { connectionId: directA.id, connection: directA },
          { connectionId: relayB.id, connection: relayB },
        ],
        probeByConnectionId: probes({
          [directA.id]: { status: "available", latencyMs: 20 },
          [relayB.id]: { status: "available", latencyMs: 20 },
        }),
        preferredConnectionId: relayB.id,
      }),
    ).toBe(relayB.id);
  });

  it("still picks the lowest-latency network route even when another network route is preferred", () => {
    const directA = makeDirect("direct:a", "a:6767");
    const relayB = makeRelay("relay:b", "relay.example:443");

    expect(
      selectBestConnection({
        candidates: [
          { connectionId: directA.id, connection: directA },
          { connectionId: relayB.id, connection: relayB },
        ],
        probeByConnectionId: probes({
          [directA.id]: { status: "available", latencyMs: 84 },
          [relayB.id]: { status: "available", latencyMs: 34 },
        }),
        preferredConnectionId: directA.id,
      }),
    ).toBe(relayB.id);
  });
});

describe("isLocalIpcConnection", () => {
  it("identifies Unix sockets and Windows named pipes only", () => {
    expect(isLocalIpcConnection(makeSocket("socket:/tmp/a.sock", "/tmp/a.sock"))).toBe(true);
    expect(isLocalIpcConnection(makePipe("pipe:\\\\.\\pipe\\p", "\\\\.\\pipe\\p"))).toBe(true);
    expect(isLocalIpcConnection(makeDirect("direct:localhost:6767", "localhost:6767"))).toBe(false);
    expect(isLocalIpcConnection(makeRelay("relay:b", "relay.example:443"))).toBe(false);
  });
});

describe("orderConnectionsForProbe", () => {
  it("places preferred local IPC first, then other local IPC, then preferred network, then rest", () => {
    const tcp = makeDirect("direct:localhost:6767", "localhost:6767");
    const relay = makeRelay("relay:a", "relay.example:443");
    const socketOther = makeSocket("socket:/tmp/old.sock", "/tmp/old.sock");
    const socketPreferred = makeSocket("socket:/tmp/owner.sock", "/tmp/owner.sock");

    expect(
      orderConnectionsForProbe([tcp, relay, socketOther, socketPreferred], socketPreferred.id).map(
        (c) => c.id,
      ),
    ).toEqual([socketPreferred.id, socketOther.id, tcp.id, relay.id]);

    expect(orderConnectionsForProbe([tcp, relay], relay.id).map((c) => c.id)).toEqual([
      relay.id,
      tcp.id,
    ]);
  });
});

describe("selectPriorityUpgradeConnection", () => {
  it("upgrades an active network route to an available local IPC route", () => {
    const tcp = makeDirect("direct:localhost:6767", "localhost:6767");
    const socket = makeSocket("socket:/tmp/owner.sock", "/tmp/owner.sock");

    expect(
      selectPriorityUpgradeConnection({
        activeConnection: tcp,
        candidates: [socket],
        probeByConnectionId: probes({
          [socket.id]: { status: "available", latencyMs: 0.5 },
        }),
        preferredConnectionId: socket.id,
      }),
    ).toBe(socket.id);
  });

  it("upgrades a non-preferred local IPC route to a preferred available local IPC route", () => {
    const oldSocket = makeSocket("socket:/tmp/old.sock", "/tmp/old.sock");
    const newSocket = makeSocket("socket:/tmp/new.sock", "/tmp/new.sock");

    expect(
      selectPriorityUpgradeConnection({
        activeConnection: oldSocket,
        candidates: [newSocket],
        probeByConnectionId: probes({
          [newSocket.id]: { status: "available", latencyMs: 0.6 },
        }),
        preferredConnectionId: newSocket.id,
      }),
    ).toBe(newSocket.id);
  });

  it("never upgrades from a healthy local IPC route to a network route or non-preferred IPC route", () => {
    const ownerSocket = makeSocket("socket:/tmp/owner.sock", "/tmp/owner.sock");
    const otherSocket = makeSocket("socket:/tmp/other.sock", "/tmp/other.sock");
    const tcp = makeDirect("direct:localhost:6767", "localhost:6767");

    expect(
      selectPriorityUpgradeConnection({
        activeConnection: ownerSocket,
        candidates: [tcp, otherSocket],
        probeByConnectionId: probes({
          [tcp.id]: { status: "available", latencyMs: 0.1 },
          [otherSocket.id]: { status: "available", latencyMs: 0.1 },
        }),
        preferredConnectionId: ownerSocket.id,
      }),
    ).toBeNull();
  });

  it("returns null for non-IPC candidates even when one is preferredConnectionId", () => {
    const tailscale = makeDirect("direct:100.64.0.1:6767", "100.64.0.1:6767");
    const lan = makeDirect("direct:192.168.1.10:6767", "192.168.1.10:6767");

    expect(
      selectPriorityUpgradeConnection({
        activeConnection: tailscale,
        candidates: [lan],
        probeByConnectionId: probes({
          [lan.id]: { status: "available", latencyMs: 1 },
        }),
        preferredConnectionId: lan.id,
      }),
    ).toBeNull();
  });
});
