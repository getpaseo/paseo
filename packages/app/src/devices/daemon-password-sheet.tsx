import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { StyleSheet } from "react-native-unistyles";
import { DaemonRpcError } from "@getpaseo/client";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { RelayLatchWarning } from "@/devices/access/relay-latch-warning";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { useHostMutations, useHostRuntimeClient, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  openDaemonPasswordForm,
  shouldSyncHostProfilePassword,
  type DaemonPasswordFieldErrorCode,
  type DaemonPasswordOperation,
  type DaemonPasswordFormModel,
  type DaemonPasswordFormStep,
  removesPassword,
} from "./daemon-password-form-model";

const FLEX_ONE_STYLE = { flex: 1 } as const;
const SNAP_POINTS: string[] = ["72%", "92%"];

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
  action: DaemonPasswordFormStep,
  disconnectedSessionCount: number,
  t: TFunction,
): string {
  if (removesPassword(action)) {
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
    return t("devices.password.toast.updatedDisconnectedOne");
  }
  if (disconnectedSessionCount > 1) {
    return t("devices.password.toast.updatedDisconnectedOther", {
      count: disconnectedSessionCount,
    });
  }
  return t("devices.password.toast.updated");
}

function extractRpcError(
  error: unknown,
  fallbackMessage: string,
): {
  code?: string;
  message: string;
} {
  if (error instanceof DaemonRpcError) {
    return { code: error.code, message: error.userMessage || error.message };
  }
  if (error instanceof Error) {
    return { message: error.message || fallbackMessage };
  }
  return { message: fallbackMessage };
}

function resolvePrimaryButtonLabel(
  step: DaemonPasswordFormStep,
  submitting: boolean,
  t: TFunction,
): string {
  if (step === "disableAccessControl") {
    return submitting ? t("devices.access.disabling") : t("devices.access.disableConfirm");
  }
  if (step === "set") {
    return submitting ? t("devices.password.setting") : t("devices.password.setAction");
  }
  if (step === "change") {
    return submitting ? t("devices.password.saving") : t("devices.password.saveAction");
  }
  return submitting ? t("devices.password.removing") : t("devices.password.removeAction");
}

// On a host with accounts, a password comes with access control, which outlives its removal.
function removeWarningKey(hasAccounts: boolean) {
  return hasAccounts
    ? "devices.password.removeWarningKeepsAccessControl"
    : "devices.password.removeWarning";
}

// On a host with accounts, enrolled devices keep their sessions through a password change.
function changeInfoKey(hasAccounts: boolean) {
  return hasAccounts ? "devices.password.changeInfoAccessControl" : "devices.password.changeInfo";
}

interface DaemonPasswordStepBannerProps {
  serverId: string;
  step: DaemonPasswordFormStep;
  hasAccounts: boolean;
}

function stepBannerKey(input: Omit<DaemonPasswordStepBannerProps, "serverId">) {
  if (input.step === "disableAccessControl") return "devices.access.disableRemovePasswordMessage";
  if (input.step === "remove") return removeWarningKey(input.hasAccounts);
  if (input.step === "change") return changeInfoKey(input.hasAccounts);
  return input.hasAccounts ? "devices.password.setInfoAccessControl" : "devices.password.setInfo";
}

function DaemonPasswordStepBanner(props: DaemonPasswordStepBannerProps) {
  const { t } = useTranslation();
  const removing = removesPassword(props.step);
  return (
    <>
      <Alert
        size="sm"
        variant={removing ? "warning" : "info"}
        description={t(stepBannerKey(props))}
        testID={removing ? "daemon-password-remove-warning" : "daemon-password-info"}
      />
      {props.step === "set" && props.hasAccounts ? (
        <RelayLatchWarning serverId={props.serverId} />
      ) : null}
    </>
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
  size: "sm" | "md";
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
  size,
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
        size={size}
        returnKeyType={returnKeyType}
        testID={testID}
      />
    </Field>
  );
}

