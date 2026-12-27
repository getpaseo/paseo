import { useCallback, useMemo, useState, type RefObject } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import type { RelayEndpoint } from "@getpaseo/protocol/relay-endpoints";
import { StyleSheet } from "react-native-unistyles";
import { FULL_SHEET_SNAP_POINTS } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsChoiceRow, SettingsCollapsibleRow } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { ExternalLink } from "@/components/ui/external-link";
import { Field, FormTextInput } from "@/components/ui/form-field";
import type { LiveClients } from "@/devices/live-clients";
import {
  disconnectsAnyone,
  disconnectsOnlyThisDevice,
  hasUnlistedDevices,
  relayDisconnects,
  type RelayDisconnects,
} from "@/devices/relay-disconnects";
import {
  describeRelayServerForm,
  savedRelayServerDraft,
  type RelayAddressField,
  type RelayServerChoice,
  type RelayServerDraft,
  type RelayServerForm,
  type RelayServerImpact,
} from "@/devices/relay-server-form";
import { SessionCard } from "@/devices/session-card";
import { useHostName } from "@/devices/use-host-name";
import { useRelayStatus, useSetRelayConfig, type RelayChange } from "@/devices/use-relay-status";
import { createChangeLock, runFromSheet, type SheetOutcome } from "./change-lock";
import { ConfirmChangeSheet, SheetIntro, type SheetForm } from "./confirm-change-sheet";

const TEST_ID = "relay-server";
const RELAY_ENCRYPTION_DOCS_URL = "https://paseo.sh/docs/security/relay-encryption";
// An address, the same in every language.
const ENDPOINT_PLACEHOLDER = "wss://relay.example.com";

const WARNING_KEYS = {
  needs_new_invite: "devices.relay.server.needsNewInvite",
  reconnects: "devices.relay.server.reconnects",
} as const satisfies Record<Exclude<RelayServerImpact, "none">, string>;

interface RelayServerView {
  form: RelayServerForm;
  /** Whom saving disconnects, or null when it disconnects nobody. */
  disconnects: RelayDisconnects | null;
}

function describeRelayServerView(
  status: DaemonRelayStatus,
  connections: LiveClients,
  draft: RelayServerDraft,
): RelayServerView {
  const form = describeRelayServerForm(status, draft);
  if (form.impact === "none") return { form, disconnects: null };
  const disconnects = relayDisconnects(status, connections);
  return { form, disconnects: disconnectsAnyone(disconnects) ? disconnects : null };
}

