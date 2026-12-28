import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import type { TFunction } from "i18next";
import type { SettingsRowHintStatus } from "@/components/settings";

export interface RelayHint {
  text: string;
  status?: SettingsRowHintStatus;
}

/** Names what fixed Relay when the host started, so the user knows what to unset. */
export function describeRelayLock(source: string | undefined, t: TFunction): string {
  return source ? t("devices.launchSource", { source }) : t("devices.relay.launch");
}

/** The port only matters when it is not the usual one. */
function relayHost(endpoint: string): string {
  return endpoint.replace(/:443$/, "");
}

/** The line under the Relay label: how the connection is doing, then what fixed Relay at startup. */
export function describeRelay(status: DaemonRelayStatus, t: TFunction): RelayHint {
  const state = describeRelayState(status, t);
  if (status.lockedBy !== "launch") return state;
  const lock = describeRelayLock(status.lockedBySource, t);
  // The switch already says Off, and it cannot be turned on from here.
  if (!status.enabled) return { text: lock };
  return { ...state, text: `${state.text} · ${lock}` };
}

function describeRelayState(status: DaemonRelayStatus, t: TFunction): RelayHint {
  const onServer = (state: string) =>
    status.isDefaultEndpoint === false ? `${state} · ${relayHost(status.endpoint)}` : state;
  if (!status.enabled) return { text: onServer(t("devices.relay.off")) };
  switch (status.state) {
    case "connected":
      return { text: onServer(t("devices.relay.connected")) };
    case "reconnecting":
      return { text: t("devices.relay.reconnecting"), status: "busy" };
    case "error":
      return { text: t("devices.relay.unreachable"), status: "error" };
    default:
      return { text: t("devices.relay.connecting"), status: "busy" };
  }
}
