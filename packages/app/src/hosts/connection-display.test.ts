import { describe, expect, it } from "vitest";
import { en } from "@/i18n/resources/en";
import type { ActiveConnection } from "@/runtime/host-runtime";
import type { HostConnection, HostProfile } from "@/types/host-connection";
import {
  describeActiveConnection,
  describeDisplayedConnection,
  describeHostConnection,
  formatConnectionEndpoint,
  type HostConnectionDetailKind,
  isTailscaleEndpoint,
} from "./connection-display";

describe("isTailscaleEndpoint", () => {
  it("recognizes MagicDNS .ts.net hostnames with or without ports", () => {
    expect(isTailscaleEndpoint("mac-mini.tail123.ts.net:6767")).toBe(true);
    expect(isTailscaleEndpoint("Mac-Mini.Tail123.TS.NET:443")).toBe(true);
    expect(isTailscaleEndpoint("devbox.tailnet.ts.net")).toBe(true);
    expect(isTailscaleEndpoint(".ts.net")).toBe(false);
  });

  it("recognizes Tailscale IPv4 CGNAT (100.64.0.0/10) and IPv6 ULA addresses", () => {
    expect(isTailscaleEndpoint("100.64.0.1:6767")).toBe(true);
    expect(isTailscaleEndpoint("100.100.42.9:6767")).toBe(true);
    expect(isTailscaleEndpoint("100.127.255.254:6767")).toBe(true);
    expect(isTailscaleEndpoint("100.63.255.255:6767")).toBe(false);
    expect(isTailscaleEndpoint("100.128.0.1:6767")).toBe(false);
    expect(isTailscaleEndpoint("[fd7a:115c:a1e0::1]:6767")).toBe(true);
  });

  it("does not misclassify LAN, localhost, or ordinary domains", () => {
    expect(isTailscaleEndpoint("localhost:6767")).toBe(false);
    expect(isTailscaleEndpoint("127.0.0.1:6767")).toBe(false);
    expect(isTailscaleEndpoint("192.168.1.25:6767")).toBe(false);
    expect(isTailscaleEndpoint("relay.paseo.sh:443")).toBe(false);
    expect(isTailscaleEndpoint("not-ts.net.example.com:6767")).toBe(false);
  });
});

const MAC_SOCKET = "/var/folders/zz/abc123/T/paseo-501/owner-a1b2c3d4e5f6a7b8.sock";

function socket(path: string): HostConnection {
  return { id: `socket:${path}`, type: "directSocket", path };
}

function pipe(path: string): HostConnection {
  return { id: `pipe:${path}`, type: "directPipe", path };
}

function tcp(endpoint: string): HostConnection {
  return { id: `direct:${endpoint}`, type: "directTcp", endpoint };
}

