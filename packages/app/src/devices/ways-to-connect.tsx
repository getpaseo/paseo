import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsDetailRow, SettingsSection } from "@/components/settings";
import { PairDeviceModal } from "./pair-device-modal";
import { CONNECTIVITY_DOCS_URL } from "./pair-device-section";
import { RelayRow, type RelayRowProps } from "./relay-row";
import { TailscaleRow } from "./tailscale-row";

export interface WaysToConnectProps {
  serverId: string;
  /** When provided, tapping Relay delegates to the caller (e.g., to advance inside an existing sheet) instead of opening a stacked modal. */
  onOpenRelay?: () => void;
}

function useConnectivityDocsLink() {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      href: CONNECTIVITY_DOCS_URL,
      label: t("devices.docs"),
      accessibilityLabel: t("devices.docsAccessibility"),
    }),
    [t],
  );
}

/**
 * The ways into a host and their switches, for the Devices screen of a host that pairs devices
 * through `Pair or invite`.
 */
export function ConnectivitySection(props: RelayRowProps) {
  const { t } = useTranslation();
  const docsLink = useConnectivityDocsLink();
  return (
    <SettingsSection title={t("devices.waysToConnect")} link={docsLink}>
      <SettingsCard testID="devices-connectivity-card">
        <RelayRow {...props} />
        <TailscaleRow serverId={props.serverId} />
      </SettingsCard>
    </SettingsSection>
  );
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
  const docsLink = useConnectivityDocsLink();

  return (
    <SettingsSection title={t("devices.waysToConnect")} link={docsLink}>
      <SettingsCard>
        <SettingsDetailRow
          label={t("devices.relay.title")}
          hint={t("devices.relay.hint")}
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
