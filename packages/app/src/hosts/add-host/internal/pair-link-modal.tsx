import { useCallback, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import Link from "lucide-react-native/icons/link";
import type { HostProfile } from "@/types/host-connection";
import { useHosts, useHostMutations, type PairingResume } from "@/runtime/host-runtime";
import { describeWrongHostLink, linkHostName, savedHostName } from "./direct-connection";
import type { PairingHostScope } from "./model";
import { isImportableConnectionLink } from "@/components/direct-connection-host";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { getIsElectron, isWeb } from "@/constants/platform";
import { resolveHostRefusal } from "@/hosts/host-refusal";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { HostRefusalInlineAlert } from "@/hosts/host-refusal-body";
import { PairingTargetTracker } from "@/components/pair-link-credentials";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import type { EditingTextInputHandle } from "@/components/ui/text-input";

const FLEX_ONE_STYLE = { flex: 1 } as const;

const styles = StyleSheet.create((theme) => ({
  helper: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[3],
    marginTop: theme.spacing[2],
  },
}));

export interface PairLinkModalProps {
  visible: boolean;
  /** Starts from a link that already reached the app, and what its host answered. */
  resume?: PairingResume;
  /** Restricts a fresh pairing to one host. A resumed one already carries its own. */
  scope?: PairingHostScope;
  onClose: () => void;
  onCancel?: () => void;
  onSaved?: (result: {
    profile: HostProfile;
    serverId: string;
    hostname: string | null;
    isNewHost: boolean;
  }) => void;
}

export function PairLinkModal({
  visible,
  resume,
  scope,
  onClose,
  onCancel,
  onSaved,
}: PairLinkModalProps) {
  return (
    <PairLinkModalContent
      key={`${visible}:${resume?.link ?? ""}`}
      visible={visible}
      resume={resume}
      scope={scope}
      onClose={onClose}
      onCancel={onCancel}
      onSaved={onSaved}
    />
  );
}

