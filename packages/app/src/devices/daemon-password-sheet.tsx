import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderSubtitle,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { RelayLatchWarning } from "@/devices/access/relay-latch-warning";
import { SignInStatusAlert } from "@/devices/access/sign-in-status-alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import {
  useHostMutations,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  changeDaemonPassword,
  classifyPasswordSubmitError,
  openDaemonPasswordForm,
  type DaemonPasswordFieldErrorCode,
  type DaemonPasswordMode,
  type DaemonPasswordFormModel,
  type DaemonPasswordFormState,
} from "./daemon-password-form-model";
import type { AccessImpact } from "./access/access-impact";
import type {
  PasswordChange,
  PasswordChangeEffects,
  PasswordChangeSentence,
  PasswordHost,
} from "./host-password-effects";
import type { LiveClients } from "./live-clients";
import { SessionCard, SessionsPending } from "./session-card";
import { useHostName } from "./use-host-name";
import { useEveryConnection } from "./use-live-clients";
import { usePasswordHost } from "./use-password-host";

const SNAP_POINTS: string[] = ["72%", "92%"];

const SENTENCES = {
  set: "devices.password.intro.set",
  set_holds_access_control: "devices.password.intro.setHoldsAccessControl",
  change: "devices.password.intro.change",
  change_keeps_signed_in_devices: "devices.password.intro.changeKeepsSignedInDevices",
  remove_signs_out: "devices.password.intro.removeSignsOut",
  remove_signs_out_and_in: "devices.password.intro.removeSignsOutAndIn",
  remove_signs_out_relay: "devices.password.intro.removeSignsOutRelay",
  remove_signs_out_relay_and_in: "devices.password.intro.removeSignsOutRelayAndIn",
  remove_keeps_access_control: "devices.password.intro.removeKeepsAccessControl",
  remove_keeps_access_control_and_signs_in:
    "devices.password.intro.removeKeepsAccessControlAndSignsIn",
} as const satisfies Record<PasswordChangeSentence, string>;

function translateFieldError(
  code: DaemonPasswordFieldErrorCode | null,
  t: TFunction,
): string | null {
  switch (code) {
    case "current_password_required":
      return t("devices.password.errors.currentRequired");
    case "incorrect_password":
      return t("devices.password.errors.currentIncorrect");
    case "too_short":
      return t("devices.password.errors.tooShort");
    case "too_long":
    case "invalid_password":
      return t("devices.password.errors.tooLong");
    case "mismatch":
      return t("devices.password.errors.mismatch");
    default:
      return null;
  }
}

function formatSuccessToast(
  action: PasswordChange,
  disconnectedSessionCount: number,
  t: TFunction,
): string {
  if (action === "remove") {
    return t("devices.password.toast.removed");
  }
  if (action === "set") {
    if (disconnectedSessionCount === 1) {
      return t("devices.password.toast.setDisconnectedOne");
    }
    if (disconnectedSessionCount > 1) {
      return t("devices.password.toast.setDisconnectedOther", { count: disconnectedSessionCount });
    }
    return t("devices.password.toast.set");
  }
  if (disconnectedSessionCount === 1) {
    return t("devices.password.toast.changedSignedOutOne");
  }
  if (disconnectedSessionCount > 1) {
    return t("devices.password.toast.changedSignedOutOther", { count: disconnectedSessionCount });
  }
  return t("devices.password.toast.changed");
}

function resolvePrimaryButtonLabel(
  step: PasswordChange,
  submitting: boolean,
  t: TFunction,
): string {
  if (step === "set") {
    return submitting ? t("devices.password.setting") : t("devices.password.setAction");
  }
  if (step === "change") {
    return submitting ? t("devices.password.changing") : t("devices.password.changeAction");
  }
  return submitting ? t("devices.password.removing") : t("devices.password.removeAction");
}

