import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import {
  disconnectsAnyone,
  disconnectsOnlyThisDevice,
  hasUnlistedDevices,
  relayDisconnects,
} from "./relay-disconnects";

const status: DaemonRelayStatus = {
  enabled: true,
  endpoint: "relay.paseo.sh:443",
  publicEndpoint: "relay.paseo.sh:443",
  useTls: true,
  publicUseTls: true,
  state: "connected",
  connectedClientCount: 0,
  disconnectsCurrentConnection: false,
};

function session(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    principalId: "owner",
    isCurrentSession: false,
    name: sessionId,
    platform: null,
    clientType: "mobile",
    appVersion: "0.23.0",
    transport: "relay",
    permissions: [],
    connectedAt: "2026-12-01T10:00:00.000Z",
    socketCount: 1,
    ...overrides,
  };
}

const FORBIDDEN = { status: "unavailable", reason: "forbidden" } as const;

describe("relayDisconnects", () => {
  it("cuts nobody off when only local and already dropped devices are listed", () => {
    const effects = relayDisconnects(status, {
      status: "ready",
      sessions: [
        session("laptop", { transport: "local", isCurrentSession: true }),
        session("phone that left", { socketCount: 0 }),
      ],
    });
    expect(effects).toEqual({ disconnectsThisDevice: false, deviceCount: 0, sessions: [] });
    expect(disconnectsAnyone(effects)).toBe(false);
  });

  it("lists this device before the others", () => {
    const phone = session("phone");
    const thisDevice = session("laptop", { isCurrentSession: true });
    const effects = relayDisconnects(
      { ...status, connectedClientCount: 2, disconnectsCurrentConnection: true },
      { status: "ready", sessions: [phone, thisDevice] },
    );
    expect(effects).toEqual({
      disconnectsThisDevice: true,
      deviceCount: 2,
      sessions: [thisDevice, phone],
    });
  });

  it("asks about a device the live list has and the last status does not", () => {
    const effects = relayDisconnects(status, { status: "ready", sessions: [session("phone")] });
    expect(effects.deviceCount).toBe(1);
    expect(disconnectsAnyone(effects)).toBe(true);
  });

  it("counts devices it may not list", () => {
    const effects = relayDisconnects({ ...status, connectedClientCount: 3 }, FORBIDDEN);
    expect(effects).toEqual({ disconnectsThisDevice: false, deviceCount: 3, sessions: [] });
    expect(disconnectsAnyone(effects)).toBe(true);
  });

  it("tells this device alone from this device and others it may not list", () => {
    const onRelay = { ...status, disconnectsCurrentConnection: true };
    const alone = relayDisconnects(
      { ...onRelay, connectedClientCount: 1 },
      { status: "ready", sessions: [session("laptop", { isCurrentSession: true })] },
    );
    expect(disconnectsOnlyThisDevice(alone)).toBe(true);
    expect(hasUnlistedDevices(alone)).toBe(false);

    const withOthers = relayDisconnects({ ...onRelay, connectedClientCount: 3 }, FORBIDDEN);
    expect(disconnectsOnlyThisDevice(withOthers)).toBe(false);
    expect(hasUnlistedDevices(withOthers)).toBe(true);
  });
});
