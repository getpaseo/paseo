import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { CopyableLink } from "@/devices/copyable-link";
import { PairingQrTile } from "@/devices/pairing-qr-tile";
import type { InviteExpiry } from "./model";
import {
  MAX_NAME_LENGTH,
  type InviteAudience,
  type InviteConnection,
  type InviteFormModel,
  type InviteFormState,
  type InviteRole,
  type InviteStatus,
  type InviteSubmitError,
  type InviteTargetAccount,
} from "./invite-form-model";
import { useInviteForm, type InviteForm } from "./use-invite-form";

const EXPIRY_KEYS: Record<InviteExpiry["unit"], string> = {
  minutes: "devices.invite.expiresMinutes",
  hours: "devices.invite.expiresHours",
  days: "devices.invite.expiresDays",
};
const SNAP_POINTS: string[] = ["72%", "92%"];
// A product name, the same in every language.
const TAILSCALE_LABEL = "Tailscale";

export interface PairOrInviteModalProps {
  serverId: string;
  visible: boolean;
  onClose: () => void;
  /** Set when opened from `Add device` on a shared account. */
  targetAccount?: InviteTargetAccount | null;
}

/**
 * Pairs one of the owner's own devices or invites someone else, over a connection the host offers.
 * Step one asks who and how; step two hands over the QR code and link until the invite ends.
 */
export function PairOrInviteModal({
  visible,
  targetAccount = null,
  ...props
}: PairOrInviteModalProps) {
  if (!visible) return null;
  return (
    <PairOrInviteSheet
      key={`${props.serverId}:${targetAccount?.id ?? "self"}`}
      targetAccount={targetAccount}
      {...props}
    />
  );
}

function PairOrInviteSheet({
  serverId,
  onClose,
  targetAccount,
}: Omit<PairOrInviteModalProps, "visible" | "targetAccount"> & {
  targetAccount: InviteTargetAccount | null;
}) {
  const { t } = useTranslation();
  const form = useInviteForm(serverId, targetAccount);
  const { model, state } = form;
  const sharing = state.step === "share";
  const busy = state.step === "creating";

  const header = useMemo<SheetHeader>(() => {
    if (sharing) {
      return {
        title: state.recipient
          ? t("devices.invite.shareTitle", { name: state.recipient })
          : t("settings.host.pairDevices.rowTitle"),
      };
    }
    return {
      title: targetAccount
        ? t("devices.invite.addDeviceTitle", { name: targetAccount.label })
        : t("devices.invite.title"),
    };
  }, [sharing, state.recipient, t, targetAccount]);

  const handleCreate = useCallback(() => {
    void model.submit();
  }, [model]);

  let footer: React.ReactNode;
  if (sharing) {
    footer = (
      <View style={styles.footer}>
        <View style={styles.footerActions}>
          <Button variant="secondary" onPress={onClose} testID="pair-or-invite-done">
            {t("devices.invite.done")}
          </Button>
          {state.status !== "live" ? (
            <Button variant="default" onPress={model.startOver} testID="pair-or-invite-create-new">
              {t("devices.invite.createNew")}
            </Button>
          ) : null}
        </View>
      </View>
    );
  } else {
    // The error lives in the fixed footer so it stays visible above the buttons on compact sheets.
    footer = (
      <View style={styles.footer}>
        {state.submitError ? (
          <Alert
            size="sm"
            variant="error"
            description={submitErrorMessage(state.submitError, t)}
            testID="pair-or-invite-error"
          />
        ) : null}
        <View style={styles.footerActions}>
          <Button
            variant="secondary"
            onPress={onClose}
            disabled={busy}
            testID="pair-or-invite-cancel"
          >
            {t("common.actions.cancel")}
          </Button>
          <Button
            variant="default"
            onPress={handleCreate}
            disabled={!state.canSubmit}
            loading={busy}
            testID="pair-or-invite-create"
          >
            {busy ? t("devices.invite.creating") : t("devices.invite.create")}
          </Button>
        </View>
      </View>
    );
  }

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      dismissible={!busy}
      footer={footer}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={480}
      testID="pair-or-invite-sheet"
    >
      {state.step === "share" ? (
        <ShareStep state={state} />
      ) : (
        <FormStep form={form} onSubmit={handleCreate} />
      )}
    </AdaptiveModalSheet>
  );
}

