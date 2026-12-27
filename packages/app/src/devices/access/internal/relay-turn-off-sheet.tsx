import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert } from "@/components/ui/alert";
import type { LiveClients } from "@/devices/live-clients";
import {
  disconnectsAnyone,
  relayTurnOffEffects,
  type RelayTurnOffEffects,
} from "@/devices/relay-turn-off";
import { SessionCard } from "@/devices/session-card";
import { useHostName } from "@/devices/use-host-name";
import { useRelayStatus, useSetRelayEnabled } from "@/devices/use-relay-status";
import { useRetainedValue } from "@/hooks/use-retained-value";
import { createChangeLock, runFromSheet, type SheetOutcome } from "./change-lock";
import { ConfirmChangeSheet, SheetIntro } from "./confirm-change-sheet";

const TEST_ID = "turn-off-relay";

/** Confirms turning Relay off by naming the devices it disconnects. */
export function RelayTurnOffSheet({
  hostName,
  effects: currentEffects,
  onConfirm,
  onClose,
}: {
  hostName: string;
  effects: RelayTurnOffEffects;
  onConfirm: () => Promise<SheetOutcome>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  // Everyone can leave while the sheet is open. It keeps naming who it asked about.
  const effects = useRetainedValue(currentEffects, disconnectsAnyone(currentEffects));
  return (
    <ConfirmChangeSheet
      title={t("devices.relay.turnOff.title")}
      hostName={hostName}
      effects={effects}
      confirmLabel={t("devices.relay.turnOff.confirm")}
      savingLabel={t("devices.relay.turnOff.confirming")}
      errorPrefix={t("devices.relay.turnOffError")}
      confirmVariant="destructive"
      testID={TEST_ID}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      {(shown) => <DisconnectedDevices effects={shown} />}
    </ConfirmChangeSheet>
  );
}

function DisconnectedDevices({
  effects: { disconnectsThisDevice, deviceCount, sessions },
}: {
  effects: RelayTurnOffEffects;
}) {
  const { t } = useTranslation();
  const isOnlyThisDevice = disconnectsThisDevice && deviceCount <= 1;
  let intro: string;
  // The host may count devices it has not listed yet, or that this user may not see.
  if (deviceCount > sessions.length) {
    intro = t("devices.relay.turnOff.deviceCount", { count: deviceCount });
  } else {
    intro = t(
      disconnectsThisDevice ? "devices.relay.turnOff.allDevices" : "devices.relay.turnOff.devices",
    );
  }
  return (
    <>
      {disconnectsThisDevice ? (
        <Alert
          size="sm"
          variant="warning"
          description={t("devices.relay.turnOff.thisDevice")}
          testID={`${TEST_ID}-this-device`}
        />
      ) : null}
      {isOnlyThisDevice ? null : <SheetIntro testID={`${TEST_ID}-info`}>{intro}</SheetIntro>}
      {sessions.length > 0 ? (
        <SessionCard sessions={sessions} testID={`${TEST_ID}-disconnects`} />
      ) : null}
    </>
  );
}

/** Asks before turning Relay off, for the page that holds the row and outlives its connection. */
export function useRelayTurnOff({
  serverId,
  connections,
  enabled,
}: {
  serverId: string;
  connections: LiveClients;
  /** The caller may see and change the host's settings. */
  enabled: boolean;
}) {
  const hostName = useHostName(serverId);
  const { data: status, isPending } = useRelayStatus(serverId, enabled);
  const setRelayEnabled = useSetRelayEnabled(serverId);
  const [exclusive] = useState(createChangeLock);
  const [confirming, setConfirming] = useState(false);
  const request = useCallback(() => setConfirming(true), []);
  const close = useCallback(() => setConfirming(false), []);
  const confirm = useCallback(
    () => runFromSheet(exclusive, () => setRelayEnabled({ enabled: false, confirmed: true })),
    [exclusive, setRelayEnabled],
  );

  const relayIsOff = status?.enabled === false;
  // Turned off elsewhere, which leaves nothing to confirm.
  if (confirming && relayIsOff) {
    setConfirming(false);
  }
  const sheet =
    confirming && status ? (
      <RelayTurnOffSheet
        hostName={hostName}
        effects={relayTurnOffEffects(status, connections)}
        onConfirm={confirm}
        onClose={close}
      />
    ) : null;
  return {
    relayIsOff,
    /** Whether Relay is off is known, or cannot be. */
    isSettled: !enabled || !isPending,
    request,
    sheet,
  };
}
