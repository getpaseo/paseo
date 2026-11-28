import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { settingsStyles } from "@/styles/settings";
import { useHostConfirmation } from "@/runtime/host-runtime";
import type {
  HostConfirmationRequest,
  RelayHostConfirmationRequest,
  SshHostConfirmationRequest,
} from "@/runtime/host-confirmation";

function descriptionKey(request: HostConfirmationRequest) {
  if (request.kind === "newHost") return "pairing.hostConfirmation.description";
  if (request.transport === "ssh") return "pairing.hostConfirmation.descriptionChangedHostKey";
  return "pairing.hostConfirmation.descriptionChanged";
}

/** Shows the host confirmation the host runtime is waiting on. Mount once at the app root. */
export function HostConfirmationSheet() {
  const { t } = useTranslation();
  const { pending, answer } = useHostConfirmation();

  const cancel = useCallback(() => answer(false), [answer]);
  const connect = useCallback(() => answer(true), [answer]);
  const header = useMemo<SheetHeader>(() => ({ title: t("pairing.hostConfirmation.title") }), [t]);

  if (!pending) return null;

  return (
    <AdaptiveModalSheet header={header} visible onClose={cancel} testID="host-confirmation">
      <Text style={styles.confirmText}>{t(descriptionKey(pending))}</Text>
      <View style={settingsStyles.card}>
        {pending.transport === "relay" ? (
          <RelayDetails request={pending} />
        ) : (
          <SshDetails request={pending} />
        )}
      </View>
      <View style={styles.confirmActions}>
        <Button
          variant="secondary"
          style={FLEX_1_STYLE}
          onPress={cancel}
          testID="host-confirmation-cancel"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant="default"
          style={FLEX_1_STYLE}
          onPress={connect}
          testID="host-confirmation-connect"
        >
          {t("pairing.hostConfirmation.connect")}
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}

function RelayDetails({ request }: { request: RelayHostConfirmationRequest }) {
  const { t } = useTranslation();
  return (
    <>
      <DetailRow
        label={t("pairing.hostConfirmation.hostLabel")}
        value={request.serverId}
        testID="host-confirmation-server-id"
      />
      <DetailRow
        label={t("pairing.hostConfirmation.fingerprintLabel")}
        value={request.keyFingerprint}
        testID="host-confirmation-fingerprint"
        showBorder
      />
      <DetailRow
        label={t("pairing.hostConfirmation.relayLabel")}
        value={request.relayEndpoint}
        testID="host-confirmation-relay"
        showBorder
      />
    </>
  );
}

function SshDetails({ request }: { request: SshHostConfirmationRequest }) {
  const { t } = useTranslation();
  return (
    <>
      <DetailRow
        label={t("pairing.hostConfirmation.hostLabel")}
        value={request.destination}
        testID="host-confirmation-ssh-destination"
      />
      <DetailRow
        label={t("pairing.hostConfirmation.hostKeyLabel")}
        value={request.hostKeyFingerprint}
        testID="host-confirmation-ssh-host-key"
        showBorder
      />
      {request.includesLoginKey ? (
        <DetailRow
          label={t("pairing.hostConfirmation.loginKeyLabel")}
          value={t("pairing.hostConfirmation.loginKeyIncluded")}
          testID="host-confirmation-ssh-login-key"
          showBorder
        />
      ) : null}
    </>
  );
}

function DetailRow({
  label,
  value,
  showBorder = false,
  testID,
}: {
  label: string;
  value: string;
  showBorder?: boolean;
  testID?: string;
}) {
  return (
    <View style={[settingsStyles.row, showBorder && settingsStyles.rowBorder]}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{label}</Text>
        <Text style={settingsStyles.rowHint} selectable testID={testID}>
          {value}
        </Text>
      </View>
    </View>
  );
}

// Same shape as the remove-host and remove-connection confirm sheets in
// screens/settings/host-page.tsx.
const styles = StyleSheet.create((theme) => ({
  confirmText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  confirmActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
}));

const FLEX_1_STYLE = { flex: 1 };
