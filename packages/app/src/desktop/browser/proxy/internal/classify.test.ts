import { describe, expect, it } from "vitest";
import type { HostConnection, HostProfile } from "@/types/host-connection";
import { defaultHostAppearance } from "@/hosts/appearance";
import {
  classifyHostBrowserRouting,
  routedOriginServerId,
  toBrowserRoutingHost,
  type BrowserRoutingHost,
  extractBrowserProxyTarget,
  isLoopbackBrowserUrl,
  isLoopbackHost,
  shouldOpenUrlInProxiedWorkspaceBrowser,
} from "./classify";

describe("loopback URL classification", () => {
  it("recognizes localhost, *.localhost, 127.x, and ::1 hosts", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
    expect(isLoopbackHost("web.localhost")).toBe(true);
    expect(isLoopbackHost("api.v2.localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);

    expect(isLoopbackHost("example.com")).toBe(false);
    expect(isLoopbackHost("localhost.example.com")).toBe(false);
    expect(isLoopbackHost("192.168.1.5")).toBe(false);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });

  it("matches only http/https loopback URLs", () => {
    expect(isLoopbackBrowserUrl("http://localhost:5173")).toBe(true);
    expect(isLoopbackBrowserUrl("https://app.localhost:6767/dashboard")).toBe(true);
    expect(isLoopbackBrowserUrl("http://127.0.0.1:3000/api")).toBe(true);
    expect(isLoopbackBrowserUrl("http://[::1]:8080")).toBe(true);

    expect(isLoopbackBrowserUrl("https://github.com/getpaseo/paseo")).toBe(false);
    expect(isLoopbackBrowserUrl("http://10.0.0.5:3000")).toBe(false);
    expect(isLoopbackBrowserUrl("ws://localhost:3000")).toBe(false);
    expect(isLoopbackBrowserUrl("not-a-url")).toBe(false);
  });
});

describe("classifyHostBrowserRouting", () => {
  const remoteTcp: HostConnection = {
    id: "direct:10.0.0.5:6767",
    type: "directTcp",
    endpoint: "10.0.0.5:6767",
  };
  const localTcp: HostConnection = {
    id: "direct:127.0.0.1:6767",
    type: "directTcp",
    endpoint: "127.0.0.1:6767",
  };
  const localSocket: HostConnection = {
    id: "socket:/tmp/paseo.sock",
    type: "directSocket",
    path: "/tmp/paseo.sock",
  };
  const remoteSsh: HostConnection = {
    id: "ssh:devbox",
    type: "remoteSsh",
    host: "devbox",
    sshPort: 2222,
    daemonPort: 6767,
  };
  const relayConn: HostConnection = {
    id: "relay:relay.paseo.sh",
    type: "relay",
    relayEndpoint: "relay.paseo.sh:443",
    useTls: true,
    daemonPublicKeyB64: "AAAA",
    minimumSecurityMode: "protected",
  };
  it("classifies local socket, pipe, and loopback directTcp connections as local", () => {
    expect(
      classifyHostBrowserRouting({
        serverId: "local-1",
        connections: [localSocket],
        activeConnection: { type: "directSocket", endpoint: "/tmp/paseo.sock", display: "socket" },
        activeConnectionId: localSocket.id,
        connectionStatus: "online",
        features: { networkTunnel: true },
        origin: null,
      }),
    ).toEqual({ kind: "local" });

    expect(
      classifyHostBrowserRouting({
        serverId: "local-2",
        connections: [localTcp],
        activeConnection: {
          type: "directTcp",
          endpoint: "127.0.0.1:6767",
          display: "127.0.0.1:6767",
        },
        activeConnectionId: localTcp.id,
        connectionStatus: "online",
        features: { networkTunnel: true },
        origin: null,
      }),
    ).toEqual({ kind: "local" });
  });

  it("classifies remote directTcp, SSH, and relay hosts with networkTunnel as supported", () => {
    expect(
      classifyHostBrowserRouting({
        serverId: "remote-tcp",
        connections: [remoteTcp],
        activeConnection: {
          type: "directTcp",
          endpoint: "10.0.0.5:6767",
          display: "10.0.0.5:6767",
        },
        activeConnectionId: remoteTcp.id,
        connectionStatus: "online",
        features: { networkTunnel: true },
        origin: null,
      }),
    ).toEqual({
      kind: "remote",
      support: "supported",
      target: "tcp://10.0.0.5:6767",
    });

    expect(extractBrowserProxyTarget("remote-ssh", remoteSsh)).toBe("ssh://devbox:2222");

    expect(extractBrowserProxyTarget("remote-relay", relayConn)).toBe(
      "relay://relay.paseo.sh:443/remote-relay?key=AAAA&ssl=true&security=protected",
    );
  });

  it("keeps a learned route pinned when routing the desktop browser", () => {
    const learned: HostConnection = {
      id: "direct:100.101.102.103:6767",
      type: "directTcp",
      endpoint: "100.101.102.103:6767",
      learnedFromConnectionId: relayConn.id,
      daemonPublicKeyB64: "cHVibGljLWtleQ",
    };
    expect(
      classifyHostBrowserRouting({
        serverId: "remote-learned",
        connections: [relayConn, learned],
        activeConnection: {
          type: "directTcp",
          endpoint: learned.endpoint,
          display: learned.endpoint,
        },
        activeConnectionId: learned.id,
        connectionStatus: "online",
        features: { networkTunnel: true },
        origin: null,
      }),
    ).toEqual({
      kind: "remote",
      support: "supported",
      target: "tcp://100.101.102.103:6767?key=cHVibGljLWtleQ&security=protected",
    });
    expect(
      extractBrowserProxyTarget("remote-learned", { ...learned, daemonPublicKeyB64: undefined }),
    ).toBeNull();
  });

  it("fails closed for old daemons, connecting hosts, and offline remote hosts", () => {
    expect(
      classifyHostBrowserRouting({
        serverId: "old-daemon",
        connections: [remoteTcp],
        activeConnection: {
          type: "directTcp",
          endpoint: "10.0.0.5:6767",
          display: "10.0.0.5:6767",
        },
        activeConnectionId: remoteTcp.id,
        connectionStatus: "online",
        features: {},
        origin: null,
      }),
    ).toEqual({ kind: "remote", support: "daemon_update_required" });

    expect(
      classifyHostBrowserRouting({
        serverId: "offline-remote",
        connections: [remoteSsh],
        activeConnection: null,
        activeConnectionId: null,
        connectionStatus: "offline",
        features: null,
        origin: null,
      }),
    ).toEqual({ kind: "remote", support: "host_offline" });

    expect(
      classifyHostBrowserRouting({
        serverId: "connecting-remote",
        connections: [relayConn],
        activeConnection: null,
        activeConnectionId: null,
        connectionStatus: "connecting",
        features: null,
        origin: null,
      }),
    ).toEqual({ kind: "remote", support: "host_connecting" });
  });

  it.each([
    ["idle", "host_connecting"],
    ["connecting", "host_connecting"],
    ["offline", "host_offline"],
  ] as const)(
    "fails closed when host profile has no saved connections and is %s",
    (connectionStatus, expectedSupport) => {
      expect(
        classifyHostBrowserRouting({
          serverId: "unhydrated-host",
          connections: [],
          activeConnection: null,
          activeConnectionId: null,
          connectionStatus,
          features: null,
          origin: null,
        }),
      ).toEqual({ kind: "remote", support: expectedSupport });
    },
  );

  it("routes only loopback URLs on supported remote hosts in Electron to a proxied browser tab", () => {
    const supportedRemote = {
      kind: "remote" as const,
      support: "supported" as const,
      target: "tcp://10.0.0.5:6767",
    };
    const oldRemote = { kind: "remote" as const, support: "daemon_update_required" as const };
    const local = { kind: "local" as const };

    expect(
      shouldOpenUrlInProxiedWorkspaceBrowser({
        isElectron: true,
        url: "http://localhost:5173",
        routing: supportedRemote,
      }),
    ).toBe(true);
    expect(
      shouldOpenUrlInProxiedWorkspaceBrowser({
        isElectron: true,
        url: "https://github.com/getpaseo/paseo",
        routing: supportedRemote,
      }),
    ).toBe(false);
    expect(
      shouldOpenUrlInProxiedWorkspaceBrowser({
        isElectron: true,
        url: "http://localhost:5173",
        routing: oldRemote,
      }),
    ).toBe(false);
    expect(
      shouldOpenUrlInProxiedWorkspaceBrowser({
        isElectron: true,
        url: "http://localhost:5173",
        routing: local,
      }),
    ).toBe(false);
    expect(
      shouldOpenUrlInProxiedWorkspaceBrowser({
        isElectron: false,
        url: "http://localhost:5173",
        routing: supportedRemote,
      }),
    ).toBe(false);
  });
});

describe("classifyHostBrowserRouting for routed hosts", () => {
  const capable = { networkTunnel: true, routedNetworkTunnel: true };
  const viaOrigin: HostConnection = { id: "via:srv-a", type: "routed", originServerId: "srv-a" };
  const routedHost: BrowserRoutingHost = {
    serverId: "srv-b",
    connections: [viaOrigin],
    activeConnection: { type: "routed", endpoint: "srv-a", display: "via srv-a" },
    activeConnectionId: viaOrigin.id,
    connectionStatus: "online",
    features: capable,
  };
  const localSocketOrigin: BrowserRoutingHost = {
    serverId: "srv-a",
    connections: [{ id: "socket:/tmp/paseo.sock", type: "directSocket", path: "/tmp/paseo.sock" }],
    activeConnection: { type: "directSocket", endpoint: "/tmp/paseo.sock", display: "socket" },
    activeConnectionId: "socket:/tmp/paseo.sock",
    connectionStatus: "online",
    features: capable,
  };
  const classify = (host: Partial<BrowserRoutingHost>, origin: BrowserRoutingHost | null) =>
    classifyHostBrowserRouting({ ...routedHost, ...host, origin });

  it("routes through a local origin daemon", () => {
    expect(classify({}, localSocketOrigin)).toEqual({
      kind: "remote",
      support: "supported",
      target: { via: "unix:///tmp/paseo.sock", serverId: "srv-b", originServerId: "srv-a" },
    });
  });

  it("routes through a loopback TCP origin instead of treating the routed host as local", () => {
    const origin: BrowserRoutingHost = {
      ...localSocketOrigin,
      connections: [{ id: "direct:127.0.0.1:6767", type: "directTcp", endpoint: "127.0.0.1:6767" }],
      activeConnection: {
        type: "directTcp",
        endpoint: "127.0.0.1:6767",
        display: "127.0.0.1:6767",
      },
      activeConnectionId: "direct:127.0.0.1:6767",
    };
    expect(classify({}, origin)).toMatchObject({
      support: "supported",
      target: { via: "tcp://127.0.0.1:6767", serverId: "srv-b" },
    });
  });

  it("carries a remote origin's password for TCP, SSH, and relay origins", () => {
    const remote = (connection: HostConnection): BrowserRoutingHost => ({
      serverId: "srv-a",
      password: "origin-secret",
      connections: [connection],
      activeConnection: null,
      activeConnectionId: connection.id,
      connectionStatus: "online",
      features: capable,
    });
    expect(
      classify(
        {},
        remote({ id: "tcp", type: "directTcp", endpoint: "a.example:6767", useTls: true }),
      ),
    ).toMatchObject({
      target: { via: "tcp://a.example:6767?ssl=true", originPassword: "origin-secret" },
    });
    expect(
      classify({}, remote({ id: "ssh", type: "remoteSsh", host: "me@a", sshPort: 2222 })),
    ).toMatchObject({
      target: { via: "ssh://me@a:2222", originPassword: "origin-secret" },
    });
    expect(
      classify(
        {},
        remote({
          id: "relay",
          type: "relay",
          relayEndpoint: "relay.paseo.sh:443",
          daemonPublicKeyB64: "AAAA",
        }),
      ),
    ).toMatchObject({
      target: {
        via: "relay://relay.paseo.sh:443/srv-a?key=AAAA&ssl=true",
        originPassword: "origin-secret",
      },
    });
  });

  it.each([
    ["connecting", "host_connecting"],
    ["idle", "host_connecting"],
    ["offline", "host_offline"],
    ["error", "host_offline"],
  ] as const)("follows an origin that is %s", (connectionStatus, support) => {
    expect(classify({}, { ...localSocketOrigin, connectionStatus })).toEqual({
      kind: "remote",
      support,
    });
  });

  it("is offline when the origin host is unknown or is itself routed", () => {
    expect(classify({}, null)).toEqual({ kind: "remote", support: "host_offline" });
    const routedOrigin: BrowserRoutingHost = {
      ...localSocketOrigin,
      connections: [{ id: "via:srv-z", type: "routed", originServerId: "srv-z" }],
      activeConnection: { type: "routed", endpoint: "srv-z", display: "via srv-z" },
      activeConnectionId: "via:srv-z",
    };
    expect(classify({}, routedOrigin)).toEqual({ kind: "remote", support: "host_offline" });
  });

  it("follows the routed host's own connection status before the origin's", () => {
    expect(classify({ connectionStatus: "connecting" }, localSocketOrigin)).toEqual({
      kind: "remote",
      support: "host_connecting",
    });
    expect(
      classify(
        { activeConnection: null, activeConnectionId: null, connectionStatus: "offline" },
        null,
      ),
    ).toEqual({ kind: "remote", support: "host_offline" });
  });

  it.each([
    ["the routed host lacks routedNetworkTunnel", { features: { networkTunnel: true } }, capable],
    ["the routed host lacks networkTunnel", { features: { routedNetworkTunnel: true } }, capable],
    ["the routed host's server info is unknown", { features: null }, capable],
    ["the origin lacks routedNetworkTunnel", {}, { networkTunnel: true }],
    ["the origin's server info is unknown", {}, null],
  ] as const)("requires a daemon update when %s", (_name, host, originFeatures) => {
    expect(classify(host, { ...localSocketOrigin, features: originFeatures })).toEqual({
      kind: "remote",
      support: "daemon_update_required",
    });
  });
});

describe("toBrowserRoutingHost", () => {
  const profile: HostProfile = {
    serverId: "srv-a",
    password: "origin-secret",
    label: "A",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [{ id: "tcp", type: "directTcp", endpoint: "a.example:6767" }],
    preferredConnectionId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("reads the profile, runtime snapshot, and server info features of one host", () => {
    expect(
      toBrowserRoutingHost({
        serverId: "srv-a",
        profile,
        snapshot: {
          activeConnection: { type: "directTcp", endpoint: "a.example:6767", display: "a" },
          activeConnectionId: "tcp",
          connectionStatus: "online",
        },
        serverInfo: { features: { networkTunnel: true, routedNetworkTunnel: true } },
      }),
    ).toEqual({
      serverId: "srv-a",
      password: "origin-secret",
      connections: profile.connections,
      activeConnection: { type: "directTcp", endpoint: "a.example:6767", display: "a" },
      activeConnectionId: "tcp",
      connectionStatus: "online",
      features: { networkTunnel: true, routedNetworkTunnel: true },
    });
  });

  it("treats a missing snapshot as offline and missing server info as unknown features", () => {
    expect(
      toBrowserRoutingHost({ serverId: "srv-x", profile: null, snapshot: null, serverInfo: null }),
    ).toEqual({
      serverId: "srv-x",
      connections: [],
      activeConnection: null,
      activeConnectionId: null,
      connectionStatus: "offline",
      features: null,
    });
    expect(
      toBrowserRoutingHost({ serverId: "srv-x", profile: null, snapshot: null, serverInfo: {} })
        .features,
    ).toEqual({});
  });

  it("names the origin only for a routed active connection", () => {
    expect(routedOriginServerId({ type: "routed", endpoint: "srv-a", display: "via srv-a" })).toBe(
      "srv-a",
    );
    expect(routedOriginServerId({ type: "directSocket", endpoint: "/s", display: "socket" })).toBe(
      null,
    );
    expect(routedOriginServerId(null)).toBe(null);
  });
});
