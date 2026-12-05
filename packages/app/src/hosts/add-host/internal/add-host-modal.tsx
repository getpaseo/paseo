import { useCheckboxSpaceKey } from "@/components/ui/checkbox";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Alert,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type TextInputSelectionChangeEventData,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { Check, Eye, EyeOff, Form, Link, Link2 } from "lucide-react-native";
import type { HostProfile } from "@/types/host-connection";
import { useHosts, useHostMutations } from "@/runtime/host-runtime";
import { buildConnectionFailureCopy } from "@/components/connection-failure-copy";
import {
  AdaptiveModalSheet,
  AdaptiveTextInput,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { getIsElectron, isWeb } from "@/constants/platform";
import {
  isPasswordRefusal,
  resolveHostRefusal,
  type HostRefusalPresentation,
} from "@/hosts/host-refusal";
import { HostRefusalInlineAlert } from "@/hosts/host-refusal-body";
import { useHardwareKeyboardPresent } from "@/keyboard/availability";
import { getConnectionHelloRejection } from "@/utils/test-daemon-connection";
import {
  canSwitchToForm,
  commitHost,
  editForm,
  editHost,
  editPort,
  editPromptPassword,
  editUri,
  openDirectConnection,
  pasteDirectConnection,
  promptForPassword,
  resolveConnection,
  switchMode,
  uriHostLabel,
  type DirectConnectionForm,
  type DirectConnectionInput,
  type DirectConnectionMode,
  type DirectConnectionUri,
  type ResolvedDirectConnection,
  type TextSelection,
} from "./direct-connection";

const FLEX_ONE_STYLE = { flex: 1 } as const;
// The sheet's default first stop (65%) cuts off Password on phones about 690dp tall or shorter.
// 80% fits the whole form above Cancel and Connect down to 640dp.
const SNAP_POINTS = ["80%", "92%"];

interface DirectConnectionLabels {
  hostRequired: string;
  invalidPort: string;
  invalidConnection: string;
  failedToConnect: (endpoint: string) => string;
  noAdditionalDetails: (detail: string) => string;
  timedOut: string;
  refused: string;
  hostNotFound: string;
  hostUnreachable: string;
  tlsError: string;
  unableToConnect: string;
}

const styles = StyleSheet.create((theme) => ({
  modeBody: {
    gap: theme.spacing[4],
  },
  field: {
    gap: theme.spacing[2],
  },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  input: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    color: theme.colors.foreground,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  portRow: {
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  hostField: {
    flex: 1,
    minWidth: 0,
  },
  portField: {
    width: 112,
  },
  passwordRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  passwordInput: {
    flex: 1,
    minWidth: 0,
  },
  iconButton: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  checkboxChecked: {
    backgroundColor: theme.colors.accent,
    borderColor: theme.colors.accent,
  },
  footer: {
    flex: 1,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  error: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
  },
}));

export interface AddHostModalProps {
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

export function AddHostModal({ visible, onClose, onCancel, onSaved }: AddHostModalProps) {
  return (
    <AddHostModalContent
      key={String(visible)}
      visible={visible}
      onClose={onClose}
      onCancel={onCancel}
      onSaved={onSaved}
    />
  );
}

function AddHostModalContent({ visible, onClose, onCancel, onSaved }: AddHostModalProps) {
  const { t } = useTranslation();
  const daemons = useHosts();
  const { probeAndUpsertDirectConnection, beginLinkPairing } = useHostMutations();
  const [linkPairing] = useState(() => beginLinkPairing());
  const isMobile = useIsCompactFormFactor();
  const keyboardPresent = useHardwareKeyboardPresent();

  const [input, setInput] = useState<DirectConnectionInput>(openDirectConnection);
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [refusalPresentation, setRefusalPresentation] = useState<HostRefusalPresentation | null>(
    null,
  );
  // Switching modes mounts the other mode's fields. They take focus when the user was typing
  // or has a keyboard, so a phone's keyboard stays up instead of closing on the switch.
  const [focusModeBody, setFocusModeBody] = useState(false);
  const fieldFocused = useRef(false);
  // URI mode keeps the Form body's height, so Cancel and Connect stay where they are.
  const [formBodyHeight, setFormBodyHeight] = useState<number | null>(null);

  const connectIcon = useMemo(() => <ThemedLink2 size={16} />, []);
  const directConnectionLabels = useMemo<DirectConnectionLabels>(
    () => ({
      hostRequired: t("pairing.direct.errors.hostRequired"),
      invalidPort: t("pairing.direct.errors.invalidPort"),
      invalidConnection: t("pairing.direct.errors.invalidConnection"),
      failedToConnect: (endpoint) => t("pairing.direct.errors.failedToConnect", { endpoint }),
      noAdditionalDetails: (detail) => t("pairing.direct.errors.noAdditionalDetails", { detail }),
      timedOut: t("pairing.direct.errors.timedOut"),
      refused: t("pairing.direct.errors.refused"),
      hostNotFound: t("pairing.direct.errors.hostNotFound"),
      hostUnreachable: t("pairing.direct.errors.hostUnreachable"),
      tlsError: t("pairing.direct.errors.tlsError"),
      unableToConnect: t("pairing.direct.errors.unableToConnect"),
    }),
    [t],
  );
  const header = useMemo<SheetHeader>(() => ({ title: t("pairing.direct.title") }), [t]);

  const formAvailable = canSwitchToForm(input);
  const modeOptions = useMemo<SegmentedControlOption<DirectConnectionMode>[]>(
    () => [
      {
        value: "form",
        label: t("pairing.direct.modes.form"),
        icon: ({ color, size }) => <Form color={color} size={size} />,
        testID: "direct-mode-form",
        disabled: !formAvailable,
        ...(formAvailable ? {} : { tooltip: t("pairing.direct.modes.uriOnlyLink") }),
      },
      {
        value: "uri",
        label: t("pairing.direct.modes.uri"),
        icon: ({ color, size }) => <Link color={color} size={size} />,
        testID: "direct-mode-uri",
      },
    ],
    [formAvailable, t],
  );

  // Each open mounts a fresh form (see AddHostModal), so closing needs no reset.
  const handleClose = useCallback(() => {
    if (isSaving) return;
    onClose();
  }, [isSaving, onClose]);

  const handleCancel = useCallback(() => {
    if (isSaving) return;
    (onCancel ?? onClose)();
  }, [isSaving, onCancel, onClose]);

  const commitInput = useCallback(
    (next: DirectConnectionInput) => {
      if (next.mode !== input.mode) {
        setFocusModeBody(keyboardPresent || fieldFocused.current);
        setErrorMessage("");
        setRefusalPresentation(null);
      }
      setInput(next);
    },
    [input.mode, keyboardPresent],
  );

  const connect = useCallback(
    async (connection: ResolvedDirectConnection) => {
      if (connection.kind === "relay") {
        const result = await linkPairing.submit(connection.link, connection.password);
        return result.status === "cancelled" ? null : result;
      }
      return probeAndUpsertDirectConnection({
        endpoint: connection.endpoint,
        useTls: connection.useTls,
        ...(connection.password ? { password: connection.password } : {}),
      });
    },
    [linkPairing, probeAndUpsertDirectConnection],
  );

  const describeFailure = useCallback(
    (connection: ResolvedDirectConnection, error: unknown) => {
      if (connection.kind === "relay") {
        return error instanceof Error ? error.message : directConnectionLabels.invalidConnection;
      }
      const {
        title,
        detail,
        raw: rawDetail,
      } = buildConnectionFailureCopy({
        endpoint: connection.uri,
        error,
        labels: directConnectionLabels,
      });
      if (rawDetail && detail && rawDetail !== detail) {
        return `${title}\n${detail}\n${t("pairing.direct.errors.details", { detail: rawDetail })}`;
      }
      return detail ? `${title}\n${detail}` : title;
    },
    [directConnectionLabels, t],
  );

  const handleSave = useCallback(async () => {
    if (isSaving) return;

    let connection: ResolvedDirectConnection;
    try {
      connection = resolveConnection(input, directConnectionLabels);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : directConnectionLabels.invalidConnection,
      );
      return;
    }

    try {
      setIsSaving(true);
      setErrorMessage("");
      setRefusalPresentation(null);
      const result = await connect(connection);
      if (!result) return;
      const { profile, serverId, hostname } = result;
      const isNewHost = !daemons.some((daemon) => daemon.serverId === serverId);
      onSaved?.({ profile, serverId, hostname, isNewHost });
      handleClose();
    } catch (error) {
      const rejection = getConnectionHelloRejection(error);
      if (rejection) {
        const targetHostName =
          connection.kind === "relay"
            ? (uriHostLabel(connection.link) ?? "host")
            : connection.endpoint;
        setRefusalPresentation(
          resolveHostRefusal({
            rejection,
            hostName: targetHostName,
            t,
            canUpdateApp: getIsElectron(),
            canScanQr: !isWeb,
          }),
        );
        // URI mode has no Password field, so a password refusal asks for it here.
        if (input.mode === "uri" && isPasswordRefusal(rejection)) {
          setInput((current) => promptForPassword(current));
        }
        return;
      }
      const message = describeFailure(connection, error);
      setErrorMessage(message);
      if (connection.kind === "direct" && !isMobile) {
        Alert.alert(t("pairing.direct.errors.failedTitle"), message);
      }
    } finally {
      setIsSaving(false);
    }
  }, [
    connect,
    daemons,
    describeFailure,
    directConnectionLabels,
    handleClose,
    input,
    isMobile,
    isSaving,
    onSaved,
    t,
  ]);

  const handleSubmit = useCallback(() => {
    void handleSave();
  }, [handleSave]);

  const handleModeChange = useCallback(
    (mode: DirectConnectionMode) => commitInput(switchMode(input, mode)),
    [commitInput, input],
  );

  const handleFieldFocus = useCallback(() => {
    fieldFocused.current = true;
  }, []);

  const handleFieldBlur = useCallback(() => {
    fieldFocused.current = false;
  }, []);

  const handleFormBodyLayout = useCallback((event: LayoutChangeEvent) => {
    setFormBodyHeight(event.nativeEvent.layout.height);
  }, []);

  const uriBodyStyle = useMemo(
    () => [styles.modeBody, formBodyHeight === null ? null : { minHeight: formBodyHeight }],
    [formBodyHeight],
  );

  const fieldEvents = useMemo<FieldEvents>(
    () => ({
      autoFocus: focusModeBody,
      onFocus: handleFieldFocus,
      onBlur: handleFieldBlur,
      onSubmit: handleSubmit,
    }),
    [focusModeBody, handleFieldBlur, handleFieldFocus, handleSubmit],
  );

  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        <Button
          style={FLEX_ONE_STYLE}
          variant="secondary"
          onPress={handleCancel}
          disabled={isSaving}
        >
          {t("pairing.direct.actions.cancel")}
        </Button>
        <Button
          style={FLEX_ONE_STYLE}
          variant="default"
          onPress={handleSubmit}
          disabled={isSaving}
          leftIcon={connectIcon}
          testID="direct-host-submit"
        >
          {isSaving ? t("pairing.direct.actions.connecting") : t("pairing.direct.actions.connect")}
        </Button>
      </View>
    ),
    [connectIcon, handleCancel, handleSubmit, isSaving, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={handleClose}
      footer={footer}
      snapPoints={SNAP_POINTS}
      testID="add-host-modal"
    >
      <SegmentedControl
        options={modeOptions}
        value={input.mode}
        onValueChange={handleModeChange}
        fill
        testID="direct-mode"
      />

      {input.mode === "form" ? (
        <View key="form" style={styles.modeBody} onLayout={handleFormBodyLayout}>
          <DirectFormFields
            input={input}
            isSaving={isSaving}
            fieldEvents={fieldEvents}
            onChange={commitInput}
          />
        </View>
      ) : (
        <View key="uri" style={uriBodyStyle}>
          <DirectUriFields
            input={input}
            isSaving={isSaving}
            fieldEvents={fieldEvents}
            onChange={commitInput}
          />
        </View>
      )}

      {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}
      {refusalPresentation ? (
        <HostRefusalInlineAlert presentation={refusalPresentation} testID="direct-host-refusal" />
      ) : null}
    </AdaptiveModalSheet>
  );
}

interface FieldEvents {
  /** Whether the mode's first field takes focus when it mounts. */
  autoFocus: boolean;
  onFocus: () => void;
  onBlur: () => void;
  onSubmit: () => void;
}

function syncTextField(
  inputRef: React.RefObject<EditingTextInputHandle | null>,
  selectionRef: React.RefObject<TextSelection | null> | null,
  currentValue: string,
  nextValue: string,
  options: { collapseSelectionToEnd: boolean; forceReplace: boolean },
) {
  if (!options.forceReplace && nextValue === currentValue) return;
  const endSelection = { start: nextValue.length, end: nextValue.length };
  inputRef.current?.replaceText(
    nextValue,
    options.collapseSelectionToEnd ? endSelection : undefined,
  );
  if (selectionRef) selectionRef.current = endSelection;
}

function DirectFormFields({
  input,
  isSaving,
  fieldEvents,
  onChange,
}: {
  input: DirectConnectionForm;
  isSaving: boolean;
  fieldEvents: FieldEvents;
  onChange: (next: DirectConnectionInput) => void;
}) {
  const { t } = useTranslation();
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const hostInputRef = useRef<EditingTextInputHandle | null>(null);
  const portInputRef = useRef<EditingTextInputHandle | null>(null);
  const passwordInputRef = useRef<EditingTextInputHandle | null>(null);
  const sslToggleRef = useRef<View | null>(null);
  const hostSelectionRef = useRef<TextSelection | null>(null);
  const portSelectionRef = useRef<TextSelection | null>(null);
  const suppressedPasteRef = useRef<{ field: "host" | "port"; text: string } | null>(null);
  const hostFieldStyle = useMemo(() => [styles.field, styles.hostField], []);
  const portFieldStyle = useMemo(() => [styles.field, styles.portField], []);
  const passwordInputStyle = useMemo(() => [styles.input, styles.passwordInput], []);
  const checkboxStyle = useMemo(
    () => [styles.checkbox, input.useTls ? styles.checkboxChecked : null],
    [input.useTls],
  );
  const useTlsAccessibilityState = useMemo(
    () => ({ checked: input.useTls, disabled: isSaving }),
    [isSaving, input.useTls],
  );

  const syncFormInputs = useCallback(
    (
      previous: DirectConnectionForm,
      next: DirectConnectionForm,
      source:
        | { kind: "paste"; field: "host" | "port" }
        | { kind: "change"; field: "host" | "port" | "password"; rawText: string }
        | { kind: "sync" },
    ) => {
      syncTextField(
        hostInputRef,
        hostSelectionRef,
        source.kind === "change" && source.field === "host" ? source.rawText : previous.host,
        next.host,
        {
          collapseSelectionToEnd: source.kind !== "sync" && source.field === "host",
          forceReplace: source.kind === "paste" && source.field === "host",
        },
      );
      syncTextField(
        portInputRef,
        portSelectionRef,
        source.kind === "change" && source.field === "port" ? source.rawText : previous.port,
        next.port,
        {
          collapseSelectionToEnd: source.kind !== "sync" && source.field === "port",
          forceReplace: source.kind === "paste" && source.field === "port",
        },
      );
      syncTextField(
        passwordInputRef,
        null,
        source.kind === "change" && source.field === "password"
          ? source.rawText
          : previous.password,
        next.password,
        { collapseSelectionToEnd: false, forceReplace: false },
      );
    },
    [],
  );

  const handleNativePaste = useEffectEvent(
    (field: "host" | "port", inputEl: HTMLInputElement, event: ClipboardEvent) => {
      if (isSaving) return;
      const pastedText = event.clipboardData?.getData("text/plain");
      if (!pastedText) return;

      const value = inputEl.value;
      const selectionStart = inputEl.selectionStart ?? value.length;
      const selectionEnd = inputEl.selectionEnd ?? value.length;
      const replacesWholeField = selectionStart === 0 && selectionEnd === value.length;

      if (!replacesWholeField) {
        // Record the resulting single-line input value so the immediately following onChangeText
        // treats a partial/mid-field paste as a literal edit rather than smart-filling the form.
        const singleLinePaste = pastedText.replace(/[\r\n]/g, "");
        suppressedPasteRef.current = {
          field,
          text: value.slice(0, selectionStart) + singleLinePaste + value.slice(selectionEnd),
        };
        return;
      }

      const next = pasteDirectConnection(input, pastedText);
      if (!next) return;

      event.preventDefault();
      if (next.mode === "form") {
        syncFormInputs(input, next, { kind: "paste", field });
      }
      onChange(next);
    },
  );

  useEffect(() => {
    if (!isWeb) return;
    const entries: Array<{ field: "host" | "port"; handle: EditingTextInputHandle | null }> = [
      { field: "host", handle: hostInputRef.current },
      { field: "port", handle: portInputRef.current },
    ];
    const cleanups: Array<() => void> = [];
    for (const { field, handle } of entries) {
      const nativeEl = handle?.getNativeRef();
      if (!(nativeEl instanceof HTMLInputElement)) continue;
      const listener = (event: ClipboardEvent) => handleNativePaste(field, nativeEl, event);
      nativeEl.addEventListener("paste", listener);
      cleanups.push(() => nativeEl.removeEventListener("paste", listener));
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, []);

  const handleHostSelectionChange = useCallback(
    (event: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
      hostSelectionRef.current = event.nativeEvent.selection;
    },
    [],
  );
  const handlePortSelectionChange = useCallback(
    (event: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
      portSelectionRef.current = event.nativeEvent.selection;
    },
    [],
  );

  const handleHostBlur = useCallback(
    (event: unknown) => {
      fieldEvents.onBlur();
      // Clicking Use SSL on web blurs Host before onPress fires. Defer committing to the checkbox
      // handler so blur's scheme inference cannot flip Use SSL right before the click toggles it.
      if (isWeb && sslToggleRef.current instanceof Node) {
        const relatedTarget =
          (event as { relatedTarget?: unknown; nativeEvent?: { relatedTarget?: unknown } } | null)
            ?.relatedTarget ??
          (event as { nativeEvent?: { relatedTarget?: unknown } } | null)?.nativeEvent
            ?.relatedTarget;
        if (relatedTarget instanceof Node && sslToggleRef.current.contains(relatedTarget)) {
          return;
        }
      }
      const next = commitHost(input);
      if (next === input) return;
      if (next.mode === "form") {
        syncFormInputs(input, next, { kind: "sync" });
      }
      onChange(next);
    },
    [fieldEvents, input, onChange, syncFormInputs],
  );

  const handleHostChange = useCallback(
    (host: string) => {
      const suppressed = suppressedPasteRef.current;
      suppressedPasteRef.current = null;
      const allowSmartPaste = !(suppressed?.field === "host" && suppressed.text === host);
      const next = editHost(input, host, {
        allowSmartPaste,
        selection: hostSelectionRef.current,
      });
      if (next.mode === "form") {
        syncFormInputs(input, next, { kind: "change", field: "host", rawText: host });
      }
      onChange(next);
    },
    [input, onChange, syncFormInputs],
  );
  const handlePortChange = useCallback(
    (port: string) => {
      const suppressed = suppressedPasteRef.current;
      suppressedPasteRef.current = null;
      const allowSmartPaste = !(suppressed?.field === "port" && suppressed.text === port);
      const next = editPort(input, port, {
        allowSmartPaste,
        selection: portSelectionRef.current,
      });
      if (next.mode === "form") {
        syncFormInputs(input, next, { kind: "change", field: "port", rawText: port });
      }
      onChange(next);
    },
    [input, onChange, syncFormInputs],
  );
  const handlePasswordChange = useCallback(
    (password: string) => {
      const next = editForm(input, { password });
      if (next.mode === "form") {
        syncFormInputs(input, next, { kind: "change", field: "password", rawText: password });
      }
      onChange(next);
    },
    [input, onChange, syncFormInputs],
  );
  const handleToggleUseTls = useCallback(() => {
    if (isSaving) return;
    const next = editForm(input, { useTls: !input.useTls });
    if (next.mode === "form") {
      syncFormInputs(input, next, { kind: "sync" });
    }
    onChange(next);
  }, [input, isSaving, onChange, syncFormInputs]);
  const tlsCheckboxKeyProps = useCheckboxSpaceKey(handleToggleUseTls, isSaving);
  const handleTogglePasswordVisibility = useCallback(() => {
    setIsPasswordVisible((current) => !current);
  }, []);

  const PasswordIcon = isPasswordVisible ? ThemedEyeOff : ThemedEye;

  return (
    <>
      <View style={styles.portRow}>
        <View style={hostFieldStyle}>
          <Text style={styles.label}>{t("pairing.direct.fields.host")}</Text>
          <AdaptiveTextInput
            ref={hostInputRef}
            testID="direct-host-input"
            nativeID="direct-host-input"
            accessibilityLabel={t("pairing.direct.fields.host")}
            initialValue={input.host}
            onChangeText={handleHostChange}
            onSelectionChange={handleHostSelectionChange}
            onFocus={fieldEvents.onFocus}
            onBlur={handleHostBlur}
            autoFocus={fieldEvents.autoFocus}
            placeholder="localhost"
            style={styles.input}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            editable={!isSaving}
            returnKeyType="next"
          />
        </View>
        <View style={portFieldStyle}>
          <Text style={styles.label}>{t("pairing.direct.fields.port")}</Text>
          <AdaptiveTextInput
            ref={portInputRef}
            testID="direct-port-input"
            nativeID="direct-port-input"
            accessibilityLabel={t("pairing.direct.fields.port")}
            initialValue={input.port}
            onChangeText={handlePortChange}
            onSelectionChange={handlePortSelectionChange}
            onFocus={fieldEvents.onFocus}
            onBlur={fieldEvents.onBlur}
            placeholder="6767"
            style={styles.input}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="number-pad"
            editable={!isSaving}
            returnKeyType="done"
            onSubmitEditing={fieldEvents.onSubmit}
          />
        </View>
      </View>

      <PressHighlight
        ref={sslToggleRef}
        style={styles.checkboxRow}
        onPress={handleToggleUseTls}
        disabled={isSaving}
        accessibilityRole="checkbox"
        accessibilityLabel={t("pairing.direct.fields.useSsl")}
        accessibilityState={useTlsAccessibilityState}
        aria-checked={input.useTls}
        testID="direct-ssl-toggle"
        {...tlsCheckboxKeyProps}
      >
        <View style={checkboxStyle}>
          {input.useTls ? (
            <View testID="direct-ssl-toggle-checked">
              <ThemedCheck size={14} />
            </View>
          ) : null}
        </View>
        <Text style={styles.label}>{t("pairing.direct.fields.useSsl")}</Text>
      </PressHighlight>

      <View style={styles.field}>
        <Text style={styles.label}>{t("pairing.direct.fields.password")}</Text>
        <View style={styles.passwordRow}>
          <AdaptiveTextInput
            ref={passwordInputRef}
            testID="direct-password-input"
            nativeID="direct-password-input"
            accessibilityLabel={t("pairing.direct.fields.password")}
            initialValue={input.password}
            onChangeText={handlePasswordChange}
            onFocus={fieldEvents.onFocus}
            onBlur={fieldEvents.onBlur}
            placeholder={t("pairing.direct.fields.optional")}
            style={passwordInputStyle}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry={!isPasswordVisible}
            editable={!isSaving}
            returnKeyType="done"
            onSubmitEditing={fieldEvents.onSubmit}
          />
          <PressHighlight
            style={styles.iconButton}
            onPress={handleTogglePasswordVisibility}
            disabled={isSaving}
            accessibilityRole="button"
            accessibilityLabel={
              isPasswordVisible
                ? t("pairing.direct.passwordVisibility.hide")
                : t("pairing.direct.passwordVisibility.show")
            }
            testID="direct-password-visibility-toggle"
          >
            <PasswordIcon size={18} />
          </PressHighlight>
        </View>
      </View>
    </>
  );
}

function DirectUriFields({
  input,
  isSaving,
  fieldEvents,
  onChange,
}: {
  input: DirectConnectionUri;
  isSaving: boolean;
  fieldEvents: FieldEvents;
  onChange: (next: DirectConnectionInput) => void;
}) {
  const { t } = useTranslation();
  const handleUriChange = useCallback(
    (uri: string) => onChange(editUri(input, uri)),
    [input, onChange],
  );
  const handlePromptPasswordChange = useCallback(
    (password: string) => onChange(editPromptPassword(input, password)),
    [input, onChange],
  );

  return (
    <>
      <View style={styles.field}>
        <Text style={styles.label}>{t("pairing.direct.fields.connectionUri")}</Text>
        <AdaptiveTextInput
          testID="direct-host-uri-input"
          nativeID="direct-host-uri-input"
          accessibilityLabel={t("pairing.direct.fields.connectionUri")}
          initialValue={input.uri}
          onChangeText={handleUriChange}
          onFocus={fieldEvents.onFocus}
          onBlur={fieldEvents.onBlur}
          autoFocus={fieldEvents.autoFocus}
          placeholder="tcp://localhost:6767?ssl=true"
          style={styles.input}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          editable={!isSaving}
          returnKeyType="done"
          onSubmitEditing={fieldEvents.onSubmit}
        />
      </View>

      {input.prompt ? (
        <View style={styles.field}>
          <Text style={styles.label}>
            {t("pairing.hostPassword.title", { host: input.prompt.host })}
          </Text>
          <AdaptiveTextInput
            testID="direct-uri-password-input"
            accessibilityLabel={t("pairing.hostPassword.label")}
            placeholder={t("pairing.hostPassword.label")}
            initialValue={input.prompt.password}
            onChangeText={handlePromptPasswordChange}
            onFocus={fieldEvents.onFocus}
            onBlur={fieldEvents.onBlur}
            autoFocus
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            editable={!isSaving}
            returnKeyType="done"
            onSubmitEditing={fieldEvents.onSubmit}
            style={styles.input}
          />
        </View>
      ) : null}
    </>
  );
}

const ThemedLink2 = withUnistyles(Link2, (theme) => ({ color: theme.colors.accentForeground }));

const ThemedCheck = withUnistyles(Check, (theme) => ({ color: theme.colors.accentForeground }));

const ThemedEye = withUnistyles(Eye, (theme) => ({ color: theme.colors.foregroundMuted }));

const ThemedEyeOff = withUnistyles(EyeOff, (theme) => ({ color: theme.colors.foregroundMuted }));