/** What the change does on this host, above the fields. */
function PasswordEffects({ effects }: { effects: PasswordChangeEffects }) {
  const { t } = useTranslation();
  const { sentence, accountName, warning, impact, signInAfter } = effects;
  return (
    <>
      {sentence ? (
        <Text style={styles.intro} testID="daemon-password-info">
          {t(SENTENCES[sentence], { name: accountName })}
        </Text>
      ) : null}
      {warning === "opens_host" ? (
        <Alert
          size="sm"
          variant="warning"
          description={t("devices.password.removeWarning")}
          testID="daemon-password-remove-warning"
        />
      ) : null}
      {warning === "relay_stays_invite_only" ? <RelayLatchWarning /> : null}
      {impact ? <DisconnectedDevicesField impact={impact} /> : null}
      {signInAfter ? (
        <Field label={t("devices.signIn.afterChange")} testID="daemon-password-after-change">
          <SignInStatusAlert status={signInAfter} />
        </Field>
      ) : null}
    </>
  );
}

function DisconnectedDevicesField({ impact }: { impact: AccessImpact }) {
  const { t } = useTranslation();
  if (impact.clientsStatus !== "ready") {
    return (
      <SessionsPending status={impact.clientsStatus} testID="daemon-password-disconnects-pending" />
    );
  }
  if (impact.disconnects.length === 0) return null;
  return (
    <Field label={t("devices.password.disconnected")}>
      <SessionCard sessions={impact.disconnects} testID="daemon-password-disconnects" />
    </Field>
  );
}

interface PasswordInputFieldProps {
  label: string;
  initialValue: string;
  showPassword: boolean;
  onChangeText: (value: string) => void;
  onToggleShow: () => void;
  onSubmitEditing?: () => void;
  error: string | null;
  disabled: boolean;
  autoFocus?: boolean;
  returnKeyType?: "next" | "done";
  testID: string;
}

function PasswordInputField({
  label,
  initialValue,
  showPassword,
  onChangeText,
  onToggleShow,
  onSubmitEditing,
  error,
  disabled,
  autoFocus,
  returnKeyType = "next",
  testID,
}: PasswordInputFieldProps) {
  const { t } = useTranslation();

  return (
    <Field label={label} error={error} testID={`${testID}-field`}>
      <FormTextInput
        initialValue={initialValue}
        onChangeText={onChangeText}
        onSubmitEditing={onSubmitEditing}
        secureTextEntry
        revealable
        revealed={showPassword}
        onRevealedChange={onToggleShow}
        revealAccessibilityLabel={t("devices.password.show")}
        hideAccessibilityLabel={t("devices.password.hide")}
        revealTestID={`${testID}-toggle`}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        autoFocus={autoFocus}
        editable={!disabled}
        invalid={Boolean(error)}
        returnKeyType={returnKeyType}
        testID={testID}
      />
    </Field>
  );
}

interface OpenPasswordForm {
  model: DaemonPasswordFormModel;
  state: DaemonPasswordFormState;
}

/** What the app learns about the host reaches the form for as long as it is open. */
function useOpenPasswordForm(model: DaemonPasswordFormModel, host: PasswordHost): OpenPasswordForm {
  useEffect(() => model.applyHost(host), [host, model]);
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  return { model, state };
}

/** Setting a password as one step of another sheet. */
export interface SetPasswordStep {
  /** Enters the step with an empty form. */
  open: () => void;
  /** Leaves the step for good, with what was typed in it. */
  close: () => void;
  /** What the sheet shows during the step. Null outside it. */
  shown: { header: SheetHeader; content: ReactNode; footer: ReactNode } | null;
  /** False while the host has yet to answer, when leaving would lose its answer. */
  dismissible: boolean;
}

const subscribeToNothing = () => () => {};

