import { useCallback, useMemo, useReducer, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { usePathname, useRouter } from "expo-router";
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
import { iconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isWeb } from "@/constants/platform";
import {
  describePasswordRejection,
  getHostRefusalActionLabel,
  resolveHostRefusal,
  type HostRefusalAction,
} from "@/hosts/host-refusal";
import { useHostRefusalAction } from "@/hosts/host-refusal-alert";
import { HostRefusalFollowUps } from "@/hosts/host-refusal-body";
import { RemoveHostSheet } from "@/hosts/remove-host-sheet";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import {
  clearHostRefusalFailed,
  clearManualHostRefusalOpen,
  dismissHostRefusalSheet,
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
import type { ShortcutKey } from "@/utils/format-shortcut";
import { buildClientHostSettingsRoute, buildSettingsSectionRoute } from "@/utils/host-routes";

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

/** Compact warning icon button in workspace headers that reopens `HostRefusalSheet`. */
export function HostRefusalHeaderButton({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const rejection = useHostRuntimeHelloRejection(serverId);
  const hosts = useHosts();
  const hostName = useMemo(
    () => hosts.find((entry) => entry.serverId === serverId)?.label?.trim() || serverId,
    [hosts, serverId],
  );

  const handlePress = useCallback(() => {
    if (serverId) openHostRefusalSheet(serverId);
  }, [serverId]);

  if (!serverId || !rejection) return null;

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
      <ThemedAlertTriangle size={iconButtonChromeGlyphSize("large")} />
    </HeaderToggleButton>
  );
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
  const { submitHostPassword } = useHostMutations();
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
    if (isSubmitting) return;
    dismissHostRefusalSheet(serverId, episode);
  }, [episode, isSubmitting, serverId]);

  const handlePasswordChange = useCallback((value: string) => {
    setPassword(value);
    setErrorMessage(null);
  }, []);

  const handleToggleVisibility = useCallback(() => {
    setIsPasswordVisible((visible) => !visible);
  }, []);

  const handlePasswordSubmit = useCallback(async () => {
    if (isSubmitting) return;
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
  }, [effectiveRejection, hostName, isSubmitting, password, serverId, submitHostPassword, t]);

  const handleSubmitPress = useCallback(() => {
    void handlePasswordSubmit();
  }, [handlePasswordSubmit]);

  const executeNonPasswordAction = useCallback(
    async (action: HostRefusalAction) => {
      if (isSubmitting) return;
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
    [effectiveRejection, episode, isSubmitting, runRefusalAction, serverId, t],
  );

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
        isSubmitting={isSubmitting}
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
      isSubmitting,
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
            isSubmitting={isSubmitting}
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
            disabled={isSubmitting}
            onAction={handleFollowUpPress}
            testIDPrefix="host-refusal-sheet"
          />
        )}

        <RefusalRemoveHost
          serverId={serverId}
          rejection={effectiveRejection}
          size={controlSize}
          disabled={isSubmitting}
        />
      </View>
    </AdaptiveModalSheet>
  );
}

const REMOVABLE_REFUSALS: ReadonlySet<string> = new Set([
  "account_revoked",
  "credential_revoked",
  "auth_required",
]);

/** Lets the user drop a host that no longer admits this device. */
function RefusalRemoveHost({
  serverId,
  rejection,
  size,
  disabled,
}: {
  serverId: string;
  rejection: DaemonHelloRejection;
  size: "sm" | "md";
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const host = useHosts().find((entry) => entry.serverId === serverId);
  // The desktop's own daemon is not a saved connection to throw away. A refused host has sent no
  // `serverInfo`, so the desktop's own record says which one it is.
  const localServerId = useLocalDaemonServerId();
  const [isConfirming, setIsConfirming] = useState(false);
  const handlePress = useCallback(() => setIsConfirming(true), []);
  const handleClose = useCallback(() => setIsConfirming(false), []);
  const router = useRouter();
  const pathname = usePathname();
  const handleRemoved = useCallback(() => {
    // The removed host's own settings page has nothing left to show.
    if (pathname !== buildClientHostSettingsRoute(serverId)) return;
    router.replace(buildSettingsSectionRoute("hosts"));
  }, [pathname, router, serverId]);

  if (!host || serverId === localServerId || !REMOVABLE_REFUSALS.has(rejection.reason)) return null;

  return (
    <>
      <Button
        variant="ghost"
        size={size}
        textStyle={styles.destructiveText}
        onPress={handlePress}
        disabled={disabled}
        testID="host-refusal-sheet-remove-host"
      >
        {t("settings.host.daemon.remove.title")}
      </Button>
      {isConfirming ? (
        <RemoveHostSheet
          host={host}
          isLocalDaemon={false}
          onClose={handleClose}
          onRemoved={handleRemoved}
        />
      ) : null}
    </>
  );
}

function HostRefusalFooter({
  controlSize,
  hasFooterRetry,
  isSubmitting,
  showPasswordForm,
  primaryButtonLabel,
  onDismiss,
  onRetry,
  onPrimary,
}: {
  controlSize: "sm" | "md";
  hasFooterRetry: boolean;
  isSubmitting: boolean;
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
        disabled={isSubmitting}
        testID={hasFooterRetry ? "host-refusal-sheet-retry" : "host-refusal-sheet-dismiss"}
      >
        {hasFooterRetry ? t("common.actions.retry") : t("common.actions.dismiss")}
      </Button>
      <Button
        style={FLEX_ONE_STYLE}
        variant="default"
        size={controlSize}
        onPress={onPrimary}
        disabled={isSubmitting}
        testID={
          showPasswordForm ? "host-refusal-sheet-submit" : "host-refusal-sheet-primary-action"
        }
      >
        {primaryButtonLabel}
      </Button>
    </View>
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
  destructiveText: {
    color: theme.colors.destructive,
  },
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