function FormStep({ form, onSubmit }: { form: InviteForm; onSubmit: () => void }) {
  const { t } = useTranslation();
  const { model, state, enableRelay } = form;
  const busy = state.step === "creating";

  const audienceOptions = useMemo<SegmentedControlOption<InviteAudience>[]>(
    () => [
      {
        value: "self",
        label: t("devices.invite.myDevice"),
        disabled: busy,
        testID: "pair-or-invite-audience-self",
      },
      {
        value: "other",
        label: t("devices.invite.someoneElse"),
        disabled: busy,
        testID: "pair-or-invite-audience-other",
      },
    ],
    [busy, t],
  );

  return (
    <View style={styles.form}>
      {state.showAudience ? (
        <SegmentedControl
          variant="track"
          fill
          options={audienceOptions}
          value={state.audience}
          onValueChange={model.setAudience}
          testID="pair-or-invite-audience"
        />
      ) : null}
      {state.showNameAndRole ? (
        <NameAndRoleFields model={model} state={state} onSubmit={onSubmit} />
      ) : null}
      <ConnectionField form={form} />
      {state.openRouteWarning ? (
        <Alert
          size="sm"
          variant="warning"
          description={t("devices.invite.openRouteWarning")}
          testID="pair-or-invite-open-route"
        />
      ) : null}
      {state.relayIsOff ? <RelayOffAlert enableRelay={enableRelay} /> : null}
    </View>
  );
}

function submitErrorMessage(error: InviteSubmitError, t: TFunction): string {
  if (error.kind === "noLink") return t("devices.invite.noLink");
  if (error.kind === "connectionLost") return t("devices.access.changeConnectionLost");
  return error.message || t("devices.invite.createFailed");
}

function RelayOffAlert({ enableRelay }: { enableRelay: InviteForm["enableRelay"] }) {
  const { t } = useTranslation();
  const { enable, isPending, error } = enableRelay;
  return (
    <Alert
      size="sm"
      variant={error ? "error" : "info"}
      description={error?.message ?? t("devices.invite.relayOff")}
      testID="pair-or-invite-relay-off"
    >
      <Button
        size="sm"
        variant="outline"
        loading={isPending}
        onPress={enable}
        testID="pair-or-invite-enable-relay"
      >
        {isPending ? t("pairing.device.enablingRelay") : t("pairing.device.enableRelay")}
      </Button>
    </Alert>
  );
}