function hostProfile(
  overrides: Partial<HostProfile> & Pick<HostProfile, "connections">,
): HostProfile {
  return {
    serverId: "srv_1",
    label: "Host",
    appearance: {} as HostProfile["appearance"],
    lifecycle: {},
    preferredConnectionId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("describeHostConnection: local routes", () => {
  it("shows a long socket path as plain Local when compact, and its last two segments when detailed", () => {
    expect(describeHostConnection(socket(MAC_SOCKET))).toEqual({
      compact: { kind: "local" },
      detail: { kind: "localSocket", endpoint: "…/paseo-501/owner-a1b2c3d4e5f6a7b8.sock" },
    });
    expect(describeHostConnection(socket("/run/user/1000/paseo/owner-1234.sock")).detail).toEqual({
      kind: "localSocket",
      endpoint: "…/paseo/owner-1234.sock",
    });
  });

  it("shows a short socket path as-is", () => {
    expect(describeHostConnection(socket("/tmp/paseo.sock")).detail).toEqual({
      kind: "localSocket",
      endpoint: "/tmp/paseo.sock",
    });
  });

  it("strips the Windows pipe prefix in the detail view", () => {
    expect(describeHostConnection(pipe("\\\\.\\pipe\\paseo-owner-9f3c2a"))).toEqual({
      compact: { kind: "local" },
      detail: { kind: "localPipe", endpoint: "paseo-owner-9f3c2a" },
    });
  });

  it("describes loopback TCP on this machine as Local compactly and Localhost in detail", () => {
    expect(describeHostConnection(tcp("localhost:6767"), { isLocalHost: true })).toEqual({
      compact: { kind: "local" },
      detail: { kind: "localhost", endpoint: "localhost:6767" },
    });
    expect(describeHostConnection(tcp("127.0.0.1:6767"), { isLocalHost: true }).detail).toEqual({
      kind: "localhost",
      endpoint: "127.0.0.1:6767",
    });
  });

  it("treats loopback TCP on another machine as a direct route", () => {
    const direct = { kind: "direct", endpoint: "localhost:6767" };
    expect(describeHostConnection(tcp("localhost:6767"), { isLocalHost: false })).toEqual({
      compact: direct,
      detail: direct,
    });
  });
});

describe("describeHostConnection: other routes", () => {
  it("keeps the same compact and detail view for Tailscale, LAN, relay, SSH and routed", () => {
    const same = (kind: string, endpoint: string) => ({
      compact: { kind, endpoint },
      detail: { kind, endpoint },
    });
    expect(describeHostConnection(tcp("mac-mini.tail123.ts.net:6767"))).toEqual(
      same("tailscale", "mac-mini.tail123.ts.net:6767"),
    );
    expect(describeHostConnection(tcp("192.168.1.25:6767"), { isLocalHost: true })).toEqual(
      same("direct", "192.168.1.25:6767"),
    );
    expect(describeHostConnection(tcp("devbox.example.com:443"))).toEqual(
      same("direct", "devbox.example.com"),
    );
    expect(
      describeHostConnection({
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "key",
      }),
    ).toEqual(same("relay", "relay.paseo.sh"));
    expect(
      describeHostConnection({
        id: "ssh:mo%40workstation::",
        type: "remoteSsh",
        host: "mo@workstation",
      }),
    ).toEqual(same("ssh", "mo@workstation"));
  });

  it("resolves a routed connection to the origin host label when it is known", () => {
    const routed: HostConnection = {
      id: "routed:srv_origin",
      type: "routed",
      originServerId: "srv_origin",
    };
    const origin = hostProfile({ serverId: "srv_origin", label: "Mac mini", connections: [] });
    expect(describeHostConnection(routed, { hosts: [origin] }).detail).toEqual({
      kind: "routed",
      endpoint: "Mac mini",
    });
    expect(describeHostConnection(routed, { hosts: [] }).detail).toEqual({
      kind: "routed",
      endpoint: "srv_origin",
    });
  });

  it("strips default HTTP/HTTPS ports only", () => {
    expect(formatConnectionEndpoint("relay.paseo.sh:443")).toBe("relay.paseo.sh");
    expect(formatConnectionEndpoint("example.com:80")).toBe("example.com");
    expect(formatConnectionEndpoint("127.0.0.1:6767")).toBe("127.0.0.1:6767");
  });
});

describe("describeDisplayedConnection", () => {
  const socketConnection = socket(MAC_SOCKET);
  const relayConnection: HostConnection = {
    id: "relay:wss:relay.paseo.sh:443",
    type: "relay",
    relayEndpoint: "relay.paseo.sh:443",
    daemonPublicKeyB64: "key",
  };

  it("describes the active connection first, using its own address", () => {
    const active: ActiveConnection = {
      type: "directSocket",
      endpoint: MAC_SOCKET,
      display: "socket",
    };
    const host = hostProfile({ connections: [relayConnection, socketConnection] });
    expect(
      describeDisplayedConnection({ host, activeConnection: active, isLocalHost: true }),
    ).toEqual({
      compact: { kind: "local" },
      detail: { kind: "localSocket", endpoint: "…/paseo-501/owner-a1b2c3d4e5f6a7b8.sock" },
    });
  });

  it("describes active relay, loopback and routed connections like their saved routes", () => {
    expect(
      describeDisplayedConnection({
        host: undefined,
        activeConnection: { type: "relay", endpoint: "relay.paseo.sh:443", display: "relay" },
      })?.compact,
    ).toEqual({ kind: "relay", endpoint: "relay.paseo.sh" });
    expect(
      describeDisplayedConnection({
        host: undefined,
        activeConnection: {
          type: "directTcp",
          endpoint: "localhost:6767",
          display: "localhost:6767",
        },
        isLocalHost: true,
      })?.compact,
    ).toEqual({ kind: "local" });
    expect(
      describeDisplayedConnection({
        host: undefined,
        activeConnection: { type: "routed", endpoint: "srv_origin", display: "via srv_origin" },
        hosts: [hostProfile({ serverId: "srv_origin", label: "Mac mini", connections: [] })],
      })?.compact,
    ).toEqual({ kind: "routed", endpoint: "Mac mini" });
  });

  it("describes only the active connection through describeActiveConnection", () => {
    const active: ActiveConnection = {
      type: "directPipe",
      endpoint: "\\\\.\\pipe\\paseo-owner-9f3c2a",
      display: "pipe",
    };
    expect(describeActiveConnection(active, { isLocalHost: true })).toEqual({
      compact: { kind: "local" },
      detail: { kind: "localPipe", endpoint: "paseo-owner-9f3c2a" },
    });
  });

  it("falls back to the preferred connection, then the first one", () => {
    const host = hostProfile({
      connections: [socketConnection, relayConnection],
      preferredConnectionId: relayConnection.id,
    });
    expect(describeDisplayedConnection({ host, activeConnection: null })?.compact.kind).toBe(
      "relay",
    );
    expect(
      describeDisplayedConnection({
        host: { ...host, preferredConnectionId: "missing" },
        activeConnection: null,
      })?.compact.kind,
    ).toBe("local");
  });

  it("returns null when there is nothing to describe", () => {
    expect(describeDisplayedConnection({ host: undefined, activeConnection: null })).toBeNull();
    expect(
      describeDisplayedConnection({
        host: hostProfile({ connections: [] }),
        activeConnection: null,
      }),
    ).toBeNull();
  });
});

describe("connection kind labels", () => {
  it("has an English label for every kind either surface can show", () => {
    const routes: HostConnection[] = [
      socket(MAC_SOCKET),
      pipe("\\\\.\\pipe\\paseo"),
      tcp("localhost:6767"),
      tcp("mac-mini.tail123.ts.net:6767"),
      tcp("192.168.1.25:6767"),
      { id: "ssh", type: "remoteSsh", host: "mo@workstation" },
      { id: "routed", type: "routed", originServerId: "srv_origin" },
      {
        id: "relay",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        daemonPublicKeyB64: "key",
      },
    ];
    const labels: Record<HostConnectionDetailKind, string> = en.settings.host.connectionKinds;
    for (const route of routes) {
      const { compact, detail } = describeHostConnection(route, { isLocalHost: true });
      expect(labels[compact.kind], compact.kind).toBeTruthy();
      expect(labels[detail.kind], detail.kind).toBeTruthy();
    }
    expect(labels.localSocket).toBe("Local socket");
    expect(labels.localPipe).toBe("Local pipe");
    expect(labels.localhost).toBe("Localhost");
  });
});