export interface DaemonPasswordFormContentProps {
  serverId: string;
  operation: DaemonPasswordOperation;
  model?: DaemonPasswordFormModel;
  onCancel: () => void;
  onCompleted: () => void;
}

export function DaemonPasswordFormContent({
  serverId,
  operation,
  model: externalModel,
  onCancel,
  onCompleted,
}: DaemonPasswordFormContentProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const isCompact = useIsCompactFormFactor();
  const fieldSize = isCompact ? "md" : "sm";
  const client = useHostRuntimeClient(serverId);
  const hosts = useHosts();
  const { setHostPassword } = useHostMutations();
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const host = useMemo(
    () => hosts.find((item) => item.serverId === serverId) ?? null,
    [hosts, serverId],
  );
  const isLocalCredential = serverInfo?.localCredentialAuth === true;
  const hasAccounts = serverInfo?.features?.daemonAccounts === true;

  const [internalModel] = useState(() =>
    openDaemonPasswordForm({
      mode: operation.mode,
      isLocalCredential,
    }),
  );
  const model = externalModel ?? internalModel;
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);

  const syncProfilePasswordIfNeeded = useCallback(
    async (nextPassword: string | null) => {
      if (
        !shouldSyncHostProfilePassword({
          localCredentialAuth: serverInfo?.localCredentialAuth === true,
          daemonAccounts: hasAccounts,
          connections: host?.connections ?? [],
        })
      ) {
        return;
      }
      await setHostPassword(serverId, nextPassword ?? "");
    },
    [hasAccounts, host?.connections, serverId, serverInfo?.localCredentialAuth, setHostPassword],
  );

  const executeMutation = useCallback(
    async (
      action: DaemonPasswordFormStep,
      payload: {
        password: string | null;
        currentPassword?: string;
      },
    ) => {
      if (!client) {
        model.finishSubmitError({ message: t("workspace.terminal.hostDisconnected") });
        return;
      }
      let disconnectedSessionCount = 0;
      const changeOnHost = async () => {
        ({ disconnectedSessionCount } = await client.setDaemonPassword(payload));
      };
      // Saving it reconnects the host and retires `client`, so it is the last step.
      const saveOnThisDevice = () => syncProfilePasswordIfNeeded(payload.password);
      try {
        if (operation.mode !== "disableAccessControl") {
          await changeOnHost();
          await saveOnThisDevice();
        } else {
          const outcome = await operation.disableAccessControl({
            remove: changeOnHost,
            forget: saveOnThisDevice,
          });
          if (outcome.status === "busy") {
            model.finishSubmitError({ message: t("devices.access.changeError") });
            return;
          }
          if (outcome.status === "incomplete") {
            // Forgetting the password reconnects, which drops this form, so say it outside.
            toast.error(extractRpcError(outcome.error, t("errors.unableToSave")).message);
            onCompleted();
            return;
          }
        }
        model.finishSubmitSuccess();
        toast.show(formatSuccessToast(action, disconnectedSessionCount, t), {
          variant: "success",
        });
        onCompleted();
      } catch (error) {
        model.finishSubmitError(extractRpcError(error, t("errors.unableToSave")));
      }
    },
    [client, model, onCompleted, operation, syncProfilePasswordIfNeeded, t, toast],
  );

  const handleSubmit = useCallback(() => {
    const attempt = model.beginSubmit();
    if (!attempt.valid) return;
    void executeMutation(state.step, attempt.payload);
  }, [executeMutation, model, state.step]);

  const handleRequestRemove = useCallback(() => {
    if (state.submitting) return;
    if (!state.isLocalCredential) {
      model.enterRemoveStep();
      return;
    }
    void (async () => {
      const confirmed = await confirmDialog({
        title: t("devices.password.removeTitle"),
        message: t(removeWarningKey(hasAccounts)),
        confirmLabel: t("devices.password.removeAction"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
      if (!confirmed) return;
      model.enterRemoveStep();
      const attempt = model.beginSubmit();
      if (!attempt.valid) return;
      await executeMutation("remove", attempt.payload);
    })();
  }, [executeMutation, hasAccounts, model, state.isLocalCredential, state.submitting, t]);

  const removing = removesPassword(state.step);
  const showCurrentPassword = (state.step === "change" || removing) && !state.isLocalCredential;
  const primaryLabel = resolvePrimaryButtonLabel(state.step, state.submitting, t);

  return (
    <View style={styles.form} testID={`daemon-password-form-${state.step}`}>
      <DaemonPasswordStepBanner serverId={serverId} step={state.step} hasAccounts={hasAccounts} />

      {showCurrentPassword ? (
        <PasswordInputField
          key={`current-${state.step}`}
          label={t("devices.password.fields.current")}
          initialValue={state.currentPassword}
          showPassword={state.showCurrentPassword}
          onChangeText={model.setCurrentPassword}
          onToggleShow={model.toggleShowCurrentPassword}
          onSubmitEditing={removing ? handleSubmit : undefined}
          error={translateFieldError(state.fieldErrors.currentPassword, t)}
          disabled={state.submitting}
          autoFocus
          size={fieldSize}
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
            autoFocus={!showCurrentPassword}
            size={fieldSize}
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
            onSubmitEditing={handleSubmit}
            error={translateFieldError(state.fieldErrors.confirmPassword, t)}
            disabled={state.submitting}
            size={fieldSize}
            returnKeyType="done"
            testID="daemon-password-confirm-input"
          />
        </>
      ) : null}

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
          style={FLEX_ONE_STYLE}
          onPress={state.step === "remove" ? model.backToChangeStep : onCancel}
          disabled={state.submitting}
          testID="daemon-password-cancel-button"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant={removing ? "destructive" : "default"}
          style={FLEX_ONE_STYLE}
          loading={state.submitting}
          disabled={state.submitting}
          onPress={handleSubmit}
          testID="daemon-password-submit-button"
        >
          {primaryLabel}
        </Button>
      </View>

      {state.step === "change" ? (
        <View style={styles.removeSection}>
          <View style={styles.divider} />
          <Button
            variant="ghost"
            onPress={handleRequestRemove}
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

export interface DaemonPasswordSheetProps {
  serverId: string;
  visible: boolean;
  operation: DaemonPasswordOperation;
  onClose: () => void;
}

export function DaemonPasswordSheet({
  serverId,
  visible,
  operation,
  onClose,
}: DaemonPasswordSheetProps) {
  if (!visible) return null;
  return (
    <DaemonPasswordSheetOpen
      key={`${serverId}:${operation.mode}`}
      serverId={serverId}
      operation={operation}
      onClose={onClose}
    />
  );
}

function DaemonPasswordSheetOpen({
  serverId,
  operation,
  onClose,
}: Omit<DaemonPasswordSheetProps, "visible">) {
  const { t } = useTranslation();
  const isLocalCredential = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.localCredentialAuth === true,
  );
  const [model] = useState(() =>
    openDaemonPasswordForm({
      mode: operation.mode,
      isLocalCredential,
    }),
  );
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);

  const handleClose = useCallback(() => {
    if (state.submitting) return;
    onClose();
  }, [onClose, state.submitting]);

  const header = useMemo<SheetHeader>(() => {
    if (state.step === "disableAccessControl") {
      return { title: t("devices.access.disableTitle") };
    }
    if (state.step === "remove") {
      return {
        title: t("devices.password.removeTitle"),
        back: {
          onPress: model.backToChangeStep,
          label: t("common.actions.back"),
        },
      };
    }
    return {
      title:
        state.step === "set" ? t("devices.password.setTitle") : t("devices.password.changeTitle"),
    };
  }, [model.backToChangeStep, state.step, t]);

  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={handleClose}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={440}
      testID="daemon-password-sheet"
    >
      <DaemonPasswordFormContent
        serverId={serverId}
        operation={operation}
        model={model}
        onCancel={handleClose}
        onCompleted={onClose}
      />
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  form: {
    gap: theme.spacing[4],
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[3],
    marginTop: theme.spacing[1],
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
