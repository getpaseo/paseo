import { describe, expect, it } from "vitest";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { buildConnectedClientsSnapshot, type ConnectedClientRecord } from "./connected-clients.js";

function makeRecord(overrides: Partial<ConnectedClientRecord> = {}): ConnectedClientRecord {
  return {
    sessionId: "sess_1",
    principalId: "owner",
    clientType: "mobile",
    clientInfo: { name: "Mo's MacBook Pro", platform: "macos" },
    appVersion: "0.18.1",
    permissions: OWNER_PERMISSIONS,
    connectedAt: "2026-11-28T10:00:00.000Z",
    socketCount: 1,
    isCurrentSession: false,
    isEphemeralPlugin: false,
    pluginId: null,
    viaSessionId: null,
    servesHostLink: false,
    identity: { transport: "direct", peer: "local_ipc" },
    ...overrides,
  };
}

describe("buildConnectedClientsSnapshot", () => {
  it("sorts current session first, preserves principalId and clientType, and separates transport from clientType", () => {
    const snapshot = buildConnectedClientsSnapshot(
      [
        makeRecord({
          sessionId: "sess_hub",
          principalId: "hub:dmn_1",
          clientType: "hub",
          clientInfo: null,
          appVersion: null,
          permissions: ["hub.execute", "workspace.read"],
          identity: { transport: "hub", peer: "external" },
          connectedAt: "2026-11-25T10:00:00.000Z",
        }),
        makeRecord({
          sessionId: "sess_phone_via_hub",
          principalId: "princ_alex",
          clientType: "mobile",
          clientInfo: { name: "Alex's iPhone", platform: "ios" },
          permissions: ["daemon.read", "workspace.read"],
          identity: { transport: "hub", peer: "external" },
          connectedAt: "2026-11-27T10:00:00.000Z",
        }),
        makeRecord({
          sessionId: "sess_phone",
          principalId: "owner",
          clientInfo: { name: "Mo's iPhone", platform: "ios" },
          permissions: ["daemon.read", "workspace.read"],
          identity: {
            transport: "direct",
            peer: "external",
            localEndpoint: "100.87.1.2:6767",
          },
          connectedAt: "2026-11-28T11:00:00.000Z",
        }),
        makeRecord({
          sessionId: "sess_me",
          principalId: "owner",
          isCurrentSession: true,
          connectedAt: "2026-11-28T12:00:00.000Z",
        }),
      ],
      {
        isTailscaleEndpoint: (endpoint) => endpoint === "100.87.1.2:6767",
      },
    );

    expect(snapshot.sessions.map((entry) => entry.sessionId)).toEqual([
      "sess_me",
      "sess_hub",
      "sess_phone_via_hub",
      "sess_phone",
    ]);
    expect(snapshot.sessions[0]).toMatchObject({
      isCurrentSession: true,
      principalId: "owner",
      clientType: "mobile",
      platform: "macos",
      transport: "local_ipc",
    });
    expect(snapshot.sessions[1]).toMatchObject({
      principalId: "hub:dmn_1",
      clientType: "hub",
      name: "Paseo Hub",
      transport: "hub",
      permissions: ["hub.execute", "workspace.read"],
    });
    // Transport "hub" never overwrites clientType "mobile".
    expect(snapshot.sessions[2]).toMatchObject({
      principalId: "princ_alex",
      clientType: "mobile",
      platform: "ios",
      name: "Alex's iPhone",
      transport: "hub",
      permissions: ["daemon.read", "workspace.read"],
    });
    expect(snapshot.sessions[3]).toMatchObject({
      principalId: "owner",
      clientType: "mobile",
      platform: "ios",
      name: "Mo's iPhone",
      transport: "tailscale",
      permissions: ["daemon.read", "workspace.read"],
    });
  });

  it("hides ephemeral plugin and cli/mcp sessions by default unless includeInternal is true", () => {
    const records = [
      makeRecord({ sessionId: "sess_app", isCurrentSession: true }),
      makeRecord({
        sessionId: "sess_cli",
        clientType: "cli",
        clientInfo: null,
      }),
      makeRecord({
        sessionId: "sess_plugin",
        clientType: "cli",
        clientInfo: null,
        isEphemeralPlugin: true,
        pluginId: "foo",
      }),
    ];

    expect(buildConnectedClientsSnapshot(records).sessions.map((c) => c.sessionId)).toEqual([
      "sess_app",
    ]);
    expect(
      buildConnectedClientsSnapshot(records, { includeInternal: true }).sessions.map(
        (c) => c.sessionId,
      ),
    ).toEqual(["sess_app", "sess_cli", "sess_plugin"]);
  });

  it("emits host-link sessions and routed sessions as flat first-class entries", () => {
    const peerDaemon = makeRecord({
      sessionId: "sess_peer",
      principalId: "owner",
      clientType: "cli",
      clientInfo: { name: "mac-studio" },
      permissions: ["daemon.read", "workspace.read", "workspace.write"],
      identity: { transport: "relay", peer: "external" },
      servesHostLink: true,
      connectedAt: "2026-11-28T10:00:00.000Z",
    });
    const routedPhone = makeRecord({
      sessionId: "sess_routed",
      principalId: "princ_phone",
      clientType: "mobile",
      clientInfo: { name: "Mo's iPhone", platform: "ios" },
      appVersion: "0.18.1",
      permissions: ["daemon.read", "workspace.read"],
      viaSessionId: "sess_peer",
      connectedAt: "2026-11-28T10:05:00.000Z",
    });

    const snapshot = buildConnectedClientsSnapshot([peerDaemon, routedPhone]);
    expect(snapshot.sessions).toMatchObject([
      {
        sessionId: "sess_peer",
        principalId: "owner",
        isCurrentSession: false,
        name: "mac-studio",
        platform: null,
        clientType: "cli",
        appVersion: "0.18.1",
        transport: "relay",
        servesHostLink: true,
        permissions: ["daemon.read", "workspace.read", "workspace.write"],
        connectedAt: "2026-11-28T10:00:00.000Z",
        socketCount: 1,
      },
      {
        sessionId: "sess_routed",
        principalId: "princ_phone",
        isCurrentSession: false,
        name: "Mo's iPhone",
        platform: "ios",
        clientType: "mobile",
        appVersion: "0.18.1",
        transport: "via",
        viaSessionId: "sess_peer",
        permissions: ["daemon.read", "workspace.read"],
        connectedAt: "2026-11-28T10:05:00.000Z",
        socketCount: 1,
      },
    ]);
  });

  it("sanitizes client-claimed display strings by stripping control and BiDi override characters", () => {
    const snapshot = buildConnectedClientsSnapshot([
      makeRecord({
        sessionId: "sess_dirty",
        clientInfo: {
          name: "  Evil\u202E\u0007\n\tDevice\u2066Name\u200F  ",
          platform: "macos",
          appKind: "desktop\r\n",
          osName: "macOS\u001B[31m",
          osVersion: "15.3\u202A.1",
          deviceModel: "MacBook\t\tPro",
          browserName: "Chrome\u007F",
        },
        appVersion: "0.19.0\n",
      }),
    ]);

    expect(snapshot.sessions[0]).toMatchObject({
      name: "Evil DeviceName",
      appKind: "desktop",
      osName: "macOS[31m",
      osVersion: "15.3.1",
      deviceModel: "MacBook Pro",
      browserName: "Chrome",
      appVersion: "0.19.0",
    });
  });

  it("normalizes daemon-observed direct/Tailscale IPs and omits IP on local_ipc, via, relay, and hub", () => {
    const snapshot = buildConnectedClientsSnapshot(
      [
        makeRecord({
          sessionId: "sess_tailscale",
          identity: {
            transport: "direct",
            peer: "external",
            localEndpoint: "100.87.1.2:6767",
            remoteAddress: "::ffff:100.84.12.9",
          },
        }),
        makeRecord({
          sessionId: "sess_direct_v6",
          identity: {
            transport: "direct",
            peer: "external",
            remoteAddress: "2001:db8::42",
          },
        }),
        makeRecord({
          sessionId: "sess_ipc",
          identity: {
            transport: "direct",
            peer: "local_ipc",
            remoteAddress: "127.0.0.1",
          },
        }),
        makeRecord({
          sessionId: "sess_relay",
          identity: {
            transport: "relay",
            peer: "external",
            remoteAddress: "198.51.100.1",
          },
        }),
        makeRecord({
          sessionId: "sess_via",
          viaSessionId: "sess_peer",
          identity: {
            transport: "direct",
            peer: "loopback",
            remoteAddress: "127.0.0.1",
          },
        }),
      ],
      { isTailscaleEndpoint: (endpoint) => endpoint === "100.87.1.2:6767" },
    );

    const byId = new Map(snapshot.sessions.map((s) => [s.sessionId, s]));
    expect(byId.get("sess_tailscale")).toMatchObject({
      transport: "tailscale",
      remoteIp: "100.84.12.9",
      ipSource: "direct",
    });
    expect(byId.get("sess_direct_v6")).toMatchObject({
      transport: "direct",
      remoteIp: "2001:db8::42",
      ipSource: "direct",
    });
    expect(byId.get("sess_ipc")).toMatchObject({
      transport: "local_ipc",
      remoteIp: null,
      ipSource: null,
    });
    expect(byId.get("sess_relay")).toMatchObject({
      transport: "relay",
      remoteIp: null,
      ipSource: null,
    });
    expect(byId.get("sess_via")).toMatchObject({
      transport: "via",
      remoteIp: null,
      ipSource: null,
    });
  });

  it("classifies legacy 0.18.x Electron direct connections as desktop via User-Agent fallback", () => {
    const snapshot = buildConnectedClientsSnapshot([
      makeRecord({
        sessionId: "sess_legacy_electron",
        clientType: "mobile",
        clientInfo: null,
        appVersion: "0.18.2",
        identity: {
          transport: "direct",
          peer: "external",
          remoteAddress: "192.168.1.25",
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Paseo/0.18.2 Chrome/130.0.0.0 Electron/33.2.0 Safari/537.36",
        },
      }),
    ]);

    expect(snapshot.sessions[0]).toMatchObject({
      appKind: "desktop",
      platform: "macos",
      osName: "macOS",
      remoteIp: "192.168.1.25",
      ipSource: "direct",
    });
  });

  it("emits deviceKey and authMethod on session summaries", () => {
    const snapshot = buildConnectedClientsSnapshot([
      makeRecord({
        sessionId: "sess_auth",
        principalId: "owner",
        clientId: "cid_abc123",
        authMethod: "password",
      }),
    ]);

    expect(snapshot.sessions[0]).toMatchObject({
      deviceKey: "client:owner:cid_abc123",
      authMethod: "password",
    });
  });
});

describe("owner-given device names", () => {
  it("shows the owner's name and keeps the reported name for devices that have one", () => {
    const snapshot = buildConnectedClientsSnapshot(
      [
        makeRecord({ sessionId: "sess_named", clientId: "cid_named" }),
        makeRecord({
          sessionId: "sess_plain",
          clientId: "cid_plain",
          clientInfo: { name: "Phone", platform: "ios" },
        }),
        makeRecord({ sessionId: "sess_anonymous", clientInfo: { name: "Legacy" } }),
      ],
      {
        resolveOwnerName: (deviceKey) =>
          deviceKey === "client:owner:cid_named" ? "Work laptop" : null,
      },
    );
    const byId = new Map(snapshot.sessions.map((session) => [session.sessionId, session]));
    expect(byId.get("sess_named")).toMatchObject({
      name: "Work laptop",
      reportedName: "Mo's MacBook Pro",
    });
    expect(byId.get("sess_plain")?.name).toBe("Phone");
    expect(byId.get("sess_plain")).not.toHaveProperty("reportedName");
    expect(byId.get("sess_anonymous")?.name).toBe("Legacy");
  });
});
