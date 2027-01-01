import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  SettingsCard,
  SettingsCollapsibleRow,
  SettingsDetailRow,
  SettingsSection,
} from "@/components/settings";
import { openExternalUrl } from "@/utils/open-external-url";
import { PairDeviceModal } from "./pair-device-modal";
import { CONNECTIVITY_DOCS_URL } from "./pair-device-section";
import { RelayRow, type RelayRowProps } from "./relay-row";
import { TAILSCALE_NAME, TailscaleRow } from "./tailscale-row";
import { useLiveHostStatus, type HostStatus } from "./use-host-status";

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
 * The ways into a host and their switches, folded under one row that names the ones that are on.
 * For the Devices screen of a host that pairs devices through `Pair or invite`. Sits inside a
 * `SettingsCard`.
 */
export function WaysToConnectRow(props: RelayRowProps) {
  const { t } = useTranslation();
  const openDocs = useCallback(() => {
    void openExternalUrl(CONNECTIVITY_DOCS_URL).catch(console.error);
  }, []);
  return (
    <SettingsCollapsibleRow
      label={t("devices.waysToConnect")}
      summary={useWaysToConnectSummary(props.serverId)}
      testID="devices-ways-to-connect"
    >
      <RelayRow {...props} />
      <TailscaleRow serverId={props.serverId} />
      <SettingsDetailRow
        label={t("devices.docs")}
        accessibilityLabel={t("devices.docsAccessibility")}
        onPress={openDocs}
        external
      />
    </SettingsCollapsibleRow>
  );
}

function selectOpenWays({ relay, tailscale }: HostStatus) {
  return {
    relay: relay?.enabled === true,
    tailscale: tailscale?.state === "on" || tailscale?.state === "waiting",
  };
}

/** The ways that are on. Undefined until the host has said, so the row never claims `Off` early. */
function useWaysToConnectSummary(serverId: string): string | undefined {
  const { t } = useTranslation();
  const { data } = useLiveHostStatus({ serverId, select: selectOpenWays }).query;
  if (!data) return undefined;
  const open = [data.relay && t("devices.relay.title"), data.tailscale && TAILSCALE_NAME];
  return open.filter(Boolean).join(" · ") || t("devices.waysToConnectOff");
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
