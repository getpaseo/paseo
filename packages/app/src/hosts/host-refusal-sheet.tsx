import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { usePathname } from "expo-router";
import AlertTriangle from "lucide-react-native/icons/triangle-alert";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import {
  AdaptiveModalSheet,
  SheetHeaderSubtitle,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useIconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { useIsConfirmedNotLocalDaemon } from "@/hooks/use-is-local-daemon";
import {
  describePasswordRejection,
  getHostRefusalActionLabel,
  resolveHostRefusal,
  type HostRefusalAction,
} from "@/hosts/host-refusal";
import { useHostRefusalAction } from "@/hosts/host-refusal-alert";
import { HostRefusalFollowUps } from "@/hosts/host-refusal-body";
import {
  clearHostRefusalFailed,
  clearManualHostRefusalOpen,
  dismissHostRefusalSheet,
  followHostRemovals,
  getActiveRefusalHostServerId,
  openHostRefusalSheet,
  resolveHostRefusalSheetTarget,
  setHostRefusalFailed,
  setHostRefusalSubmitting,
  useHostRefusalSheetStore,
} from "@/hosts/host-refusal-sheet-state";
import {
  getHostRuntimeStore,
  useHostConfirmation,
  useHostMutations,
  useHostRuntimeHelloRejection,
  useHostRuntimeSnapshot,
  useHosts,
} from "@/runtime/host-runtime";
import { leaveRemovedHostSettings } from "@/navigation/settings-navigation";
import { isHostSettingsPathname } from "@/utils/host-routes";
import type { ShortcutKey } from "@/utils/format-shortcut";

const FLEX_ONE_STYLE = { flex: 1 } as const;
const NO_SHORTCUT: ShortcutKey[] = [];
const ThemedAlertTriangle = withUnistyles(AlertTriangle, (theme) => ({
  color: theme.colors.destructive,
}));

function toRefusalSnapshotSummary(snapshot: ReturnType<typeof useHostRuntimeSnapshot>): {
  rejection: DaemonHelloRejection | null;
  episode: number;
  connectionEpoch: number;
  isOnline: boolean;
} {
  return {
    rejection: snapshot?.helloRejection ?? null,
    episode: snapshot?.helloRejectionEpisode ?? 0,
    connectionEpoch: snapshot?.connectionEpoch ?? 0,
    isOnline: snapshot?.connectionStatus === "online",
  };
}

/**
 * Mount once at the app root. Auto-pops for the active host when refused, stays quiet for
 * background hosts, and reopens on explicit user action.
 */
export function HostRefusalSheetHost() {
  const activeScopes = useHostRefusalSheetStore((state) => state.activeScopes);
  const manualOpen = useHostRefusalSheetStore((state) => state.manualOpen);
  const submittingServerId = useHostRefusalSheetStore((state) => state.submittingServerId);
  const failedAction = useHostRefusalSheetStore((state) => state.failedAction);
  const dismissedEpisodes = useHostRefusalSheetStore((state) => state.dismissedEpisodes);
  const { pending: pendingConfirmation } = useHostConfirmation();
  useEffect(() => followHostRemovals(getHostRuntimeStore()), []);

  const activeServerId = getActiveRefusalHostServerId(activeScopes);
  const activeSnapshot = useHostRuntimeSnapshot(activeServerId ?? "");
  const manualSnapshot = useHostRuntimeSnapshot(manualOpen?.serverId ?? "");
  const submittingSnapshot = useHostRuntimeSnapshot(submittingServerId ?? "");
  const failedSnapshot = useHostRuntimeSnapshot(failedAction?.serverId ?? "");

  const target = resolveHostRefusalSheetTarget({
    activeServerId,
    activeSnapshot: toRefusalSnapshotSummary(activeSnapshot),
    manualOpen,
    manualSnapshot: toRefusalSnapshotSummary(manualSnapshot),
    submittingServerId,
    submittingSnapshot: toRefusalSnapshotSummary(submittingSnapshot),
    failedAction,
    failedSnapshot: toRefusalSnapshotSummary(failedSnapshot),
    dismissedEpisodes,
    hasPendingConfirmation: pendingConfirmation !== null,
  });

  if (!target) return null;

  return (
    <HostRefusalSheet
      key={target.serverId}
      serverId={target.serverId}
      rejection={target.rejection}
      episode={target.episode}
      preferPassword={target.preferPassword}
      actionErrorMessage={target.actionErrorMessage}
    />
  );
}

function HostRefusalHeaderButtonView({
  serverId,
  rejection,
}: {
  serverId: string;
  rejection: DaemonHelloRejection;
}) {
  const { t } = useTranslation();
  const glyphSize = useIconButtonChromeGlyphSize("large");
  const hosts = useHosts();
  const hostName = useMemo(
    () => hosts.find((entry) => entry.serverId === serverId)?.label?.trim() || serverId,
    [hosts, serverId],
  );

  const handlePress = useCallback(() => {
    openHostRefusalSheet(serverId);
  }, [serverId]);

  const presentation = resolveHostRefusal({
    rejection,
    hostName,
    t,
    canUpdateApp: getIsElectron(),
    canScanQr: !isWeb,
  });

  return (
    <HeaderToggleButton
      onPress={handlePress}
      tooltipLabel={presentation.shortStatus}
      tooltipKeys={NO_SHORTCUT}
      tooltipSide="bottom"
      accessibilityRole="button"
      accessibilityLabel={presentation.shortStatus}
      testID="workspace-refusal-header-button"
    >
      <ThemedAlertTriangle size={glyphSize} />
    </HeaderToggleButton>
  );
}

/**
 * Single subscription returning the compact warning button when `serverId` has an active hello
 * rejection, or `null` so callers reserve a header/bar slot only when a trigger renders.
 */
export function useHostRefusalHeaderAction(serverId: string) {
  const rejection = useHostRuntimeHelloRejection(serverId);
  return useMemo(
    () =>
      serverId && rejection ? (
        <HostRefusalHeaderButtonView serverId={serverId} rejection={rejection} />
      ) : null,
    [rejection, serverId],
  );
}

/** Compact warning icon button in workspace headers that reopens `HostRefusalSheet`. */
export function HostRefusalHeaderButton({ serverId }: { serverId: string }) {
  return useHostRefusalHeaderAction(serverId);
}

function splitOpenUrlFooterAction(
  presentation: ReturnType<typeof resolveHostRefusal> | null,
  showPasswordForm: boolean,
): {
  footerRetryAction: HostRefusalAction | null;
  followUpPresentation: ReturnType<typeof resolveHostRefusal> | null;
} {
  if (!presentation || showPasswordForm || presentation.primaryAction.kind !== "open_url") {
    return { footerRetryAction: null, followUpPresentation: presentation };
  }
  const footerRetryAction =
    presentation.secondaryActions.find((action) => action.kind === "retry") ?? null;
  if (!footerRetryAction) {
    return { footerRetryAction: null, followUpPresentation: presentation };
  }
  const remaining = presentation.secondaryActions.filter((action) => action !== footerRetryAction);
  return {
    footerRetryAction,
    followUpPresentation: { ...presentation, secondaryActions: remaining },
  };
}

interface HostRefusalSheetProps {
  serverId: string;
  rejection: DaemonHelloRejection | null;
  episode: number;
  preferPassword: boolean;
  actionErrorMessage: string | null;
}

function HostRefusalSheet({
  serverId,
  rejection,
  episode,
  preferPassword,
  actionErrorMessage,
}: HostRefusalSheetProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const hosts = useHosts();
  const { removeHost, submitHostPassword } = useHostMutations();
  const toast = useToast();
  const pathname = usePathname();
  const runRefusalAction = useHostRefusalAction(serverId);
  const hostName = useMemo(
    () => hosts.find((entry) => entry.serverId === serverId)?.label?.trim() || serverId,
    [hosts, serverId],
  );
  const controlSize = isCompact ? "md" : "sm";

  const [retainedRejection, setRetainedRejection] = useState<DaemonHelloRejection | null>(
    rejection,
  );
  if (rejection !== null && rejection !== retainedRejection) {
    setRetainedRejection(rejection);
  }
  const effectiveRejection = rejection ?? retainedRejection;

  const [password, setPassword] = useState("");
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const isBusy = isSubmitting || isRemoving;
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [resetCount, bumpResetCount] = useReducer((count: number) => count + 1, 0);

  // The sheet's own "Enter password" action and `preferPassword` (the same action tapped on an
  // alert) both switch an invite refusal to the password form. The choice belongs to one refusal
  // episode, so a later refusal starts on its own first step.
  const [passwordChosenEpisode, setPasswordChosenEpisode] = useState<number | null>(null);
  const passwordRequested = passwordChosenEpisode === episode || preferPassword;

  const presentation = useMemo(
    () =>
      effectiveRejection
        ? resolveHostRefusal({
            rejection: effectiveRejection,
            hostName,
            t,
            canUpdateApp: getIsElectron(),
            canScanQr: !isWeb,
            passwordRequested,
          })
        : null,
    [effectiveRejection, hostName, passwordRequested, t],
  );
  // The resolver decides which step this refusal is on, so the form and its copy cannot disagree.
  const showPasswordForm = presentation?.primaryAction.kind === "enter_password";

  const header = useMemo<SheetHeader>(
    () => ({
      title: presentation?.title ?? "",
      titleTestID: "host-refusal-sheet-title",
      subtitle: <SheetHeaderSubtitle text={hostName} testID="host-refusal-sheet-host" />,
    }),
    [hostName, presentation?.title],
  );

  const handleDismiss = useCallback(() => {
    if (isBusy) return;
    dismissHostRefusalSheet(serverId, episode);
  }, [episode, isBusy, serverId]);

  const handlePasswordChange = useCallback((value: string) => {
    setPassword(value);
    setErrorMessage(null);
  }, []);

  const handleToggleVisibility = useCallback(() => {
    setIsPasswordVisible((visible) => !visible);
  }, []);

  const handlePasswordSubmit = useCallback(async () => {
    if (isBusy) return;
    if (password.length === 0) {
      setErrorMessage(t("hostRefusal.passwordSheet.requiredError"));
      return;
    }

    setIsSubmitting(true);
    setHostRefusalSubmitting(serverId);
    setErrorMessage(null);
    try {
      const result = await submitHostPassword(serverId, password);
      if (result.status === "online") {
        clearManualHostRefusalOpen(serverId);
        clearHostRefusalFailed(serverId);
        return;
      }
      if (result.status === "rejected") {
        clearHostRefusalFailed(serverId);
        if (useHostRefusalSheetStore.getState().manualOpen?.serverId === serverId) {
          openHostRefusalSheet(serverId, { preferPassword: true });
        }
        if (result.rejection.reason === "incorrect_password") {
          setPassword("");
          bumpResetCount();
        }
        setErrorMessage(describePasswordRejection({ rejection: result.rejection, hostName, t }));
        return;
      }
      const message = result.message || t("pairing.direct.errors.unableToConnect");
      if (effectiveRejection) {
        setHostRefusalFailed({ serverId, message, rejection: effectiveRejection });
      }
      setErrorMessage(message);
    } finally {
      setHostRefusalSubmitting(null);
      setIsSubmitting(false);
    }
  }, [effectiveRejection, hostName, isBusy, password, serverId, submitHostPassword, t]);

  const handleSubmitPress = useCallback(() => {
    void handlePasswordSubmit();
  }, [handlePasswordSubmit]);

  const executeNonPasswordAction = useCallback(
    async (action: HostRefusalAction) => {
      if (isBusy) return;
      if (action.kind === "retry") {
        setIsSubmitting(true);
        setHostRefusalSubmitting(serverId);
        try {
          await getHostRuntimeStore().runProbeCycleNow(serverId, { clearRefusals: true });
          const next = getHostRuntimeStore().getSnapshot(serverId);
          if (next?.connectionStatus === "online") {
            clearManualHostRefusalOpen(serverId);
            clearHostRefusalFailed(serverId);
          } else if (next?.helloRejection) {
            clearHostRefusalFailed(serverId);
          } else {
            const message = next?.lastError?.trim() || t("pairing.direct.errors.unableToConnect");
            if (effectiveRejection) {
              setHostRefusalFailed({
                serverId,
                message,
                rejection: effectiveRejection,
                connectionEpoch: next?.connectionEpoch,
              });
            }
          }
        } finally {
          setHostRefusalSubmitting(null);
          setIsSubmitting(false);
        }
        return;
      }
      if (action.kind === "open_url") {
        // Keep the refusal sheet open so the user can tap Retry after finishing sign-in.
        runRefusalAction(action);
        return;
      }
      dismissHostRefusalSheet(serverId, episode);
      runRefusalAction(action);
    },
    [effectiveRejection, episode, isBusy, runRefusalAction, serverId, t],
  );

  const removeRefusedHost = useCallback(async () => {
    setIsRemoving(true);
    // Keeps the sheet up, with its buttons off, while the host's connection is torn down.
    setHostRefusalSubmitting(serverId);
    try {
      await removeHost(serverId);
      if (isHostSettingsPathname(pathname, serverId)) {
        leaveRemovedHostSettings({ isCompact });
      }
    } catch (error) {
      console.error("[HostRefusalSheet] Failed to remove host", error);
      toast.error(t("settings.host.daemon.remove.errorMessage"));
    } finally {
      setHostRefusalSubmitting(null);
      setIsRemoving(false);
    }
  }, [isCompact, pathname, removeHost, serverId, t, toast]);

  const handleRemoveHost = useCallback(() => {
    void removeRefusedHost();
  }, [removeRefusedHost]);

  const handlePrimaryPress = useCallback(() => {
    if (!presentation) return;
    void executeNonPasswordAction(presentation.primaryAction);
  }, [executeNonPasswordAction, presentation]);

  const { footerRetryAction, followUpPresentation } = useMemo(
    () => splitOpenUrlFooterAction(presentation, showPasswordForm),
    [presentation, showPasswordForm],
  );

  const handleRetryPress = useCallback(() => {
    if (!footerRetryAction) return;
    void executeNonPasswordAction(footerRetryAction);
  }, [executeNonPasswordAction, footerRetryAction]);

  const handleFollowUpPress = useCallback(
    (action: HostRefusalAction) => {
      if (action.kind === "enter_password") {
        setPasswordChosenEpisode(episode);
        return;
      }
      void executeNonPasswordAction(action);
    },
    [episode, executeNonPasswordAction],
  );

  const primaryButtonLabel = useMemo(() => {
    if (isSubmitting) return t("hostRefusal.passwordSheet.connecting");
    if (showPasswordForm) return t("hostRefusal.passwordSheet.connect");
    return presentation ? getHostRefusalActionLabel(presentation.primaryAction, t) : "";
  }, [isSubmitting, presentation, showPasswordForm, t]);

  const footer = useMemo(
    () => (
      <HostRefusalFooter
        controlSize={controlSize}
        hasFooterRetry={footerRetryAction !== null}
        isBusy={isBusy}
        showPasswordForm={showPasswordForm}
        primaryButtonLabel={primaryButtonLabel}
        onDismiss={handleDismiss}
        onRetry={handleRetryPress}
        onPrimary={showPasswordForm ? handleSubmitPress : handlePrimaryPress}
      />
    ),
    [
      controlSize,
      footerRetryAction,
      handleDismiss,
      handlePrimaryPress,
      handleRetryPress,
      handleSubmitPress,
      isBusy,
      primaryButtonLabel,
      showPasswordForm,
    ],
  );

  if (!effectiveRejection || !presentation) return null;

  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={handleDismiss}
      footer={footer}
      testID="host-refusal-sheet"
    >
      <View style={styles.content}>
        {presentation.description ? (
          <Text
            dataDetectorType="none"
            style={styles.description}
            testID="host-refusal-sheet-description"
          >
            {presentation.description}
          </Text>
        ) : null}

        {presentation.hostMessage ? (
          <View style={styles.hostMessageCard}>
            <Text
              dataDetectorType="none"
              style={styles.hostMessage}
              testID="host-refusal-sheet-host-message"
            >
              {presentation.hostMessage}
            </Text>
          </View>
        ) : null}

        {showPasswordForm ? (
          <HostRefusalPasswordField
            serverId={serverId}
            controlSize={controlSize}
            resetCount={resetCount}
            errorMessage={errorMessage ?? actionErrorMessage}
            isPasswordVisible={isPasswordVisible}
            isSubmitting={isBusy}
            onChangeText={handlePasswordChange}
            onToggleVisibility={handleToggleVisibility}
            onSubmit={handleSubmitPress}
          />
        ) : null}

        {!showPasswordForm && actionErrorMessage ? (
          <InlineAlert
            size="sm"
            variant="error"
            title={actionErrorMessage}
            testID="host-refusal-sheet-error"
          />
        ) : null}

        {showPasswordForm || !followUpPresentation ? null : (
          <HostRefusalFollowUps
            presentation={followUpPresentation}
            size={controlSize}
            disabled={isBusy}
            onAction={handleFollowUpPress}
            testIDPrefix="host-refusal-sheet"
          />
        )}

        <HostRefusalRemoveHost
          serverId={serverId}
          hostName={hostName}
          controlSize={controlSize}
          disabled={isBusy}
          onRemove={handleRemoveHost}
        />
      </View>
    </AdaptiveModalSheet>
  );
}

