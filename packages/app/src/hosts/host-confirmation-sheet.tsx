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
  const header = useMemo<SheetHeader>(
    () => ({ title: describeTitle(pending?.kind, t) }),
    [pending?.kind, t],
  );

  if (!pending) return null;

  return (
    <AdaptiveModalSheet header={header} visible onClose={cancel} testID="host-confirmation">
      <Text style={styles.confirmText}>{describeRequest(pending, t)}</Text>
      <SettingsCard>
        {pending.kind === "directInvite" ? (
          <DetailRow
            label={t("pairing.hostConfirmation.addressLabel")}
            value={pending.directEndpoint}
            testID="host-confirmation-address"
          />
        ) : (
          <RelayDetailRows request={pending} />
        )}
      </SettingsCard>
      {keyChanged ? (
        <Text style={styles.confirmText}>
          {t("pairing.hostConfirmation.keyChanged.passwordNote")}
        </Text>
      ) : null}
      {pending.kind === "keyChanged" && pending.replacesLogin ? (
        <Text style={styles.confirmText}>
          {t("pairing.hostConfirmation.replaceLogin.description", { label: pending.savedLabel })}
        </Text>
      ) : null}
      {pending.kind === "replaceLogin" && pending.changesConnection ? (
        <Text style={styles.confirmText}>{t("pairing.hostConfirmation.descriptionChanged")}</Text>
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

type RelayConfirmationRequest = Exclude<HostConfirmationRequest, { kind: "directInvite" }>;

function RelayDetailRows({ request }: { request: RelayConfirmationRequest }) {
  const { t } = useTranslation();
  return (
    <>
      {request.kind === "newHost" ? (
        <DetailRow
          label={t("pairing.hostConfirmation.hostLabel")}
          value={request.serverId}
          testID="host-confirmation-server-id"
        />
      ) : (
        <DetailRow
          label={t("pairing.hostConfirmation.savedHostLabel")}
          value={formatSavedHost(request.savedLabel, request.serverId)}
          testID="host-confirmation-saved-host"
        />
      )}
      {request.kind === "keyChanged" ? (
        <DetailRow
          label={t("pairing.hostConfirmation.keyChanged.savedKeyLabel")}
          value={request.savedKeyFingerprint}
          testID="host-confirmation-saved-fingerprint"
        />
      ) : null}
      <DetailRow
        label={
          request.kind === "keyChanged"
            ? t("pairing.hostConfirmation.keyChanged.newKeyLabel")
            : t("pairing.hostConfirmation.fingerprintLabel")
        }
        value={request.keyFingerprint}
        testID="host-confirmation-fingerprint"
      />
      <DetailRow
        label={t("pairing.hostConfirmation.relayLabel")}
        value={request.relayEndpoint}
        testID="host-confirmation-relay"
      />
    </>
  );
}

function describeTitle(kind: HostConfirmationRequest["kind"] | undefined, t: TFunction): string {
  if (kind === "keyChanged") return t("pairing.hostConfirmation.keyChanged.title");
  if (kind === "replaceLogin") return t("pairing.hostConfirmation.replaceLogin.title");
  return t("pairing.hostConfirmation.title");
}

function describeRequest(request: HostConfirmationRequest, t: TFunction): string {
  if (request.kind === "replaceLogin") {
    return t("pairing.hostConfirmation.replaceLogin.description", { label: request.savedLabel });
  }
  if (request.kind === "keyChanged") {
    return t("pairing.hostConfirmation.keyChanged.description", { label: request.savedLabel });
  }
  if (request.kind === "changedConnection") {
    return t("pairing.hostConfirmation.descriptionChanged");
  }
  if (request.kind === "directInvite") {
    return t("pairing.hostConfirmation.directInvite.description");
  }
  return t("pairing.hostConfirmation.description");
}

function formatSavedHost(label: string, serverId: string): string {
  return label === serverId ? serverId : `${label} (${serverId})`;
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
