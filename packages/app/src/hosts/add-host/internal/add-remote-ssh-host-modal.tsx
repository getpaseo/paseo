import { PressHighlight } from "@/components/ui/press-highlight";
import { useCallback, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Text,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Eye, EyeOff, Terminal } from "lucide-react-native";
import { parseSshTransportUri, type SshTransportTarget } from "@getpaseo/protocol/ssh-transport";
import type { HostProfile } from "@/types/host-connection";
import { useHostMutations, useHosts } from "@/runtime/host-runtime";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import {
  CONTROL_HEIGHTS,
  createControlGeometry,
  resolveControlInteractionStyles,
} from "@/components/ui/control-geometry";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { DaemonConnectionTestError } from "@/utils/test-daemon-connection";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { inspectSshHostKey, isSshTunnelAvailable, trustSshHostKey } from "@/ssh/remote-ssh";
import { SshIdentityFileUnsupportedError, SshUsernameRequiredError } from "@/ssh/tunnel";
import { RemoteSshDeviceKey } from "./remote-ssh-device-key";
import {
  isUntrustedHostKey,
  RemoteSshHostKeyAlert,
  type UntrustedHostKey,
} from "./remote-ssh-host-key-alert";

const FLEX_ONE_STYLE = { flex: 1 } as const;
const ThemedTerminal = withUnistyles(Terminal);
const ThemedEye = withUnistyles(Eye, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedEyeOff = withUnistyles(EyeOff, (theme) => ({ color: theme.colors.foregroundMuted }));

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);
  return {
    helper: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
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
    // Boxed adornment next to the field: same height and radius as the field
    // chrome, and the shared interaction phases.
    iconButton: {
      minHeight: CONTROL_HEIGHTS.md,
      width: CONTROL_HEIGHTS.md,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.surface2,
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
    actions: {
      flexDirection: "row",
      gap: theme.spacing[3],
      marginTop: theme.spacing[2],
    },
  };
});

/*
 * On the desktop, OpenSSH on this machine checks the host key and logs in. Elsewhere the app is
 * the SSH client: it shows the device's key to add to the host, and asks before trusting a host
 * key it has not seen, the way ssh asks on a first connection.
 */
const usesDeviceTunnel = isSshTunnelAvailable();

type SubmitState =
  | { kind: "editing"; fieldError: string; connectError: string }
  | { kind: "busy" }
  | { kind: "confirmingHostKey"; target: SshTransportTarget; hostKey: UntrustedHostKey };

type SubmitAction =
  | { type: "reset" }
  | { type: "targetEdited" }
  | { type: "start" }
  | { type: "fieldError"; message: string }
  | { type: "connectError"; message: string }
  | { type: "confirmHostKey"; target: SshTransportTarget; hostKey: UntrustedHostKey };

const EDITING: SubmitState = { kind: "editing", fieldError: "", connectError: "" };

function submitReducer(state: SubmitState, action: SubmitAction): SubmitState {
  switch (action.type) {
    case "reset":
      return EDITING;
    case "targetEdited":
      // A host key was shown for the host typed before; it says nothing about a new one.
      return state.kind === "confirmingHostKey" ? EDITING : state;
    case "start":
      return { kind: "busy" };
    case "fieldError":
      return { kind: "editing", fieldError: action.message, connectError: "" };
    case "connectError":
      return { kind: "editing", fieldError: "", connectError: action.message };
    case "confirmHostKey":
      return { kind: "confirmingHostKey", target: action.target, hostKey: action.hostKey };
  }
}

function sameSshTarget(left: SshTransportTarget, right: SshTransportTarget): boolean {
  return (
    left.host === right.host &&
    left.sshPort === right.sshPort &&
    left.daemonPort === right.daemonPort
  );
}