function PairLinkModalContent({
  visible,
  resume,
  scope,
  onClose,
  onCancel,
  onSaved,
}: PairLinkModalProps) {
  const { t } = useTranslation();
  const daemons = useHosts();
  const { beginLinkPairing } = useHostMutations();
  const [pairing] = useState(() => resume?.pairing ?? beginLinkPairing(scope));
  const initialUrl = resume?.link;
  const failure = resume?.failure;
  const { expectedServerId } = pairing;
  const isMobile = useIsCompactFormFactor();

  const offerUrlRef = useRef(initialUrl ?? "");
  const targetTracker = useRef(new PairingTargetTracker(initialUrl));
  const inputRef = useRef<EditingTextInputHandle>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState(
    failure?.status === "failed" ? failure.message : "",
  );
  const [rejection, setRejection] = useState<DaemonHelloRejection | null>(
    failure && failure.status !== "failed" ? failure.helloRejection : null,
  );
  // The link the host answered. Its refusal or password prompt goes when an edit changes the target.
  const [answeredLink, setAnsweredLink] = useState(initialUrl ?? "");
  const [password, setPassword] = useState("");
  const [needsPassword, setNeedsPassword] = useState(failure?.status === "password_required");
  const [passwordResetKey, resetPasswordInput] = useReducer((key: number) => key + 1, 0);

  const clearInput = useCallback(() => {
    offerUrlRef.current = "";
    targetTracker.current = new PairingTargetTracker();
    inputRef.current?.replaceText("");
    setPassword("");
    setNeedsPassword(false);
    setRejection(null);
    resetPasswordInput();
  }, []);

  const pairIcon = useMemo(() => <ThemedLink size={16} />, []);

  const handleClose = useCallback(() => {
    if (isSaving) return;
    clearInput();
    setErrorMessage("");
    onClose();
  }, [isSaving, clearInput, onClose]);

  const handleCancel = useCallback(() => {
    if (isSaving) return;
    clearInput();
    setErrorMessage("");
    (onCancel ?? onClose)();
  }, [isSaving, clearInput, onCancel, onClose]);

  const hostName = useCallback(
    (link: string) =>
      expectedServerId ? savedHostName(expectedServerId, daemons) : linkHostName(link, daemons, t),
    [daemons, expectedServerId, t],
  );
  const refusalPresentation = useMemo(
    () =>
      rejection
        ? resolveHostRefusal({
            rejection,
            hostName: hostName(answeredLink),
            t,
            canUpdateApp: getIsElectron(),
            canScanQr: !isWeb,
          })
        : null,
    [answeredLink, hostName, rejection, t],
  );

  const handleSave = useCallback(
    async (input?: string) => {
      if (isSaving) return;
      const raw = (input ?? offerUrlRef.current).trim();
      if (!raw) {
        setErrorMessage(t("pairing.link.errors.required"));
        return;
      }
      if (!isImportableConnectionLink(raw)) {
        setErrorMessage(t("pairing.link.errors.missingOffer"));
        return;
      }

      try {
        setIsSaving(true);
        setErrorMessage("");
        setRejection(null);
        const result = await pairing.submit(raw, password || undefined);
        if (result.status === "cancelled") return;
        if (result.status === "password_required" || result.status === "refused") {
          setAnsweredLink(raw);
          setRejection(result.helloRejection);
          setNeedsPassword(result.status === "password_required");
          return;
        }
        if (result.status === "wrong_host") {
          setErrorMessage(describeWrongHostLink({ ...result, hosts: daemons, t }));
          return;
        }
        const { profile, serverId, hostname } = result;
        const isNewHost = !daemons.some((daemon) => daemon.serverId === serverId);
        onSaved?.({ profile, serverId, hostname, isNewHost });
        handleClose();
      } catch (error) {
        const message =
          error instanceof Error ? error.message : t("pairing.link.errors.unableToPair");
        setErrorMessage(message);
        if (!isMobile) {
          Alert.alert(t("pairing.link.alert.failedTitle"), message);
        }
      } finally {
        setIsSaving(false);
      }
    },
    [daemons, handleClose, isMobile, isSaving, onSaved, password, t, pairing],
  );

  const handleChangeOfferUrl = useCallback((next: string) => {
    if (targetTracker.current.changeUrl(next)) {
      setPassword("");
      setNeedsPassword(false);
      resetPasswordInput();
      setErrorMessage("");
      setRejection(null);
    }
    offerUrlRef.current = next;
  }, []);

  const handleSavePress = useCallback(() => {
    void handleSave();
  }, [handleSave]);

  const header = useMemo<SheetHeader>(() => ({ title: t("pairing.link.title") }), [t]);

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={handleClose}
      testID="pair-link-modal"
    >
      <Text style={styles.helper}>{t("pairing.link.helper")}</Text>

      <Field label={t("pairing.link.label")} error={errorMessage || null}>
        <FormTextInput
          ref={inputRef}
          initialValue={initialUrl}
          testID="pair-link-input"
          nativeID="pair-link-input"
          accessibilityLabel={t("pairing.link.label")}
          onChangeText={handleChangeOfferUrl}
          placeholder="https://app.paseo.sh/#offer=..."
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          invalid={errorMessage.length > 0}
        />
      </Field>
      {refusalPresentation ? (
        <HostRefusalInlineAlert presentation={refusalPresentation} testID="pair-link-refusal" />
      ) : null}

      {needsPassword ? (
        <Field label={t("pairing.hostPassword.title", { host: hostName(answeredLink) })}>
          <FormTextInput
            testID="pair-link-password-input"
            resetKey={`pair-link-password-${passwordResetKey}`}
            accessibilityLabel={t("pairing.hostPassword.label")}
            placeholder={t("pairing.hostPassword.label")}
            onChangeText={setPassword}
            autoFocus
            secureTextEntry
            revealable
            revealAccessibilityLabel={t("pairing.direct.passwordVisibility.show")}
            hideAccessibilityLabel={t("pairing.direct.passwordVisibility.hide")}
          />
        </Field>
      ) : null}

      <View style={styles.actions}>
        <Button
          style={FLEX_ONE_STYLE}
          variant="secondary"
          onPress={handleCancel}
          disabled={isSaving}
          testID="pair-link-cancel"
          accessibilityRole="button"
          accessibilityLabel={t("pairing.link.actions.cancel")}
        >
          {t("pairing.link.actions.cancel")}
        </Button>
        <Button
          style={FLEX_ONE_STYLE}
          variant="default"
          onPress={handleSavePress}
          disabled={isSaving}
          testID="pair-link-submit"
          accessibilityRole="button"
          accessibilityLabel={t("pairing.link.actions.pair")}
          leftIcon={pairIcon}
        >
          {isSaving ? t("pairing.link.actions.pairing") : t("pairing.link.actions.pair")}
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}

const ThemedLink = withUnistyles(Link, (theme) => ({ color: theme.colors.accentForeground }));
