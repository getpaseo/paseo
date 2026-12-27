import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import type { LiveClients } from "./live-clients";

/** Who loses their connection when Relay is turned off or moved to another server. */
export interface RelayDisconnects {
  disconnectsThisDevice: boolean;
  /** How many devices are cut off, this one included. */
  deviceCount: number;
  /** Those devices, this one first. Empty while the host cannot name them. */
  sessions: readonly DaemonSessionSummary[];
}

/**
 * The host's count and its session list arrive separately, and listing sessions needs
 * `access.manage` on top of `daemon.manage`, so either one alone is enough to say a device is cut off.
 */
export function relayDisconnects(
  status: DaemonRelayStatus,
  connections: LiveClients,
): RelayDisconnects {
  const live = connections.status === "ready" ? connections.sessions : [];
  // The host keeps a dropped session for a while. It is already disconnected.
  const onRelay = live.filter(
    (session) => session.transport === "relay" && session.socketCount > 0,
  );
  const thisDevice = onRelay.filter((session) => session.isCurrentSession);
  const others = onRelay.filter((session) => !session.isCurrentSession);
  return {
    disconnectsThisDevice: status.disconnectsCurrentConnection === true || thisDevice.length > 0,
    deviceCount: Math.max(status.connectedClientCount ?? 0, onRelay.length),
    sessions: [...thisDevice, ...others],
  };
}

/** Whether nobody but this device is cut off. */
export function disconnectsOnlyThisDevice(effects: RelayDisconnects): boolean {
  return effects.disconnectsThisDevice && effects.deviceCount <= 1;
}

/** The host may count devices it has not listed yet, or that this user may not see. */
export function hasUnlistedDevices(effects: RelayDisconnects): boolean {
  return effects.deviceCount > effects.sessions.length;
}

export function disconnectsAnyone(effects: RelayDisconnects): boolean {
  return effects.disconnectsThisDevice || effects.deviceCount > 0;
}
