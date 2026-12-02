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
    expect(snapshot.sessions).toEqual([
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
});
