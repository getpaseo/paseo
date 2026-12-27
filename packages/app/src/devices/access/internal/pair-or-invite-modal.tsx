import { useCallback, useMemo } from "react";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import Check from "lucide-react-native/icons/check";
import Copy from "lucide-react-native/icons/copy";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import X from "lucide-react-native/icons/x";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  FULL_SHEET_SNAP_POINTS,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { SettingsCard } from "@/components/settings";
import { useSettingsRowLayout } from "@/components/settings/row-density";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ALERT_ICON_SIZE, CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { foregroundIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { CopyableLink } from "@/devices/copyable-link";
import { PairingQrTile } from "@/devices/pairing-qr-tile";
import { describeRelayLock } from "@/devices/relay-hint";
import { ICON_SIZE } from "@/styles/theme";
import type { InviteExpiry } from "./model";
import {
  INVITE_ROLE_CAPABILITIES,
  MAX_NAME_LENGTH,
  type InviteConnection,
  type InviteFlow,
  type InviteFormState,
  type InviteLinkKind,
  type InviteRole,
  type InviteRoleCapabilityKind,
  type InviteStatus,
  type InviteSubmitError,
} from "./invite-form-model";
import { useInviteForm, type InviteForm } from "./use-invite-form";

const EXPIRY_KEYS: Record<InviteExpiry["unit"], string> = {
  minutes: "devices.invite.expiresMinutes",
  hours: "devices.invite.expiresHours",
  days: "devices.invite.expiresDays",
};
const CONNECT_SNAP_POINTS: string[] = ["72%", "92%"];
// A product name, the same in every language.
const TAILSCALE_LABEL = "Tailscale";
const ROLES: readonly InviteRole[] = ["collaborator", "owner"];

const ThemedCheck = withUnistyles(Check);
const ThemedX = withUnistyles(X);
const ThemedSquareTerminal = withUnistyles(SquareTerminal);

const HIDDEN_SIZER_ACCESSIBILITY = {
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants" as const,
  "aria-hidden": true,
};

type HoverState = PressableStateCallbackType & { hovered?: boolean };

export interface PairOrInviteModalProps {
  serverId: string;
  flow: InviteFlow | null;
  onClose: () => void;
}

function flowKey(flow: InviteFlow): string {
  if (flow.kind === "invite_someone") return "invite";
  return flow.targetAccount ? `device:${flow.targetAccount.id}` : "device:self";
}

/**
 * Connects another device (for the Owner or another person, opening straight on the QR code and
 * link) or invites someone new (name + honest role selector, then QR code and link).
 */
export function PairOrInviteModal({ flow, ...props }: PairOrInviteModalProps) {
  if (flow === null) return null;
  return <PairOrInviteSheet key={`${props.serverId}:${flowKey(flow)}`} flow={flow} {...props} />;
}

function sheetTitle(flow: InviteFlow, state: InviteFormState, t: TFunction): string {
  if (flow.kind === "connect_device") {
    return flow.targetAccount
      ? t("devices.invite.connectDeviceForTitle", { name: flow.targetAccount.label })
      : t("devices.invite.connectDeviceTitle");
  }
  if (state.step === "share" && state.recipient) {
    return t("devices.invite.shareTitle", { name: state.recipient });
  }
  return t("devices.invite.inviteSomeoneTitle");
}

function PairOrInviteSheet({
  serverId,
  flow,
  onClose,
}: Omit<PairOrInviteModalProps, "flow"> & { flow: InviteFlow }) {
  const { t } = useTranslation();
  const form = useInviteForm(serverId, flow);
  const { model, state } = form;
  const isInviteForm = flow.kind === "invite_someone" && state.step !== "share";
  const busy = isInviteForm && state.step === "creating";

  const header = useMemo<SheetHeader>(
    () => ({ title: sheetTitle(flow, state, t) }),
    [flow, state, t],
  );

  const handleCreate = useCallback(() => {
    void model.submit();
  }, [model]);

  let footer: React.ReactNode;
  if (isInviteForm) {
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
  } else {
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
          <Button variant="secondary" onPress={onClose} testID="pair-or-invite-done">
            {t("devices.invite.done")}
          </Button>
          {state.retry !== "hidden" ? (
            <Button
              variant="default"
              onPress={model.startOver}
              disabled={state.retry === "disabled"}
              testID="pair-or-invite-create-new"
            >
              {t("devices.invite.createNew")}
            </Button>
          ) : null}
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
      snapPoints={flow.kind === "invite_someone" ? FULL_SHEET_SNAP_POINTS : CONNECT_SNAP_POINTS}
      desktopMaxWidth={480}
      testID="pair-or-invite-sheet"
    >
      {isInviteForm ? (
        <InviteSomeoneFormStep form={form} onSubmit={handleCreate} />
      ) : (
        <DeviceOrShareBody form={form} />
      )}
    </AdaptiveModalSheet>
  );
}

function InviteSomeoneFormStep({ form, onSubmit }: { form: InviteForm; onSubmit: () => void }) {
  const { t } = useTranslation();
  const { model, state, enableRelay } = form;
  const busy = state.step === "creating";

  let nameError: string | null = null;
  if (state.nameError === "required") nameError = t("devices.invite.nameRequired");
  if (state.nameError === "tooLong") {
    nameError = t("devices.invite.nameTooLong", { max: MAX_NAME_LENGTH });
  }

  return (
    <View style={styles.form}>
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

      <Field label={t("devices.invite.role")}>
        <SettingsCard testID="pair-or-invite-role">
          {ROLES.map((role) => (
            <RoleOptionRow
              key={role}
              role={role}
              selected={state.role === role}
              disabled={busy}
              onSelect={model.setRole}
            />
          ))}
        </SettingsCard>
      </Field>

      <RoleCapabilitiesPanel role={state.role} />

      {!state.loading && state.connections.length === 0 ? (
        <Alert
          size="sm"
          variant="warning"
          description={t("devices.invite.noAddress")}
          testID="pair-or-invite-no-address"
        />
      ) : null}
      {state.relayIsOff && state.connections.length === 1 ? (
        <RelayOffAlert enableRelay={enableRelay} />
      ) : null}
    </View>
  );
}

function RoleOptionRow({
  role,
  selected,
  disabled,
  onSelect,
}: {
  role: InviteRole;
  selected: boolean;
  disabled: boolean;
  onSelect: (role: InviteRole) => void;
}) {
  const { t } = useTranslation();
  const layout = useSettingsRowLayout();
  const label =
    role === "owner" ? t("devices.access.roleOwner") : t("devices.access.roleCollaborator");
  const summary = t(INVITE_ROLE_CAPABILITIES[role].summaryKey);
  const handlePress = useCallback(() => onSelect(role), [onSelect, role]);
  const accessibilityState = useMemo(() => ({ checked: selected, disabled }), [disabled, selected]);
  const rowStyle = useCallback(
    ({ hovered, pressed }: HoverState) => [
      layout.row,
      styles.radioRow,
      Boolean(hovered) && !disabled && styles.radioHovered,
      pressed && !disabled && styles.radioPressed,
      disabled && styles.disabled,
    ],
    [disabled, layout],
  );

  return (
    <PressHighlight
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      aria-checked={selected}
      disabled={disabled}
      onPress={handlePress}
      style={rowStyle}
      highlightStyle={styles.radioPressed}
      testID={`pair-or-invite-role-${role}`}
    >
      <View style={styles.radioText}>
        <Text style={layout.title}>{label}</Text>
        <Text style={[layout.hint, styles.radioHint]}>{summary}</Text>
      </View>
      <View style={styles.radioCheckSlot}>
        {selected ? (
          <ThemedCheck size={ICON_SIZE.sm} uniProps={foregroundIconColorMapping} />
        ) : null}
      </View>
    </PressHighlight>
  );
}

/**
 * Shows the capabilities of the selected role. Keeps the taller Collaborator list as a hidden
 * sizer when Owner is selected so switching roles never resizes the desktop dialog.
 */
function RoleCapabilitiesPanel({ role }: { role: InviteRole }) {
  if (role === "collaborator") {
    return (
      <View style={styles.capabilitiesStack} testID="pair-or-invite-role-capabilities">
        <RoleCapabilitiesList role="collaborator" />
      </View>
    );
  }
  return (
    <View style={styles.capabilitiesStack} testID="pair-or-invite-role-capabilities">
      <View style={styles.hiddenSizer} pointerEvents="none" {...HIDDEN_SIZER_ACCESSIBILITY}>
        <RoleCapabilitiesList role="collaborator" />
      </View>
      <View style={styles.overlayCapabilities}>
        <RoleCapabilitiesList role="owner" />
      </View>
    </View>
  );
}

function RoleCapabilitiesList({ role }: { role: InviteRole }) {
  const { t } = useTranslation();
  const spec = INVITE_ROLE_CAPABILITIES[role];
  return (
    <Field label={t(spec.headingKey)}>
      <View style={styles.marks}>
        {spec.items.map((item) => (
          <View key={item.key} style={styles.markRow}>
            <View style={styles.markIcon}>
              <CapabilityMark kind={item.kind} />
            </View>
            <Text style={styles.markText}>{t(item.key)}</Text>
          </View>
        ))}
      </View>
    </Field>
  );
}

function CapabilityMark({ kind }: { kind: InviteRoleCapabilityKind }) {
  switch (kind) {
    case "allow":
      return <ThemedCheck size={ALERT_ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
    case "deny":
      return <ThemedX size={ALERT_ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
    case "host":
      return <ThemedSquareTerminal size={ALERT_ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
  }
}

function DeviceOrShareBody({ form }: { form: InviteForm }) {
  const { t } = useTranslation();
  const { model, state, enableRelay } = form;
  const routeOptions = useMemo<SegmentedControlOption<InviteConnection>[]>(
    () =>
      state.connections.map((connection) => ({
        value: connection,
        label: connectionLabel(connection, t),
        testID: `pair-or-invite-connection-${connection}`,
      })),
    [state.connections, t],
  );

  if (state.step === "share" && state.status !== "live") {
    return (
      <EndedInvite
        flow={state.flow}
        status={state.status}
        recipient={state.recipient}
        joinedDeviceLabel={state.joinedDeviceLabel}
      />
    );
  }

  const showRoutes = state.connections.length > 1;
  const routesControl = showRoutes ? (
    <SegmentedControl
      variant="track"
      fill
      options={routeOptions}
      value={state.connection}
      onValueChange={model.setConnection}
      testID="pair-or-invite-connection"
    />
  ) : null;

  if (state.step === "creating") {
    const hint = shareHintText("open", state.recipient, t);
    return (
      <View style={styles.shareBody}>
        {routesControl}
        <CreatingInviteSkeleton hint={hint} />
      </View>
    );
  }

  if (state.step !== "share") {
    if (state.relayIsOff) {
      return (
        <View style={styles.shareBody}>
          {routesControl}
          <RelayOffAlert enableRelay={enableRelay} />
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
    const hint = shareHintText("open", state.recipient, t);
    return (
      <View style={styles.shareBody}>
        {routesControl}
        <CreatingInviteSkeleton hint={hint} />
      </View>
    );
  }

  let shareContent: React.ReactNode;
  if (state.relayIsOff) {
    shareContent = <RelayOffAlert enableRelay={enableRelay} />;
  } else if (state.link) {
    shareContent = (
      <View style={styles.share}>
        <Text style={styles.hint} testID="pair-or-invite-share-hint">
          {shareHintText(state.linkKind, state.recipient, t)}
        </Text>
        <PairingQrTile value={state.link} />
        <CopyableLink value={state.link} testID="pair-or-invite-link" />
        <Text style={styles.meta} testID="pair-or-invite-expiry">
          {t(EXPIRY_KEYS[state.expiry.unit], { count: state.expiry.count })}
        </Text>
      </View>
    );
  } else {
    shareContent = (
      <Alert
        size="sm"
        variant="warning"
        description={t("devices.invite.noAddress")}
        testID="pair-or-invite-no-address"
      />
    );
  }

  return (
    <View style={styles.shareBody}>
      {routesControl}
      {shareContent}
    </View>
  );
}

function CreatingInviteSkeleton({ hint }: { hint: string }) {
  const { t } = useTranslation();
  const pulse = useSkeletonPulse();
  return (
    <View style={styles.share} testID="pair-or-invite-creating">
      <Text style={styles.hint}>{hint}</Text>
      <SkeletonPulse pulse={pulse} style={styles.qrSkeleton} />
      <View style={styles.linkSkeletonRow}>
        <SkeletonPulse pulse={pulse} style={styles.linkSkeletonField} />
        <Button variant="outline" leftIcon={Copy} disabled>
          {t("pairing.device.copy")}
        </Button>
      </View>
      <SkeletonPulse pulse={pulse} style={styles.expirySkeleton} />
    </View>
  );
}

function shareHintText(linkKind: InviteLinkKind, recipient: string | null, t: TFunction): string {
  if (linkKind === "open") {
    return recipient
      ? t("devices.invite.shareHintNamed", { name: recipient })
      : t("devices.invite.shareHint");
  }
  return recipient
    ? t("devices.invite.shareHintAddressNamed", { name: recipient })
    : t("devices.invite.shareHintAddress");
}

function submitErrorMessage(error: InviteSubmitError, t: TFunction): string {
  if (error.kind === "noLink") return t("devices.invite.noLink");
  if (error.kind === "connectionLost") return t("devices.invite.createConnectionLost");
  return error.message || t("devices.invite.createFailed");
}

function RelayOffAlert({ enableRelay }: { enableRelay: InviteForm["enableRelay"] }) {
  const { t } = useTranslation();
  const { lock, enable, isPending, error } = enableRelay;
  if (lock) {
    return (
      <Alert
        size="sm"
        variant="info"
        title={t("devices.invite.relayOff")}
        description={describeRelayLock(lock.source, t)}
        testID="pair-or-invite-relay-off"
      />
    );
  }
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

/** A spent or dead link is replaced by what happened to it. */
function EndedInvite({
  flow,
  status,
  recipient,
  joinedDeviceLabel,
}: {
  flow: InviteFlow;
  status: Exclude<InviteStatus, "live">;
  recipient: string | null;
  joinedDeviceLabel: string | null;
}) {
  const { t } = useTranslation();
  let message: string;
  if (status === "joined") {
    if (flow.kind === "invite_someone" && recipient) {
      message = t("devices.invite.joined", { name: recipient });
    } else if (joinedDeviceLabel) {
      message = t("devices.invite.deviceSignedIn", { device: joinedDeviceLabel });
    } else {
      message = t("devices.invite.deviceSignedInFallback");
    }
  } else {
    message =
      status === "expired" ? t("devices.invite.expired") : t("devices.invite.noLongerActive");
  }
  return (
    <Alert
      size="sm"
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
  radioRow: {
    flexWrap: "nowrap",
    gap: theme.spacing[3],
  },
  radioText: {
    flex: 1,
    minWidth: 0,
  },
  radioHint: {
    lineHeight: Math.round(theme.fontSize.sm * 1.35),
  },
  radioCheckSlot: {
    width: ICON_SIZE.sm,
    height: ICON_SIZE.sm,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  radioHovered: {
    backgroundColor: theme.colors.surface2,
  },
  radioPressed: {
    backgroundColor: theme.colors.surface3,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
  capabilitiesStack: {
    position: "relative",
  },
  hiddenSizer: {
    opacity: 0,
  },
  overlayCapabilities: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
  marks: {
    gap: theme.spacing[2],
  },
  markRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[3],
  },
  // Optical: seats the 14px glyph on the first line of 14px/20px body text.
  markIcon: {
    width: ALERT_ICON_SIZE.sm,
    alignItems: "center",
    marginTop: 3,
    flexShrink: 0,
  },
  markText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.43),
  },
  shareBody: {
    gap: theme.spacing[4],
  },
  share: {
    alignItems: "center",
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
  qrSkeleton: {
    width: 224,
    maxWidth: "100%",
    aspectRatio: 1,
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surface2,
  },
  linkSkeletonRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    width: "100%",
  },
  linkSkeletonField: {
    flex: 1,
    height: CONTROL_HEIGHTS.md,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface2,
  },
  expirySkeleton: {
    width: 150,
    height: 15,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
}));
