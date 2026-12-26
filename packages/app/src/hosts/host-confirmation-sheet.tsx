import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import type { HostConfirmationRequest } from "@/runtime/host-confirmation";
import { useHostConfirmation } from "@/runtime/host-runtime";

/** Shows the host confirmation the host runtime is waiting on. Mount once at the app root. */
export function HostConfirmationSheet() {
  const { t } = useTranslation();
  const { pending, answer } = useHostConfirmation();

  const cancel = useCallback(() => answer(false), [answer]);
  const connect = useCallback(() => answer(true), [answer]);
  const keyChanged = pending?.kind === "keyChanged";
  const replacesLogin = pending?.kind === "replaceLogin";
  const header = useMemo<SheetHeader>(
    () => ({ title: questionTitle(pending?.kind, t) }),
    [pending?.kind, t],
  );

  if (!pending) return null;

  return (
    <AdaptiveModalSheet header={header} visible onClose={cancel} testID="host-confirmation">
      <Text style={styles.confirmText}>{describeRequest(pending, t)}</Text>
      <SettingsCard>
        {pending.kind === "newHost" ? (
          <DetailRow
            label={t("pairing.hostConfirmation.hostLabel")}
            value={pending.serverId}
            testID="host-confirmation-server-id"
          />
        ) : (
          <DetailRow
            label={t("pairing.hostConfirmation.savedHostLabel")}
            value={formatSavedHost(pending)}
            testID="host-confirmation-saved-host"
          />
        )}
        {pending.kind === "keyChanged" ? (
          <DetailRow
            label={t("pairing.hostConfirmation.keyChanged.savedKeyLabel")}
            value={pending.savedKeyFingerprint}
            testID="host-confirmation-saved-fingerprint"
          />
        ) : null}
        {"keyFingerprint" in pending ? (
          <DetailRow
            label={
              pending.kind === "keyChanged"
                ? t("pairing.hostConfirmation.keyChanged.newKeyLabel")
                : t("pairing.hostConfirmation.fingerprintLabel")
            }
            value={pending.keyFingerprint}
            testID="host-confirmation-fingerprint"
          />
        ) : null}
        {"relayEndpoint" in pending ? (
          <DetailRow
            label={t("pairing.hostConfirmation.relayLabel")}
            value={pending.relayEndpoint}
            testID="host-confirmation-relay"
          />
        ) : null}
        {"directEndpoint" in pending ? (
          <DetailRow
            label={t("pairing.hostConfirmation.addressLabel")}
            value={pending.directEndpoint}
            testID="host-confirmation-address"
          />
        ) : null}
      </SettingsCard>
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
              variant={replacesLogin ? "destructive" : "default"}
              style={FLEX_1_STYLE}
              onPress={connect}
              testID="host-confirmation-connect"
            >
              {replacesLogin
                ? t("pairing.hostConfirmation.replaceLogin.replace")
                : t("pairing.hostConfirmation.connect")}
            </Button>
          </>
        )}
      </View>
    </AdaptiveModalSheet>
  );
}

function questionTitle(kind: HostConfirmationRequest["kind"] | undefined, t: TFunction): string {
  if (kind === "keyChanged") return t("pairing.hostConfirmation.keyChanged.title");
  if (kind === "replaceLogin") return t("pairing.hostConfirmation.replaceLogin.title");
  return t("pairing.hostConfirmation.title");
}

function describeRequest(request: HostConfirmationRequest, t: TFunction): string {
  if (request.kind === "keyChanged") {
    return t("pairing.hostConfirmation.keyChanged.description", { label: request.savedLabel });
  }
  if (request.kind === "replaceLogin") {
    return t("pairing.hostConfirmation.replaceLogin.description", { label: request.savedLabel });
  }
  if (request.kind === "changedConnection") {
    return t("pairing.hostConfirmation.descriptionChanged");
  }
  return t("pairing.hostConfirmation.description");
}

/**
 * A login is replaced on the host the user knows by name. Questions about a host's identity or
 * route also give its id.
 */
function formatSavedHost(
  request: Extract<HostConfirmationRequest, { savedLabel: string }>,
): string {
  const { kind, savedLabel, serverId } = request;
  if (kind === "replaceLogin" || savedLabel === serverId) return savedLabel;
  return `${savedLabel} (${serverId})`;
}

function DetailRow({ label, value, testID }: { label: string; value: string; testID?: string }) {
  const hint = useMemo(
    () => (
      <Text style={styles.detailValue} selectable testID={testID}>
        {value}
      </Text>
    ),
    [testID, value],
  );
  return <SettingsRow label={label} hint={hint} />;
}

// Same shape as the remove-host and remove-connection confirm sheets in
// screens/settings/host-page.tsx.
const styles = StyleSheet.create((theme) => ({
  confirmText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  detailValue: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
  confirmActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
}));

const FLEX_1_STYLE = { flex: 1 };
