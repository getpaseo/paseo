import type { DaemonGetStatusResponse } from "@getpaseo/protocol/messages";
import type { TFunction } from "i18next";
import type { SettingsRowHintStatus } from "@/components/settings";

export interface RelayRowPresentation {
  summary?: string;
  hint: string;
  hintStatus?: SettingsRowHintStatus;
}

export function describeRelayRow(
  relay: DaemonGetStatusResponse["payload"]["relay"] | undefined,
  t: TFunction,
): RelayRowPresentation {
  const defaultHint = t("devices.relay.hint");
  if (!relay) {
    return { hint: defaultHint };
  }
  if (!relay.enabled) {
    return {
      summary: t("devices.relay.off"),
      hint: defaultHint,
    };
  }
  if (relay.controlConnected === true) {
    return {
      summary: t("devices.relay.connected"),
      hint: defaultHint,
    };
  }
  if (relay.controlConnected === false) {
    return {
      summary: t("devices.relay.disconnected"),
      hint: relay.lastError
        ? t("devices.relay.disconnectedError", { error: relay.lastError })
        : t("devices.relay.disconnectedHint"),
      hintStatus: "error",
    };
  }
  return { hint: defaultHint };
}