function HostRefusalFooter({
  controlSize,
  hasFooterRetry,
  isBusy,
  showPasswordForm,
  primaryButtonLabel,
  onDismiss,
  onRetry,
  onPrimary,
}: {
  controlSize: "sm" | "md";
  hasFooterRetry: boolean;
  isBusy: boolean;
  showPasswordForm: boolean;
  primaryButtonLabel: string;
  onDismiss: () => void;
  onRetry: () => void;
  onPrimary: () => void;
}) {
  const { t } = useTranslation();

  return (
    <View style={styles.footer}>
      <Button
        style={FLEX_ONE_STYLE}
        variant="secondary"
        size={controlSize}
        onPress={hasFooterRetry ? onRetry : onDismiss}
        disabled={isBusy}
        testID={hasFooterRetry ? "host-refusal-sheet-retry" : "host-refusal-sheet-dismiss"}
      >
        {hasFooterRetry ? t("common.actions.retry") : t("common.actions.dismiss")}
      </Button>
      <Button
        style={FLEX_ONE_STYLE}
        variant="default"
        size={controlSize}
        onPress={onPrimary}
        disabled={isBusy}
        testID={
          showPasswordForm ? "host-refusal-sheet-submit" : "host-refusal-sheet-primary-action"
        }
      >
        {primaryButtonLabel}
      </Button>
    </View>
  );
}

