import { DEFAULT_RELAY_ENDPOINT } from "@getpaseo/protocol/daemon-endpoints";
import type { DaemonRelaySetRequest, DaemonRelayStatus } from "@getpaseo/protocol/messages";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { RelayRuntime } from "./relay-runtime.js";
import { resolveRelayRuntimeConfig, type RelayLocks } from "./relay-settings.js";

export interface RelayControlResult {
  confirmationRequired: boolean;
  disconnectedSessionCount: number;
  relay: DaemonRelayStatus;
}

export interface RelayCaller {
  /** Whether the caller's own connection comes through the relay. */
  usesRelay: boolean;
}

/** What an owner sees and changes about the relay while the daemon runs. */
export interface RelayControl {
  status(caller: RelayCaller): DaemonRelayStatus;
  set(
    request: Omit<DaemonRelaySetRequest, "type" | "requestId">,
    caller: RelayCaller,
  ): Promise<RelayControlResult>;
}

export function createRelayControl(options: {
  store: DaemonConfigStore;
  runtime: RelayRuntime;
  locks: RelayLocks;
}): RelayControl {
  const { store, runtime, locks } = options;
  const lockFields = {
    ...(locks.enabled && { lockedBy: "launch" as const, lockedBySource: locks.enabled }),
    ...(locks.endpoint && {
      endpointLockedBy: "launch" as const,
      endpointLockedBySource: locks.endpoint,
    }),
    ...(locks.publicEndpoint && {
      publicEndpointLockedBy: "launch" as const,
      publicEndpointLockedBySource: locks.publicEndpoint,
    }),
  };

  function status(caller: RelayCaller): DaemonRelayStatus {
    const { enabled, endpoint, publicEndpoint, useTls, publicUseTls } = runtime.getConfig();
    const { state, lastError, connectedClientCount } = runtime.status();
    return {
      enabled,
      endpoint,
      publicEndpoint,
      useTls,
      publicUseTls,
      requireProtectedSecurity: store.get().relay?.requireProtectedSecurity !== false,
      isDefaultEndpoint: endpoint === DEFAULT_RELAY_ENDPOINT,
      state,
      lastError,
      ...lockFields,
      // A caller on a relay the daemon is already leaving is not counted, and has nothing to lose.
      disconnectsCurrentConnection: caller.usesRelay && connectedClientCount > 0,
      connectedClientCount,
    };
  }

  return {
    status,
    async set({ confirmed, ...change }, caller) {
      let disconnectedSessionCount = 0;
      const applied = await store.updateRelay(change, (next) => {
        if (!runtime.interruptsClients(resolveRelayRuntimeConfig(next))) return true;
        const { connectedClientCount } = runtime.status();
        if (connectedClientCount > 0 && confirmed !== true) return false;
        disconnectedSessionCount = connectedClientCount;
        return true;
      });
      return { confirmationRequired: !applied, disconnectedSessionCount, relay: status(caller) };
    },
  };
}
