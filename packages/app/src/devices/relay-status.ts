import type { DaemonGetStatusResponse, RelayControlErrorCode } from "@getpaseo/protocol/messages";
import type { TFunction } from "i18next";
import type { SettingsRowHintStatus } from "@/components/settings";

export interface RelayRowPresentation {
  summary?: string;
  hint: string;
  hintStatus?: SettingsRowHintStatus;
}

const ERROR_CODE_KEYS: Record<RelayControlErrorCode, string> = {
  ready_timeout: "devices.relay.errors.readyTimeout",
  stale_timeout: "devices.relay.errors.staleTimeout",
  ping_failed: "devices.relay.errors.pingFailed",
  socket_error: "devices.relay.errors.socketError",
  socket_closed: "devices.relay.errors.socketClosed",
};

export function describeRelayRow(
  relay: DaemonGetStatusResponse["payload"]["relay"] | undefined,
  t: TFunction,
): RelayRowPresentation {
  const defaultHint = t("devices.relay.hint");
  if (!relay) {
    return { hint: defaultHint };
  }
  if (!relay.enabled || relay.controlState === "off") {
    return {
      summary: t("devices.relay.off"),
      hint: defaultHint,
    };
  }
  if (relay.controlState === "connected" || relay.controlConnected === true) {
    return {
      summary: t("devices.relay.connected"),
      hint: defaultHint,
    };
  }
  if (relay.controlState === "connecting") {
    return {
      summary: t("devices.relay.connecting"),
      hint: defaultHint,
    };
  }
  if (relay.controlState === "disconnected" || relay.controlConnected === false) {
    return {
      summary: t("devices.relay.disconnected"),
      hint: relay.lastErrorCode
        ? t(ERROR_CODE_KEYS[relay.lastErrorCode])
        : t("devices.relay.disconnectedHint"),
      hintStatus: "error",
    };
  }
  return { hint: defaultHint };
}