function NameAndRoleFields({
  model,
  state,
  onSubmit,
}: {
  model: InviteFormModel;
  state: InviteFormState;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const busy = state.step === "creating";
  const roleOptions = useMemo<SegmentedControlOption<InviteRole>[]>(
    () => [
      {
        value: "collaborator",
        label: t("devices.access.roleCollaborator"),
        disabled: busy,
        testID: "pair-or-invite-role-collaborator",
      },
      {
        value: "owner",
        label: t("devices.access.roleOwner"),
        disabled: busy,
        testID: "pair-or-invite-role-owner",
      },
    ],
    [busy, t],
  );
  let nameError: string | null = null;
  if (state.nameError === "required") nameError = t("devices.invite.nameRequired");
  if (state.nameError === "tooLong")
    nameError = t("devices.invite.nameTooLong", { max: MAX_NAME_LENGTH });

  return (
    <>
      <Field label={t("devices.invite.name")} error={nameError} testID="pair-or-invite-name-field">
        <FormTextInput
          testID="pair-or-invite-name"
          initialValue={state.name}
          editable={!busy}
          onChangeText={model.setName}
          accessibilityLabel={t("devices.invite.name")}
          autoFocus
          autoCapitalize="words"
          autoCorrect={false}
          returnKeyType="done"
          onSubmitEditing={onSubmit}
          invalid={nameError !== null}
        />
      </Field>
      <Field label={t("devices.invite.role")} hint={t("devices.invite.roleHint")}>
        <SegmentedControl
          variant="track"
          options={roleOptions}
          value={state.role}
          onValueChange={model.setRole}
          style={styles.hugging}
          testID="pair-or-invite-role"
        />
      </Field>
    </>
  );
}

function ConnectionField({ form }: { form: InviteForm }) {
  const { t } = useTranslation();
  const { model, state } = form;
  const busy = state.step === "creating";
  const options = useMemo<SegmentedControlOption<InviteConnection>[]>(
    () =>
      state.connections.map((connection) => ({
        value: connection,
        label: connectionLabel(connection, t),
        disabled: busy,
        testID: `pair-or-invite-connection-${connection}`,
      })),
    [busy, state.connections, t],
  );

  if (state.loading) {
    return (
      <View style={styles.loading}>
        <LoadingSpinner size="small" color={styles.spinnerColor.color} />
      </View>
    );
  }
  if (state.connections.length === 0) {
    return (
      <Alert
        size="sm"
        variant="warning"
        description={t("devices.invite.noAddress")}
        testID="pair-or-invite-no-address"
      />
    );
  }
  // One way to connect leaves nothing to choose, unless the one that was chosen just went away.
  if (state.connections.length === 1 && state.connectionLost === null) return null;
  return (
    <Field label={t("devices.invite.connection")}>
      {state.connectionLost ? (
        <Alert
          size="sm"
          variant="warning"
          description={t("devices.invite.connectionLost", {
            connection: connectionLabel(state.connectionLost, t),
          })}
          testID="pair-or-invite-connection-lost"
        />
      ) : null}
      <SegmentedControl
        variant="track"
        options={options}
        value={state.connection}
        onValueChange={model.setConnection}
        style={styles.hugging}
        testID="pair-or-invite-connection"
      />
    </Field>
  );
}

function connectionLabel(connection: InviteConnection, t: TFunction): string {
  switch (connection) {
    case "relay":
      return t("devices.relay.title");
    case "direct":
      return t("devices.invite.direct");
    case "tailscale":
      return TAILSCALE_LABEL;
  }
}

function ShareStep({ state }: { state: Extract<InviteFormState, { step: "share" }> }) {
  const { t } = useTranslation();
  const { link, linkKind, expiry, status, recipient } = state;
  if (status !== "live") {
    return <EndedInvite status={status} recipient={recipient} />;
  }
  let hint: string;
  if (linkKind === "open") {
    hint = recipient
      ? t("devices.invite.shareHintNamed", { name: recipient })
      : t("devices.invite.shareHint");
  } else {
    hint = recipient
      ? t("devices.invite.shareHintAddressNamed", { name: recipient })
      : t("devices.invite.shareHintAddress");
  }
  return (
    <View style={styles.share}>
      <Text style={styles.hint}>{hint}</Text>
      <PairingQrTile value={link} />
      <CopyableLink value={link} testID="pair-or-invite-link" />
      <Text style={styles.meta} testID="pair-or-invite-expiry">
        {t(EXPIRY_KEYS[expiry.unit], { count: expiry.count })}
      </Text>
    </View>
  );
}

/** A spent or dead link is replaced by what happened to it. */
function EndedInvite({
  status,
  recipient,
}: {
  status: Exclude<InviteStatus, "live">;
  recipient: string | null;
}) {
  const { t } = useTranslation();
  let message: string;
  if (status === "joined") {
    message = recipient
      ? t("devices.invite.joined", { name: recipient })
      : t("devices.invite.devicePaired");
  } else {
    message =
      status === "expired" ? t("devices.invite.expired") : t("devices.invite.noLongerActive");
  }
  return (
    <Alert
      variant={status === "joined" ? "success" : "warning"}
      description={message}
      testID={`pair-or-invite-${status}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    gap: theme.spacing[3],
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  form: {
    gap: theme.spacing[4],
  },
  hugging: {
    alignSelf: "flex-start",
  },
  loading: {
    alignItems: "center",
    paddingVertical: theme.spacing[4],
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
  share: {
    gap: theme.spacing[3],
  },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  meta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
}));