/** Picks the relay a host connects to: the one Paseo hosts, or the user's own. */
export function RelayServerSheet({
  hostName,
  status,
  connections,
  onSave,
  onClose,
}: {
  hostName: string;
  status: DaemonRelayStatus;
  connections: LiveClients;
  onSave: (change: RelayChange) => Promise<SheetOutcome>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(() => savedRelayServerDraft(status));
  const edit = useCallback(
    (change: Partial<RelayServerDraft>) => setDraft((current) => ({ ...current, ...change })),
    [],
  );
  const view = useMemo(
    () => describeRelayServerView(status, connections, draft),
    [connections, draft, status],
  );
  const { change } = view.form;
  const confirmed = view.disconnects !== null;
  const save = useCallback(async (): Promise<SheetOutcome> => {
    if (!change) return { status: "done" };
    return onSave({ ...change, confirmed });
  }, [change, confirmed, onSave]);

  return (
    <ConfirmChangeSheet<RelayServerView>
      title={t("devices.relay.server.title")}
      hostName={hostName}
      effects={view}
      confirmLabel={t("common.actions.save")}
      savingLabel={t("devices.relay.server.saving")}
      errorPrefix={t("devices.relay.server.saveError")}
      confirmDisabled={change === null}
      evenActions
      desktopAnchor="top"
      // Tall from the start, so a phone shows the disconnect warning under both addresses.
      snapPoints={FULL_SHEET_SNAP_POINTS}
      testID={TEST_ID}
      onConfirm={save}
      onClose={onClose}
    >
      {(shown, sheet) => <RelayServerFields view={shown} sheet={sheet} onEdit={edit} />}
    </ConfirmChangeSheet>
  );
}

function RelayServerFields({
  view: { form, disconnects },
  sheet,
  onEdit,
}: {
  view: RelayServerView;
  sheet: SheetForm;
  onEdit: (change: Partial<RelayServerDraft>) => void;
}) {
  const { t } = useTranslation();
  const { choice, endpoint } = form;
  const choose = useCallback((next: RelayServerChoice) => onEdit({ choice: next }), [onEdit]);
  const choiceDisabled = sheet.busy || endpoint.lock !== null;
  return (
    <>
      <SettingsCard testID={`${TEST_ID}-choices`}>
        <SettingsChoiceRow
          value="default"
          label={t("devices.relay.server.default")}
          hint={t("devices.relay.server.defaultHint")}
          selected={choice === "default"}
          disabled={choiceDisabled}
          onSelect={choose}
          testID={`${TEST_ID}-default`}
        />
        <SettingsChoiceRow
          value="custom"
          label={t("devices.relay.server.custom")}
          hint={t("devices.relay.server.customHint")}
          selected={choice === "custom"}
          disabled={choiceDisabled}
          onSelect={choose}
          testID={`${TEST_ID}-custom`}
        />
      </SettingsCard>
      {endpoint.lock ? (
        <SheetIntro testID={`${TEST_ID}-lock`}>
          {t("devices.launchSource", { source: endpoint.lock.source })}
        </SheetIntro>
      ) : null}
      {choice === "default" ? (
        <HostedRelayNote />
      ) : (
        <CustomRelayFields form={form} sheet={sheet} onEdit={onEdit} />
      )}
      {disconnects && form.impact !== "none" ? (
        <DisconnectWarning
          impact={form.impact}
          disconnects={disconnects}
          alertRef={sheet.consequenceRef}
        />
      ) : null}
    </>
  );
}

function HostedRelayNote() {
  const { t } = useTranslation();
  return (
    <View style={styles.note}>
      <SheetIntro testID={`${TEST_ID}-encryption`}>
        {t("devices.relay.server.encryption")}
      </SheetIntro>
      <View style={styles.noteLink}>
        <ExternalLink
          href={RELAY_ENCRYPTION_DOCS_URL}
          label={t("devices.relay.server.encryptionDocs")}
        />
      </View>
    </View>
  );
}

function CustomRelayFields({
  form: { endpoint, publicEndpoint, hasSeparatePublicAddress },
  sheet,
  onEdit,
}: {
  form: RelayServerForm;
  sheet: SheetForm;
  onEdit: (change: Partial<RelayServerDraft>) => void;
}) {
  const { t } = useTranslation();
  const setEndpoint = useCallback((text: string) => onEdit({ endpoint: text }), [onEdit]);
  const setPublicEndpoint = useCallback(
    (text: string) => onEdit({ publicEndpoint: text }),
    [onEdit],
  );
  // Opened on a host that already has a second address, the fields show it.
  const [hasPublicAddress] = useState(hasSeparatePublicAddress);
  return (
    <>
      <RelayAddressInput
        label={t("devices.relay.server.endpoint")}
        field={endpoint}
        describe={describeEndpoint}
        emptyHint={t("devices.relay.server.endpointEmpty")}
        placeholder={ENDPOINT_PLACEHOLDER}
        // Picking Custom leads straight to typing the address.
        autoFocus={endpoint.text === ""}
        sheet={sheet}
        onChangeText={setEndpoint}
        testID={`${TEST_ID}-endpoint`}
      />
      <SettingsCard>
        <SettingsCollapsibleRow
          label={t("devices.relay.server.publicDisclosure")}
          defaultExpanded={hasPublicAddress}
          testID={`${TEST_ID}-public`}
        >
          <View style={styles.nestedField}>
            <RelayAddressInput
              label={t("devices.relay.server.publicEndpoint")}
              field={publicEndpoint}
              describe={describePublicEndpoint}
              lockHint={
                publicEndpoint.lock
                  ? t("devices.launchSource", { source: publicEndpoint.lock.source })
                  : undefined
              }
              sheet={sheet}
              onChangeText={setPublicEndpoint}
              testID={`${TEST_ID}-public-endpoint`}
            />
          </View>
        </SettingsCollapsibleRow>
      </SettingsCard>
    </>
  );
}

function describeEndpoint({ endpoint, useTls }: RelayEndpoint, t: TFunction): string {
  return useTls
    ? t("devices.relay.server.endpointTls", { endpoint })
    : t("devices.relay.server.endpointNoTls", { endpoint });
}

function describePublicEndpoint({ endpoint, useTls }: RelayEndpoint, t: TFunction): string {
  return useTls
    ? t("devices.relay.server.publicTls", { endpoint })
    : t("devices.relay.server.publicNoTls", { endpoint });
}

/** A relay address, and under it what the host makes of it: the URL it stands for, or the mistake. */
function RelayAddressInput({
  label,
  field: { text, address, lock },
  describe,
  emptyHint,
  lockHint,
  placeholder,
  autoFocus,
  sheet,
  onChangeText,
  testID,
}: {
  label: string;
  field: RelayAddressField;
  describe: (address: RelayEndpoint, t: TFunction) => string;
  emptyHint?: string;
  /** Follows the address when this field alone is locked. */
  lockHint?: string;
  placeholder?: string;
  autoFocus?: boolean;
  sheet: SheetForm;
  onChangeText: (text: string) => void;
  testID: string;
}) {
  const { t } = useTranslation();
  const error = address?.ok === false ? address.error : null;
  const preview = address?.ok ? describe(address, t) : emptyHint;
  const isUnencrypted = address?.ok === true && !address.useTls;
  return (
    <Field
      label={label}
      hint={[preview, lockHint].filter(Boolean).join(" · ")}
      hintTone={isUnencrypted ? "warning" : "default"}
      error={error}
      testID={`${testID}-field`}
    >
      <FormTextInput
        // A lock replaces what was typed with what the host uses.
        key={lock ? "locked" : "editable"}
        initialValue={text}
        onChangeText={onChangeText}
        onSubmitEditing={sheet.submit}
        editable={!sheet.busy && lock === null}
        invalid={error !== null}
        placeholder={placeholder}
        autoFocus={autoFocus}
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        keyboardType="url"
        testID={testID}
      />
    </Field>
  );
}

function DisconnectWarning({
  impact,
  disconnects,
  alertRef,
}: {
  impact: Exclude<RelayServerImpact, "none">;
  disconnects: RelayDisconnects;
  alertRef: RefObject<View | null>;
}) {
  const { t } = useTranslation();
  const { disconnectsThisDevice, deviceCount, sessions } = disconnects;
  const isOnlyThisDevice = disconnectsOnlyThisDevice(disconnects);
  let who = "devices";
  if (disconnectsThisDevice) who = isOnlyThisDevice ? "onlyThisDevice" : "thisDevice";
  return (
    <>
      <View ref={alertRef} collapsable={false}>
        <Alert
          size="sm"
          variant="warning"
          description={t(`${WARNING_KEYS[impact]}.${who}`)}
          testID={`${TEST_ID}-warning`}
        />
      </View>
      {!isOnlyThisDevice && hasUnlistedDevices(disconnects) ? (
        <SheetIntro testID={`${TEST_ID}-device-count`}>
          {t("devices.relay.server.deviceCount", { count: deviceCount })}
        </SheetIntro>
      ) : null}
      {sessions.length > 0 ? (
        <SessionCard sessions={sessions} testID={`${TEST_ID}-disconnects`} />
      ) : null}
    </>
  );
}

/** Opens the sheet for the page that holds the row, so it stays open while the host reconnects. */
export function useRelayServer({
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
  const { data: status } = useRelayStatus(serverId, enabled);
  const setRelayConfig = useSetRelayConfig(serverId);
  const [exclusive] = useState(createChangeLock);
  const [isOpen, setOpen] = useState(false);
  const open = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  const save = useCallback(
    (change: RelayChange) =>
      runFromSheet(
        exclusive,
        () => setRelayConfig(change),
        // A device connected since the last status. The answer carries the new count, so the sheet
        // now warns and the next save is confirmed.
        ({ confirmationRequired }) => ({
          status: confirmationRequired ? "confirmation_required" : "done",
        }),
      ),
    [exclusive, setRelayConfig],
  );
  const sheet =
    isOpen && status ? (
      <RelayServerSheet
        hostName={hostName}
        status={status}
        connections={connections}
        onSave={save}
        onClose={close}
      />
    ) : null;
  return { open, sheet };
}

const styles = StyleSheet.create((theme) => ({
  note: {
    gap: theme.spacing[2],
  },
  noteLink: {
    alignSelf: "flex-start",
  },
  nestedField: {
    padding: theme.spacing[4],
  },
}));
