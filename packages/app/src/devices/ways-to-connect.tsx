import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsDetailRow, SettingsSection } from "@/components/settings";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useDaemonDeviceStatus } from "./daemon-device-status";
import { PairDeviceModal } from "./pair-device-modal";
import { CONNECTIVITY_DOCS_URL } from "./pair-device-section";
import { describeRelayRow } from "./relay-status";
import { TailscaleRow } from "./tailscale-row";

export interface WaysToConnectProps {
  serverId: string;
  /** When provided, tapping Relay delegates to the caller (e.g., to advance inside an existing sheet) instead of opening a stacked modal. */
  onOpenRelay?: () => void;
}

/**
 * The ways another device can connect to a host: Relay, which pairs through a QR code in a sheet,
 * and Tailscale, a switch and an address. Settings and the setup's phone step show this same block.
 */
export function WaysToConnect({ serverId, onOpenRelay }: WaysToConnectProps) {
  const { t } = useTranslation();
  const [pairing, setPairing] = useState(false);
  const openPairing = useCallback(() => {
    if (onOpenRelay) {
      onOpenRelay();
      return;
    }
    setPairing(true);
  }, [onOpenRelay]);
  const closePairing = useCallback(() => setPairing(false), []);
  const client = useHostRuntimeClient(serverId);
  const connection = useHostRuntimeSnapshot(serverId)?.connectionStatus;
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo);
  const isHostOnline = Boolean(
    client && connection === "online" && serverInfo?.features?.daemonStatusRpc === true,
  );
  const {
    query: statusQuery,
    queryClient,
    queryKey,
  } = useDaemonDeviceStatus(serverId, client, isHostOnline);
  useEffect(() => {
    if (!isHostOnline) {
      queryClient.removeQueries({ queryKey });
    }
  }, [isHostOnline, queryClient, queryKey]);
  const relayRow = describeRelayRow(isHostOnline ? statusQuery.data?.relay : undefined, t);

  const docsLink = useMemo(
    () => ({
      href: CONNECTIVITY_DOCS_URL,
      label: t("devices.docs"),
      accessibilityLabel: t("devices.docsAccessibility"),
    }),
    [t],
  );

  return (
    <SettingsSection title={t("devices.waysToConnect")} link={docsLink}>
      <SettingsCard>
        <SettingsDetailRow
          label={t("devices.relay.title")}
          hint={relayRow.hint}
          hintStatus={relayRow.hintStatus}
          summary={relayRow.summary}
          accessibilityLabel={t("devices.relay.title")}
          onPress={openPairing}
          testID="devices-relay"
        />
        <TailscaleRow serverId={serverId} />
      </SettingsCard>
      {onOpenRelay ? null : (
        <PairDeviceModal
          serverId={serverId}
          visible={pairing}
          onClose={closePairing}
          testID="devices-relay-pairing"
        />
      )}
    </SettingsSection>
  );
}
