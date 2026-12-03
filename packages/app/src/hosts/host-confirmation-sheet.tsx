import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { settingsStyles } from "@/styles/settings";
import type { HostConfirmationRequest } from "@/runtime/host-confirmation";
import { useHostConfirmation } from "@/runtime/host-runtime";

/** Shows the host confirmation the host runtime is waiting on. Mount once at the app root. */
export function HostConfirmationSheet() {
  const { t } = useTranslation();
  const { pending, answer } = useHostConfirmation();

  const cancel = useCallback(() => answer(false), [answer]);
  const connect = useCallback(() => answer(true), [answer]);
  const keyChanged = pending?.kind === "keyChanged";
  const header = useMemo<SheetHeader>(
    () => ({
      title: keyChanged
        ? t("pairing.hostConfirmation.keyChanged.title")
        : t("pairing.hostConfirmation.title"),
    }),
    [keyChanged, t],
  );

  if (!pending) return null;

  return (
    <AdaptiveModalSheet header={header} visible onClose={cancel} testID="host-confirmation">
      <Text style={styles.confirmText}>{describeRequest(pending, t)}</Text>
      <View style={settingsStyles.card}>
        {pending.kind === "newHost" ? (
          <DetailRow
            label={t("pairing.hostConfirmation.hostLabel")}
            value={pending.serverId}
            testID="host-confirmation-server-id"
          />
        ) : (
          <DetailRow
            label={t("pairing.hostConfirmation.savedHostLabel")}
            value={formatSavedHost(pending.savedLabel, pending.serverId)}
            testID="host-confirmation-saved-host"
          />
        )}
        {pending.kind === "keyChanged" ? (
          <>
            <DetailRow
              label={t("pairing.hostConfirmation.keyChanged.savedKeyLabel")}
              value={pending.savedKeyFingerprint}
              testID="host-confirmation-saved-fingerprint"
              showBorder
            />
            <DetailRow
              label={t("pairing.hostConfirmation.keyChanged.newKeyLabel")}
              value={pending.keyFingerprint}
              testID="host-confirmation-fingerprint"
              showBorder
            />
          </>
        ) : (
          <DetailRow
            label={t("pairing.hostConfirmation.fingerprintLabel")}
            value={pending.keyFingerprint}
            testID="host-confirmation-fingerprint"
            showBorder
          />
        )}
        <DetailRow
          label={t("pairing.hostConfirmation.relayLabel")}
          value={pending.relayEndpoint}
          testID="host-confirmation-relay"
          showBorder
        />
      </View>
      {keyChanged ? (
        <Text style={styles.confirmText}>
          {t("pairing.hostConfirmation.keyChanged.passwordNote")}
        </Text>
      ) : null}
      <View style={styles.confirmActions}>
        {keyChanged ? (
          <>
            <Button
              variant="destructive"
              style={FLEX_1_STYLE}
              onPress={connect}
              testID="host-confirmation-connect"
            >
              {t("pairing.hostConfirmation.keyChanged.replace")}
            </Button>
            <Button
              variant="default"
              style={FLEX_1_STYLE}
              onPress={cancel}
              testID="host-confirmation-cancel"
            >
              {t("common.actions.cancel")}
            </Button>
          </>
        ) : (
          <>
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
          </>
        )}
      </View>
    </AdaptiveModalSheet>
  );
}

function describeRequest(request: HostConfirmationRequest, t: TFunction): string {
  if (request.kind === "keyChanged") {
    return t("pairing.hostConfirmation.keyChanged.description", { label: request.savedLabel });
  }
  if (request.kind === "changedConnection") {
    return t("pairing.hostConfirmation.descriptionChanged");
  }
  return t("pairing.hostConfirmation.description");
}

function formatSavedHost(label: string, serverId: string): string {
  return label === serverId ? serverId : `${label} (${serverId})`;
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
