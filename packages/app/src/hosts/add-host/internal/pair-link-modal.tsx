import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import Link from "lucide-react-native/icons/link";
import type { HostProfile } from "@/types/host-connection";
import {
  useHosts,
  useHostMutations,
  type PairingOutcome,
  type PasswordRequiredPairing,
} from "@/runtime/host-runtime";
import type { AddHostSession, OpenedLinkPairing } from "./model";
import { resolveFriendlyHostName } from "./direct-connection";
import { isImportableConnectionLink } from "@/components/direct-connection-host";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { getIsElectron, isWeb } from "@/constants/platform";
import { resolveHostRefusal, type HostRefusalPresentation } from "@/hosts/host-refusal";
import { HostRefusalInlineAlert } from "@/hosts/host-refusal-body";
import { PairingTargetTracker } from "@/components/pair-link-credentials";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { useStableEvent } from "@/hooks/use-stable-event";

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
  /** Continues a confirmed pairing whose host asked for a password. */
  passwordRequired?: PasswordRequiredPairing;
  /** Shows the attempt an opened link already has under way. */
  opened?: OpenedLinkPairing;
  onClose: () => void;
  onCancel?: () => void;
  onSaved?: (result: {
    profile: HostProfile;
    serverId: string;
    hostname: string | null;
    isNewHost: boolean;
  }) => void;
  /** The QR scan's password sheet has none yet, so nothing can end its attempt. */
  attempt?: AddHostSession["attempt"];
}

const attemptOutsideASession: AddHostSession["attempt"] = (run) =>
  run(new AbortController().signal);

export function PairLinkModal(props: PairLinkModalProps) {
  return (
    <PairLinkModalContent
      key={`${props.visible}:${props.passwordRequired?.link ?? ""}`}
      {...props}
    />
  );
}

function PairLinkModalContent({
  visible,
  passwordRequired,
  opened,
  onClose,
  onCancel,
  onSaved,
  attempt = attemptOutsideASession,
}: PairLinkModalProps) {
  const { t } = useTranslation();
  const daemons = useHosts();
  const { beginLinkPairing } = useHostMutations();
  const continued = opened ?? passwordRequired;
  const [pairing] = useState(() => continued?.pairing ?? beginLinkPairing());
  const initialUrl = continued?.link;
  const isMobile = useIsCompactFormFactor();

  const offerUrlRef = useRef(initialUrl ?? "");
  const targetTracker = useRef(new PairingTargetTracker(initialUrl));
  const inputRef = useRef<EditingTextInputHandle>(null);
  const [isSaving, setIsSaving] = useState(opened !== undefined);
  const [errorMessage, setErrorMessage] = useState("");
  const [refusalPresentation, setRefusalPresentation] = useState<HostRefusalPresentation | null>(
    null,
  );
  const [password, setPassword] = useState("");
  const [needsPassword, setNeedsPassword] = useState(passwordRequired !== undefined);
  const [passwordResetKey, resetPasswordInput] = useReducer((key: number) => key + 1, 0);

  const clearInput = useCallback(() => {
    offerUrlRef.current = "";
    targetTracker.current = new PairingTargetTracker();
    inputRef.current?.replaceText("");
    setPassword("");
    setNeedsPassword(false);
    setRefusalPresentation(null);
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
    (link: string) => resolveFriendlyHostName(link, daemons) ?? t("pairing.unknownHost"),
    [daemons, t],
  );

  const showOutcome = useStableEvent((link: string, outcome: PairingOutcome) => {
    switch (outcome.status) {
      case "cancelled":
        return;
      case "connected": {
        const { profile, serverId, hostname } = outcome;
        const isNewHost = !daemons.some((daemon) => daemon.serverId === serverId);
        onSaved?.({ profile, serverId, hostname, isNewHost });
        onClose();
        return;
      }
      case "password_required":
      case "refused": {
        const presentation = resolveHostRefusal({
          rejection: outcome.rejection,
          hostName: hostName(link),
          t,
          canUpdateApp: getIsElectron(),
          canScanQr: !isWeb,
        });
        setRefusalPresentation(presentation);
        setNeedsPassword(outcome.status === "password_required");
        return;
      }
      case "failed": {
        const message =
          outcome.error instanceof Error
            ? outcome.error.message
            : t("pairing.link.errors.unableToPair");
        setErrorMessage(message);
        if (!isMobile) {
          Alert.alert(t("pairing.link.alert.failedTitle"), message);
        }
        return;
      }
      default:
        outcome satisfies never;
    }
  });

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
        setRefusalPresentation(null);
        showOutcome(
          raw,
          await attempt((signal) => pairing.submit(raw, password || undefined, signal)),
        );
      } finally {
        setIsSaving(false);
      }
    },
    [attempt, isSaving, password, showOutcome, t, pairing],
  );

  useEffect(() => {
    void opened?.outcome.then((outcome) => {
      setIsSaving(false);
      // Declining the host an opened link named leaves nothing to show.
      if (outcome.status === "cancelled") return onClose();
      return showOutcome(opened.link, outcome);
    });
  }, [opened, onClose, showOutcome]);

  const handleChangeOfferUrl = useCallback((next: string) => {
    if (targetTracker.current.changeUrl(next)) {
      setPassword("");
      setNeedsPassword(false);
      resetPasswordInput();
      setErrorMessage("");
      setRefusalPresentation(null);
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

      <Field label={t("pairing.link.label")} error={errorMessage || null} testID="pair-link-field">
        <FormTextInput
          ref={inputRef}
          initialValue={initialUrl}
          testID="pair-link-input"
          nativeID="pair-link-input"
          accessibilityLabel={t("pairing.link.label")}
          onChangeText={handleChangeOfferUrl}
          placeholder="https://app.paseo.sh/#offer=..."
          // The keyboard would cover what an opened link brings up: its confirmation or refusal.
          autoFocus={!opened}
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
        <Field label={t("pairing.hostPassword.title", { host: hostName(offerUrlRef.current) })}>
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