/** Forgets this host after a confirmation. Never offered for this machine's own daemon. */
function HostRefusalRemoveHost({
  serverId,
  hostName,
  controlSize,
  disabled,
  onRemove,
}: {
  serverId: string;
  hostName: string;
  controlSize: "sm" | "md";
  disabled: boolean;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const canRemove = useIsConfirmedNotLocalDaemon(serverId);
  const [isConfirming, setIsConfirming] = useState(false);

  const header = useMemo<SheetHeader>(
    () => ({ title: t("settings.host.daemon.remove.title") }),
    [t],
  );
  const handleOpenConfirm = useCallback(() => setIsConfirming(true), []);
  const handleCancel = useCallback(() => setIsConfirming(false), []);
  const handleConfirm = useCallback(() => {
    setIsConfirming(false);
    onRemove();
  }, [onRemove]);

  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        <Button
          style={FLEX_ONE_STYLE}
          variant="secondary"
          size={controlSize}
          onPress={handleCancel}
          testID="host-refusal-remove-cancel"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          style={FLEX_ONE_STYLE}
          variant="destructive"
          size={controlSize}
          onPress={handleConfirm}
          testID="host-refusal-remove-confirm"
        >
          {t("settings.host.connections.removeAction")}
        </Button>
      </View>
    ),
    [controlSize, handleCancel, handleConfirm, t],
  );

  if (!canRemove) return null;

  return (
    <>
      <Button
        variant="outline"
        size={controlSize}
        onPress={handleOpenConfirm}
        disabled={disabled}
        testID="host-refusal-sheet-remove-host"
      >
        {t("settings.host.daemon.remove.title")}
      </Button>
      {isConfirming ? (
        <AdaptiveModalSheet
          header={header}
          visible
          onClose={handleCancel}
          footer={footer}
          testID="host-refusal-remove-confirm-sheet"
        >
          <Text style={styles.description}>
            {t("settings.host.daemon.remove.confirmMessage", { name: hostName })}
          </Text>
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}

function HostRefusalPasswordField({
  serverId,
  controlSize,
  resetCount,
  errorMessage,
  isPasswordVisible,
  isSubmitting,
  onChangeText,
  onToggleVisibility,
  onSubmit,
}: {
  serverId: string;
  controlSize: "sm" | "md";
  resetCount: number;
  errorMessage: string | null;
  isPasswordVisible: boolean;
  isSubmitting: boolean;
  onChangeText: (value: string) => void;
  onToggleVisibility: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();

  return (
    <Field
      label={t("hostRefusal.passwordSheet.label")}
      error={errorMessage}
      testID="host-password-field"
    >
      <FormTextInput
        testID="host-password-input"
        nativeID="host-password-input"
        size={controlSize}
        resetKey={`host-password-${serverId}-${resetCount}`}
        initialValue=""
        accessibilityLabel={t("hostRefusal.passwordSheet.label")}
        placeholder={t("hostRefusal.passwordSheet.placeholder")}
        onChangeText={onChangeText}
        autoFocus
        secureTextEntry
        revealable
        revealed={isPasswordVisible}
        onRevealedChange={onToggleVisibility}
        revealAccessibilityLabel={t("pairing.direct.passwordVisibility.show")}
        hideAccessibilityLabel={t("pairing.direct.passwordVisibility.hide")}
        revealTestID="host-password-visibility-toggle"
        autoCapitalize="none"
        autoCorrect={false}
        editable={!isSubmitting}
        invalid={errorMessage !== null}
        returnKeyType="done"
        onSubmitEditing={onSubmit}
      />
    </Field>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: {
    gap: theme.spacing[4],
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.45),
  },
  hostMessageCard: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[3],
  },
  hostMessage: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.45),
  },
  footer: {
    flex: 1,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
}));
