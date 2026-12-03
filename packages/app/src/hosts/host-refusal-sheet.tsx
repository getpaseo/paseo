import { useCallback, useMemo, useReducer, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Text,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { AlertTriangle, Eye, EyeOff } from "lucide-react-native";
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
import {
  CONTROL_HEIGHTS,
  createControlGeometry,
  resolveControlInteractionStyles,
} from "@/components/ui/control-geometry";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { iconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isWeb } from "@/constants/platform";
import {
  getHostRefusalActionLabel,
  isPasswordRefusal,
  resolveHostRefusal,
  type HostRefusalAction,
} from "@/hosts/host-refusal";
import { useHostRefusalAction } from "@/hosts/host-refusal-alert";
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

const FLEX_ONE_STYLE = { flex: 1 } as const;
const NO_SHORTCUT: ShortcutKey[] = [];
const ThemedEye = withUnistyles(Eye, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedEyeOff = withUnistyles(EyeOff, (theme) => ({ color: theme.colors.foregroundMuted }));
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

interface HostRefusalSheetProps {
  serverId: string;
  rejection: DaemonHelloRejection | null;
  episode: number;
  actionErrorMessage: string | null;
}

function HostRefusalSheet({
  serverId,
  rejection,
  episode,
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

  const presentation = useMemo(
    () =>
      effectiveRejection
        ? resolveHostRefusal({
            rejection: effectiveRejection,
            hostName,
            t,
            canUpdateApp: getIsElectron(),
            canScanQr: !isWeb,
          })
        : null,
    [effectiveRejection, hostName, t],
  );

  const showPasswordForm = effectiveRejection !== null && isPasswordRefusal(effectiveRejection);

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
          openHostRefusalSheet(serverId);
        }
        if (result.rejection.reason === "incorrect_password") {
          setPassword("");
          bumpResetCount();
          setErrorMessage(t("hostRefusal.incorrectPassword.title"));
          return;
        }
        setErrorMessage(null);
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
  }, [effectiveRejection, isSubmitting, password, serverId, submitHostPassword, t]);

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
      dismissHostRefusalSheet(serverId, episode);
      runRefusalAction(action);
    },
    [effectiveRejection, episode, isSubmitting, runRefusalAction, serverId, t],
  );

  const handlePrimaryPress = useCallback(() => {
    if (!presentation) return;
    void executeNonPasswordAction(presentation.primaryAction);
  }, [executeNonPasswordAction, presentation]);

  const handleSecondaryPress = useCallback(() => {
    if (!presentation?.secondaryAction) return;
    void executeNonPasswordAction(presentation.secondaryAction);
  }, [executeNonPasswordAction, presentation]);

  const primaryButtonLabel = useMemo(() => {
    if (isSubmitting) return t("hostRefusal.passwordSheet.connecting");
    if (showPasswordForm) return t("hostRefusal.passwordSheet.connect");
    return presentation ? getHostRefusalActionLabel(presentation.primaryAction, t) : "";
  }, [isSubmitting, presentation, showPasswordForm, t]);

  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        <Button
          style={FLEX_ONE_STYLE}
          variant="secondary"
          size={controlSize}
          onPress={handleDismiss}
          disabled={isSubmitting}
          testID="host-refusal-sheet-dismiss"
        >
          {t("common.actions.dismiss")}
        </Button>
        <Button
          style={FLEX_ONE_STYLE}
          variant="default"
          size={controlSize}
          onPress={showPasswordForm ? handleSubmitPress : handlePrimaryPress}
          disabled={isSubmitting}
          testID={
            showPasswordForm ? "host-refusal-sheet-submit" : "host-refusal-sheet-primary-action"
          }
        >
          {primaryButtonLabel}
        </Button>
      </View>
    ),
    [
      controlSize,
      handleDismiss,
      handlePrimaryPress,
      handleSubmitPress,
      isSubmitting,
      primaryButtonLabel,
      showPasswordForm,
      t,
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

        {!showPasswordForm && presentation.secondaryAction ? (
          <Button
            variant="outline"
            size={controlSize}
            onPress={handleSecondaryPress}
            disabled={isSubmitting}
            testID="host-refusal-sheet-secondary-action"
          >
            {getHostRefusalActionLabel(presentation.secondaryAction, t)}
          </Button>
        ) : null}
      </View>
    </AdaptiveModalSheet>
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

  const iconButtonStyle = useCallback(
    (
      state: PressableStateCallbackType & { hovered?: boolean; focused?: boolean },
    ): StyleProp<ViewStyle> => [
      styles.iconButton,
      controlSize === "sm" ? styles.iconButtonSm : styles.iconButtonMd,
      resolveControlInteractionStyles(
        {
          controlRest: styles.controlRest,
          controlHover: styles.controlHover,
          controlActive: styles.controlActive,
          controlDisabled: styles.controlDisabled,
        },
        {
          hovered: state.hovered,
          pressed: state.pressed,
          focused: state.focused,
          disabled: isSubmitting,
        },
      ),
    ],
    [controlSize, isSubmitting],
  );

  return (
    <Field
      label={t("hostRefusal.passwordSheet.label")}
      error={errorMessage}
      testID="host-password-field"
    >
      <View style={styles.passwordRow}>
        <View style={styles.passwordInputWrap}>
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
            secureTextEntry={!isPasswordVisible}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!isSubmitting}
            invalid={errorMessage !== null}
            returnKeyType="done"
            onSubmitEditing={onSubmit}
          />
        </View>
        <PressHighlight
          style={iconButtonStyle}
          onPress={onToggleVisibility}
          disabled={isSubmitting}
          accessibilityRole="button"
          accessibilityLabel={
            isPasswordVisible
              ? t("pairing.direct.passwordVisibility.hide")
              : t("pairing.direct.passwordVisibility.show")
          }
          testID="host-password-visibility-toggle"
        >
          {isPasswordVisible ? <ThemedEyeOff size={18} /> : <ThemedEye size={18} />}
        </PressHighlight>
      </View>
    </Field>
  );
}

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);
  return {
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
    passwordRow: {
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "stretch",
      width: "100%",
      gap: theme.spacing[2],
    },
    passwordInputWrap: {
      flex: 1,
      minWidth: 0,
    },
    iconButton: {
      alignItems: "center",
      justifyContent: "center",
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.surface2,
    },
    iconButtonSm: {
      minHeight: CONTROL_HEIGHTS.sm,
      width: CONTROL_HEIGHTS.sm,
    },
    iconButtonMd: {
      minHeight: CONTROL_HEIGHTS.md,
      width: CONTROL_HEIGHTS.md,
    },
    controlRest: {
      ...geometry.controlRest,
    },
    controlHover: {
      ...geometry.controlHover,
    },
    controlActive: {
      ...geometry.controlActive,
    },
    controlDisabled: {
      ...geometry.controlDisabled,
    },
    footer: {
      flex: 1,
      flexDirection: "row",
      gap: theme.spacing[3],
    },
  };
});
