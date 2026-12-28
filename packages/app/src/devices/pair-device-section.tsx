import { Text, View } from "react-native";
import Network from "lucide-react-native/icons/network";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import ShieldCheck from "lucide-react-native/icons/shield-check";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import {
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useSessionStore, type DaemonServerInfo } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { CopyableLink } from "./copyable-link";
import { PairingQrTile } from "./pairing-qr-tile";
import { describeRelayLock } from "./relay-hint";
import { useRelayPairing, type RelayLock, type RelayOfferState } from "./use-relay-pairing";

const RELAY_DOCS_URL = "https://paseo.sh/docs/security";
export const CONNECTIVITY_DOCS_URL = "https://paseo.sh/docs/connectivity";
const TAILSCALE_DOCS_URL = `${CONNECTIVITY_DOCS_URL}#tailscale`;
const FLEX_ONE_STYLE = { flex: 1 } as const;
const ThemedShieldCheck = withUnistyles(ShieldCheck);
const ThemedNetwork = withUnistyles(Network);
const accentBrightColorMapping = (theme: Theme) => ({ color: theme.colors.accentBright });

function canOfferSetPassword(
  serverInfo: DaemonServerInfo | null,
  serverFeatures: DaemonServerInfo["features"] | undefined,
  onOpenPassword: (() => void) | undefined,
): boolean {
  if (!onOpenPassword) return false;
  // COMPAT(daemonPasswordManagement): added in v0.19.x, remove gate after 2027-06-15.
  if (serverFeatures?.daemonPasswordManagement !== true) return false;
  if (serverInfo?.passwordManagedByEnv === true) return false;
  const permissions = serverInfo?.permissions;
  if (!permissions) return true;
  return permissions.includes("daemon.manage") && permissions.includes("access.manage");
}

export interface PairDeviceSectionProps {
  serverId: string;
  onClose: () => void;
  onOpenPassword?: () => void;
}

export function PairDeviceSection({ serverId, onClose, onOpenPassword }: PairDeviceSectionProps) {
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const runtimeSnapshot = useHostRuntimeSnapshot(serverId);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const isDisconnected =
    runtimeSnapshot?.connectionStatus === "offline" ||
    runtimeSnapshot?.connectionStatus === "error";
  const { canConfigureRelay, offer, retry, enableRelay } = useRelayPairing(serverId);
  const serverFeatures = serverInfo?.features ?? client?.getLastServerInfoMessage()?.features;
  const canSetPassword = canOfferSetPassword(serverInfo, serverFeatures, onOpenPassword);

  return (
    <View testID="pair-device-content">
      <PairDeviceBody
        offer={offer}
        isConnected={isConnected}
        isDisconnected={isDisconnected}
        canConfigureRelay={canConfigureRelay}
        relayLock={enableRelay.lock}
        enablePending={enableRelay.isPending}
        enableError={enableRelay.error}
        onRetry={retry}
        onEnableRelay={enableRelay.enable}
        onClose={onClose}
        passwordConfigured={serverInfo?.passwordConfigured === true}
        canSetPassword={canSetPassword}
        onOpenPassword={onOpenPassword}
      />
    </View>
  );
}

interface PairDeviceBodyProps {
  offer: RelayOfferState;
  isConnected: boolean;
  isDisconnected: boolean;
  canConfigureRelay: boolean;
  relayLock: RelayLock | null;
  enablePending: boolean;
  enableError: Error | null;
  onRetry: () => void;
  onEnableRelay: () => void;
  onClose: () => void;
  passwordConfigured: boolean;
  canSetPassword: boolean;
  onOpenPassword?: () => void;
}

function PairDeviceBody(props: PairDeviceBodyProps) {
  const { t } = useTranslation();
  const { offer } = props;
  const hasCachedView = offer.status === "ready" || offer.status === "unsupported";
  if (props.isDisconnected && !hasCachedView) {
    return (
      <OfferLoadError message={t("workspace.terminal.hostDisconnected")} onRetry={props.onRetry} />
    );
  }
  const offlineBanner = !props.isConnected ? (
    <Alert
      size="sm"
      variant="warning"
      title={t("workspace.terminal.hostDisconnected")}
      testID="pair-device-offline-alert"
    />
  ) : null;
  switch (offer.status) {
    case "idle":
    case "loading":
      return <Text style={styles.stateLine}>{t("pairing.device.loadingOffer")}</Text>;
    case "error":
      return <OfferLoadError message={offer.error.message} onRetry={props.onRetry} />;
    case "unsupported":
      return (
        <View style={styles.bodyStack}>
          {offlineBanner}
          <RelayConsent {...props} />
        </View>
      );
    case "ready":
      if (!offer.relayEnabled) {
        return (
          <View style={styles.bodyStack}>
            {offlineBanner}
            <RelayConsent {...props} />
          </View>
        );
      }
      if (!offer.url)
        return <Text style={styles.stateLine}>{t("pairing.device.unavailable")}</Text>;
      return (
        <View style={styles.bodyStack}>
          {offlineBanner}
          <PairingOffer {...props} offer={offer} />
        </View>
      );
  }
}

function OfferLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <Alert size="sm" variant="error" description={message}>
      <Button variant="outline" leftIcon={RotateCw} onPress={onRetry}>
        {t("pairing.device.retry")}
      </Button>
    </Alert>
  );
}

function RelayConsent(props: PairDeviceBodyProps) {
  const { t } = useTranslation();
  let enableButtonLabel = t("pairing.device.enableRelay");
  if (props.enablePending) {
    enableButtonLabel = t("pairing.device.enablingRelay");
  } else if (props.enableError) {
    enableButtonLabel = t("pairing.device.retry");
  }
  return (
    <View style={styles.consent}>
      <View style={styles.hero}>
        <RelayHeroBadge />
        <Text style={styles.consentTitle}>{t("pairing.device.enableTitle")}</Text>
        <Text style={styles.consentDescription}>{t("pairing.device.enableDescription")}</Text>
        <ExternalLink
          href={RELAY_DOCS_URL}
          label={t("pairing.device.relayDocs")}
          accessibilityLabel={t("pairing.device.relayDocsAccessibility")}
        />
      </View>
      {props.enableError ? (
        <Alert size="sm" variant="error" description={props.enableError.message} />
      ) : null}
      <RelayConsentBlocker
        canConfigureRelay={props.canConfigureRelay}
        relayLock={props.relayLock}
      />
      <View style={styles.actions}>
        <Button variant="secondary" style={FLEX_ONE_STYLE} onPress={props.onClose}>
          {t("pairing.device.notNow")}
        </Button>
        {props.canConfigureRelay ? (
          <Button
            variant="default"
            style={FLEX_ONE_STYLE}
            disabled={!props.isConnected}
            loading={props.enablePending}
            onPress={props.onEnableRelay}
          >
            {enableButtonLabel}
          </Button>
        ) : null}
      </View>
      <View style={styles.directRow}>
        <ThemedNetwork size={14} style={styles.directIcon} />
        <View style={styles.directContent}>
          <Text style={styles.directHint}>{t("pairing.device.directConnectionHint")}</Text>
          <ExternalLink
            href={TAILSCALE_DOCS_URL}
            label={t("pairing.device.tailscaleDocs")}
            accessibilityLabel={t("pairing.device.tailscaleDocsAccessibility")}
          />
        </View>
      </View>
    </View>
  );
}

/** Why relay cannot be turned on from here, when it cannot. */
function RelayConsentBlocker({
  canConfigureRelay,
  relayLock,
}: Pick<PairDeviceBodyProps, "canConfigureRelay" | "relayLock">) {
  const { t } = useTranslation();
  if (relayLock) {
    return (
      <Alert
        size="sm"
        variant="warning"
        title={t("devices.invite.relayOff")}
        description={describeRelayLock(relayLock.source, t)}
      />
    );
  }
  if (canConfigureRelay) return null;
  return <Alert size="sm" variant="warning" description={t("pairing.device.updateRequired")} />;
}

function RelayHeroBadge() {
  return (
    <View style={styles.heroBadge}>
      <ThemedShieldCheck size={20} uniProps={accentBrightColorMapping} />
    </View>
  );
}

function PairingOffer(props: PairDeviceBodyProps & { offer: { url: string } }) {
  const { t } = useTranslation();
  return (
    <View style={styles.offer}>
      <Text style={styles.offerHint}>{t("pairing.device.hint")}</Text>
      <PairingQrTile value={props.offer.url} />
      <CopyableLink value={props.offer.url} />
      {props.passwordConfigured ? (
        <Alert
          size="sm"
          variant="info"
          description={t("pairing.device.passwordProtected")}
          testID="pairing-password-protected-alert"
        />
      ) : (
        <Alert
          size="sm"
          variant="warning"
          description={t("pairing.device.securityWarning")}
          testID="pairing-no-password-alert"
        >
          {props.canSetPassword && props.onOpenPassword ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={!props.isConnected}
              onPress={props.onOpenPassword}
              testID="pairing-set-password-button"
            >
              {t("devices.password.setAction")}
            </Button>
          ) : null}
        </Alert>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  bodyStack: {
    gap: theme.spacing[3],
  },
  stateLine: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
    paddingVertical: theme.spacing[6],
  },
  consent: {
    gap: theme.spacing[4],
  },
  hero: {
    alignItems: "flex-start",
    gap: theme.spacing[2],
  },
  heroBadge: {
    width: 48,
    height: 48,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: theme.spacing[1],
  },
  consentTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  consentDescription: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.5,
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  directRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    paddingTop: theme.spacing[4],
  },
  directIcon: {
    color: theme.colors.foregroundMuted,
    marginTop: 1, // optical: seats the glyph on the hint's first text line
  },
  directContent: {
    flex: 1,
    alignItems: "flex-start",
    gap: theme.spacing[2],
  },
  directHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.5,
  },
  offer: {
    gap: theme.spacing[3],
  },
  offerHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