function formatSshHost(target: SshTransportTarget): string {
  return target.sshPort === undefined ? target.host : `${target.host}:${target.sshPort}`;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function submitLabelKey(submit: SubmitState) {
  if (submit.kind === "busy") return "pairing.remoteSsh.actions.connecting";
  if (submit.kind !== "confirmingHostKey") return "pairing.remoteSsh.actions.connect";
  return submit.hostKey.status.kind === "changed"
    ? "pairing.remoteSsh.actions.replaceKeyAndConnect"
    : "pairing.remoteSsh.actions.trustAndConnect";
}

export interface AddRemoteSshHostModalProps {
  visible: boolean;
  onClose: () => void;
  onCancel?: () => void;
  onSaved?: (result: {
    profile: HostProfile;
    serverId: string;
    hostname: string | null;
    isNewHost: boolean;
  }) => void;
}

export function AddRemoteSshHostModal({
  visible,
  onClose,
  onCancel,
  onSaved,
}: AddRemoteSshHostModalProps) {
  const { t } = useTranslation();
  const hosts = useHosts();
  const { probeAndUpsertRemoteSshConnection } = useHostMutations();
  const targetRef = useRef("");
  const passwordRef = useRef("");
  const inputRef = useRef<EditingTextInputHandle>(null);
  const passwordInputRef = useRef<EditingTextInputHandle>(null);
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const [submit, dispatch] = useReducer(submitReducer, EDITING);
  const isSaving = submit.kind === "busy";
  const header = useMemo<SheetHeader>(() => ({ title: t("pairing.remoteSsh.title") }), [t]);

  const clear = useCallback(() => {
    targetRef.current = "";
    passwordRef.current = "";
    inputRef.current?.replaceText("");
    passwordInputRef.current?.replaceText("");
    setIsPasswordVisible(false);
    dispatch({ type: "reset" });
  }, []);

  const handleClose = useCallback(() => {
    if (isSaving) return;
    clear();
    onClose();
  }, [clear, isSaving, onClose]);

  const handleCancel = useCallback(() => {
    if (isSaving) return;
    clear();
    (onCancel ?? onClose)();
  }, [clear, isSaving, onCancel, onClose]);

  /** Trusts the host key the user confirmed, or checks the host's key; false while one awaits a look. */
  const settleHostKey = useCallback(
    async (target: SshTransportTarget): Promise<boolean> => {
      if (submit.kind === "confirmingHostKey" && sameSshTarget(submit.target, target)) {
        await trustSshHostKey(target, submit.hostKey);
        return true;
      }
      const inspection = await inspectSshHostKey(target);
      if (!isUntrustedHostKey(inspection)) return true;
      dispatch({ type: "confirmHostKey", target, hostKey: inspection });
      return false;
    },
    [submit],
  );

  const handleSave = useCallback(async () => {
    if (isSaving) return;
    const rawTarget = targetRef.current.trim();
    if (!rawTarget) {
      dispatch({ type: "fieldError", message: t("pairing.remoteSsh.errors.targetRequired") });
      return;
    }

    let target: ReturnType<typeof parseSshTransportUri>;
    try {
      target = parseSshTransportUri(rawTarget);
    } catch {
      dispatch({ type: "fieldError", message: t("pairing.remoteSsh.errors.invalidTarget") });
      return;
    }

    dispatch({ type: "start" });
    if (usesDeviceTunnel) {
      try {
        if (!(await settleHostKey(target))) return;
      } catch (error) {
        if (error instanceof SshUsernameRequiredError) {
          dispatch({ type: "fieldError", message: t("pairing.remoteSsh.errors.usernameRequired") });
          return;
        }
        if (error instanceof SshIdentityFileUnsupportedError) {
          dispatch({
            type: "fieldError",
            message: t("pairing.remoteSsh.errors.identityFileUnsupported"),
          });
          return;
        }
        const detail = errorDetail(error);
        dispatch({
          type: "connectError",
          message: t("pairing.remoteSsh.errors.hostKeyCheckFailed", { detail }),
        });
        return;
      }
    }

    let result: Awaited<ReturnType<typeof probeAndUpsertRemoteSshConnection>>;
    try {
      result = await probeAndUpsertRemoteSshConnection({
        ...target,
        password: passwordRef.current === "" ? undefined : passwordRef.current,
      });
    } catch (error) {
      if (!(error instanceof DaemonConnectionTestError)) {
        dispatch({ type: "fieldError", message: t("common.errors.unableToSave") });
        return;
      }
      const message = t("pairing.remoteSsh.errors.failedToConnect", { detail: error.message });
      dispatch({ type: usesDeviceTunnel ? "connectError" : "fieldError", message });
      return;
    }

    clear();
    onSaved?.({
      ...result,
      isNewHost: !hosts.some((profile) => profile.serverId === result.serverId),
    });
    onClose();
  }, [
    clear,
    hosts,
    isSaving,
    onClose,
    onSaved,
    probeAndUpsertRemoteSshConnection,
    settleHostKey,
    t,
  ]);
  const handleTargetChange = useCallback((value: string) => {
    targetRef.current = value;
    dispatch({ type: "targetEdited" });
  }, []);
  const handlePasswordChange = useCallback((value: string) => {
    passwordRef.current = value;
  }, []);
  const handleTogglePasswordVisibility = useCallback(() => {
    setIsPasswordVisible((currentlyVisible) => !currentlyVisible);
  }, []);
  const iconButtonStyle = useCallback(
    (
      state: PressableStateCallbackType & { hovered?: boolean; focused?: boolean },
    ): StyleProp<ViewStyle> => [
      styles.iconButton,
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
          disabled: isSaving,
        },
      ),
    ],
    [isSaving],
  );
  const handleSubmit = useCallback(() => void handleSave(), [handleSave]);

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={handleClose}
      testID="add-remote-ssh-host-modal"
    >
      <Text style={styles.helper}>{t("pairing.remoteSsh.helper")}</Text>
      <Field
        label={t("pairing.remoteSsh.fields.target")}
        error={submit.kind === "editing" ? submit.fieldError : ""}
        testID="remote-ssh-target"
      >
        <FormTextInput
          ref={inputRef}
          testID="remote-ssh-target-input"
          accessibilityLabel={t("pairing.remoteSsh.fields.target")}
          initialValue=""
          onChangeText={handleTargetChange}
          placeholder="ssh://user@host"
          autoCapitalize="none"
          autoCorrect={false}
          editable={!isSaving}
          returnKeyType="done"
          onSubmitEditing={handleSubmit}
        />
      </Field>
      <Field label={t("pairing.remoteSsh.fields.password")} testID="remote-ssh-password">
        <View style={styles.passwordRow}>
          <View style={styles.passwordInputWrap}>
            <FormTextInput
              ref={passwordInputRef}
              testID="remote-ssh-password-input"
              accessibilityLabel={t("pairing.remoteSsh.fields.password")}
              initialValue=""
              onChangeText={handlePasswordChange}
              placeholder={t("pairing.remoteSsh.fields.optional")}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry={!isPasswordVisible}
              editable={!isSaving}
              returnKeyType="done"
              onSubmitEditing={handleSubmit}
            />
          </View>
          <PressHighlight
            style={iconButtonStyle}
            onPress={handleTogglePasswordVisibility}
            disabled={isSaving}
            accessibilityRole="button"
            accessibilityLabel={
              isPasswordVisible
                ? t("pairing.remoteSsh.passwordVisibility.hide")
                : t("pairing.remoteSsh.passwordVisibility.show")
            }
            testID="remote-ssh-password-visibility-toggle"
          >
            {isPasswordVisible ? <ThemedEyeOff size={18} /> : <ThemedEye size={18} />}
          </PressHighlight>
        </View>
      </Field>
      {usesDeviceTunnel ? <RemoteSshDeviceKey /> : null}
      {submit.kind === "confirmingHostKey" ? (
        <RemoteSshHostKeyAlert host={formatSshHost(submit.target)} hostKey={submit.hostKey} />
      ) : null}
      {submit.kind === "editing" && submit.connectError ? (
        <Alert
          variant="error"
          description={submit.connectError}
          testID="remote-ssh-connect-error"
        />
      ) : null}
      <View style={styles.actions}>
        <Button
          style={FLEX_ONE_STYLE}
          variant="secondary"
          onPress={handleCancel}
          disabled={isSaving}
        >
          {t("pairing.remoteSsh.actions.cancel")}
        </Button>
        <Button
          style={FLEX_ONE_STYLE}
          onPress={handleSubmit}
          disabled={isSaving}
          leftIcon={ThemedTerminal}
          testID="remote-ssh-submit"
        >
          {t(submitLabelKey(submit))}
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}