function useDaemonPasswordSubmission(
  serverId: string,
  model: DaemonPasswordFormModel | null,
  onClose: () => void,
) {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useHostRuntimeClient(serverId);
  const hosts = useHosts();
  const { setHostPassword } = useHostMutations();
  const host = useMemo(
    () => hosts.find((item) => item.serverId === serverId) ?? null,
    [hosts, serverId],
  );

  const executeMutation = useCallback(
    async (
      activeModel: DaemonPasswordFormModel,
      action: PasswordChange,
      payload: {
        password: string | null;
        currentPassword?: string;
      },
    ) => {
      if (!client) {
        activeModel.finishSubmitError({ message: t("devices.access.changeConnectionLost") });
        return;
      }
      try {
        const { disconnectedSessionCount } = await changeDaemonPassword({
          client,
          payload,
          connections: host?.connections ?? [],
          savedPassword: host?.password,
          saveHostPassword: (password) => setHostPassword(serverId, password),
        });
        toast.show(formatSuccessToast(action, disconnectedSessionCount, t), {
          variant: "success",
        });
        onClose();
      } catch (error) {
        activeModel.finishSubmitError(
          classifyPasswordSubmitError(error, {
            connectionLost: t("devices.access.changeConnectionLost"),
            fallback: t("common.errors.unableToSave"),
          }),
        );
      }
    },
    [client, host?.connections, host?.password, onClose, serverId, setHostPassword, t, toast],
  );

  const handleSubmit = useCallback(() => {
    if (!model) return;
    const step = model.getState().step;
    const attempt = model.beginSubmit();
    if (!attempt.valid) return;
    void executeMutation(model, step, attempt.payload);
  }, [executeMutation, model]);

  const handleRequestRemove = useCallback(() => {
    if (!model) return;
    const current = model.getState();
    if (current.submitting) return;
    if (current.removalConfirmedIn === "sheet") {
      model.enterRemoveStep();
      return;
    }
    void (async () => {
      const confirmed = await confirmDialog({
        title: t("devices.password.removeAction"),
        message: t("devices.password.removeWarning"),
        confirmLabel: t("devices.password.removeAction"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
      if (!confirmed) return;
      model.enterRemoveStep();
      const attempt = model.beginSubmit();
      if (!attempt.valid) return;
      await executeMutation(model, "remove", attempt.payload);
    })();
  }, [executeMutation, model, t]);

  return { handleSubmit, handleRequestRemove };
}

/**
 * Closes an open password form once the live host confirms the transition it was open to make
 * already happened (for example, a Set or Remove that applied right before a disconnect).
 * Waits while `submitting` is true so an in-flight mutation still saves locally and shows its toast.
 */
function useReconcilePasswordSheet(input: {
  serverId: string;
  mode: DaemonPasswordMode | null;
  submitting: boolean;
  onClose: () => void;
}) {
  const { serverId, mode, submitting, onClose } = input;
  const isOnline = useHostRuntimeIsConnected(serverId);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const passwordConfigured = serverInfo?.passwordConfigured === true;

  useEffect(() => {
    if (!mode || submitting || !isOnline || serverInfo === null) return;
    if (mode === "set" && passwordConfigured) {
      onClose();
    } else if (mode === "change" && !passwordConfigured) {
      onClose();
    }
  }, [isOnline, mode, onClose, passwordConfigured, serverInfo, submitting]);
}

export function useSetPasswordStep(serverId: string, sheetVisible: boolean): SetPasswordStep {
  const { t } = useTranslation();
  // Read from the moment the sheet opens, so the step has it all on its first frame.
  const clients = useEveryConnection(serverId, sheetVisible);
  const host = usePasswordHost(serverId, clients, sheetVisible);
  const [model, setModel] = useState<DaemonPasswordFormModel | null>(null);
  const open = useCallback(() => setModel(openDaemonPasswordForm({ mode: "set", host })), [host]);
  const close = useCallback(() => setModel(null), []);
  useEffect(() => {
    model?.applyHost(host);
  }, [host, model]);
  const getState = useCallback(() => model?.getState() ?? null, [model]);
  const state = useSyncExternalStore(model?.subscribe ?? subscribeToNothing, getState, getState);
  const submitting = state?.submitting === true;
  useReconcilePasswordSheet({
    serverId,
    mode: model ? "set" : null,
    submitting,
    onClose: close,
  });
  const { handleSubmit, handleRequestRemove } = useDaemonPasswordSubmission(serverId, model, close);
  const header = useMemo<SheetHeader>(
    () => ({
      title: t("devices.password.setTitle"),
      back: {
        onPress: () => {
          if (!submitting) close();
        },
        label: t("common.actions.back"),
      },
    }),
    [close, submitting, t],
  );
  const shown = useMemo(
    () =>
      model && state
        ? {
            header,
            content: (
              <DaemonPasswordFormBody
                model={model}
                state={state}
                onSubmit={handleSubmit}
                onRequestRemove={handleRequestRemove}
              />
            ),
            footer: (
              <DaemonPasswordFooter
                model={model}
                state={state}
                onClose={close}
                onSubmit={handleSubmit}
              />
            ),
          }
        : null,
    [close, handleRequestRemove, handleSubmit, header, model, state],
  );
  return { open, close, shown, dismissible: !submitting };
}

function DaemonPasswordFormBody({
  model,
  state,
  onSubmit,
  onRequestRemove,
}: {
  model: DaemonPasswordFormModel;
  state: DaemonPasswordFormState;
  onSubmit: () => void;
  onRequestRemove: () => void;
}) {
  const { t } = useTranslation();
  const removing = state.step === "remove";

  return (
    <View style={styles.form} testID={`daemon-password-form-${state.step}`}>
      <PasswordEffects effects={state.effects} />

      {state.needsCurrentPassword ? (
        <PasswordInputField
          key={`current-${state.step}`}
          label={t("devices.password.fields.current")}
          initialValue={state.currentPassword}
          showPassword={state.showCurrentPassword}
          onChangeText={model.setCurrentPassword}
          onToggleShow={model.toggleShowCurrentPassword}
          onSubmitEditing={removing ? onSubmit : undefined}
          error={translateFieldError(state.fieldErrors.currentPassword, t)}
          disabled={state.submitting}
          autoFocus
          returnKeyType={removing ? "done" : "next"}
          testID="daemon-password-current-input"
        />
      ) : null}

      {!removing ? (
        <>
          <PasswordInputField
            key={`new-${state.step}`}
            label={t("devices.password.fields.new")}
            initialValue={state.newPassword}
            showPassword={state.showNewPassword}
            onChangeText={model.setNewPassword}
            onToggleShow={model.toggleShowNewPassword}
            error={translateFieldError(state.fieldErrors.newPassword, t)}
            disabled={state.submitting}
            // Setting has a warning and a list of devices to read first, and focus would scroll past them.
            autoFocus={state.step === "change" && !state.needsCurrentPassword}
            testID="daemon-password-new-input"
          />
          <PasswordInputField
            key={`confirm-${state.step}`}
            label={
              state.step === "set"
                ? t("devices.password.fields.confirm")
                : t("devices.password.fields.confirmNew")
            }
            initialValue={state.confirmPassword}
            showPassword={state.showConfirmPassword}
            onChangeText={model.setConfirmPassword}
            onToggleShow={model.toggleShowConfirmPassword}
            onSubmitEditing={onSubmit}
            error={translateFieldError(state.fieldErrors.confirmPassword, t)}
            disabled={state.submitting}
            returnKeyType="done"
            testID="daemon-password-confirm-input"
          />
        </>
      ) : null}

      {state.step === "change" ? (
        <View style={styles.removeSection}>
          <View style={styles.divider} />
          <Button
            variant="ghost"
            onPress={onRequestRemove}
            disabled={state.submitting}
            textStyle={styles.removeButtonText}
            testID="daemon-password-remove-trigger"
          >
            {t("devices.password.removeAction")}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

/** Sticky footer so submit errors stay visible above the buttons on compact viewports. */
function DaemonPasswordFooter({
  model,
  state,
  onClose,
  onSubmit,
}: {
  model: DaemonPasswordFormModel;
  state: DaemonPasswordFormState;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const removing = state.step === "remove";
  const primaryLabel = resolvePrimaryButtonLabel(state.step, state.submitting, t);

  return (
    <View style={styles.footer}>
      {state.submitError ? (
        <Alert
          size="sm"
          variant="error"
          description={state.submitError}
          testID="daemon-password-submit-error"
        />
      ) : null}

      <View style={styles.actions}>
        <Button
          variant="secondary"
          style={styles.action}
          onPress={state.step === "remove" ? model.backToChangeStep : onClose}
          disabled={state.submitting}
          testID="daemon-password-cancel-button"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant={removing ? "destructive" : "default"}
          style={isCompact ? styles.submitActionCompact : styles.action}
          loading={state.submitting}
          disabled={!state.canSubmit}
          onPress={onSubmit}
          testID="daemon-password-submit-button"
        >
          {primaryLabel}
        </Button>
      </View>
    </View>
  );
}

export interface DaemonPasswordSheetProps {
  serverId: string;
  clients: LiveClients;
  visible: boolean;
  mode: DaemonPasswordMode;
  onClose: () => void;
}

export function DaemonPasswordSheet({
  serverId,
  clients,
  visible,
  mode,
  onClose,
}: DaemonPasswordSheetProps) {
  if (!visible) return null;
  return (
    <DaemonPasswordSheetOpen
      key={`${serverId}:${mode}`}
      serverId={serverId}
      clients={clients}
      mode={mode}
      onClose={onClose}
    />
  );
}

function DaemonPasswordSheetOpen({
  serverId,
  clients,
  mode,
  onClose,
}: Omit<DaemonPasswordSheetProps, "visible">) {
  const { t } = useTranslation();
  const hostName = useHostName(serverId);
  const host = usePasswordHost(serverId, clients);
  const [model] = useState(() => openDaemonPasswordForm({ mode, host }));
  const form = useOpenPasswordForm(model, host);
  const { state } = form;
  useReconcilePasswordSheet({
    serverId,
    mode,
    submitting: state.submitting,
    onClose,
  });
  const { handleSubmit, handleRequestRemove } = useDaemonPasswordSubmission(
    serverId,
    model,
    onClose,
  );

  const header = useMemo<SheetHeader>(() => {
    const subtitle = <SheetHeaderSubtitle text={hostName} />;
    if (state.step === "remove") {
      return {
        subtitle,
        title: t("devices.password.removeTitle"),
        back: {
          onPress: model.backToChangeStep,
          label: t("common.actions.back"),
        },
      };
    }
    return {
      subtitle,
      title:
        state.step === "set" ? t("devices.password.setTitle") : t("devices.password.changeTitle"),
    };
  }, [hostName, model.backToChangeStep, state.step, t]);

  const footer = useMemo(
    () => (
      <DaemonPasswordFooter model={model} state={state} onClose={onClose} onSubmit={handleSubmit} />
    ),
    [handleSubmit, model, onClose, state],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      footer={footer}
      visible
      onClose={onClose}
      dismissible={!state.submitting}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={440}
      testID="daemon-password-sheet"
    >
      <DaemonPasswordFormBody
        model={model}
        state={state}
        onSubmit={handleSubmit}
        onRequestRemove={handleRequestRemove}
      />
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    gap: theme.spacing[3],
  },
  form: {
    gap: theme.spacing[4],
  },
  intro: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.4),
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  action: {
    flex: 1,
  },
  // On a phone, half the row is too narrow for the label. The split is fixed, not sized to the
  // label, so the buttons hold still when the label changes on submit.
  submitActionCompact: {
    flex: 1.6,
  },
  removeSection: {
    gap: theme.spacing[3],
    marginTop: theme.spacing[1],
  },
  divider: {
    height: theme.borderWidth[1],
    backgroundColor: theme.colors.border,
  },
  removeButtonText: {
    color: theme.colors.destructive,
  },
}));
