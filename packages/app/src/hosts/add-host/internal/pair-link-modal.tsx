import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useStore } from "zustand";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import Link from "lucide-react-native/icons/link";
import { useHosts, useHostMutations, type PasswordRequiredPairing } from "@/runtime/host-runtime";
import type { AddHostSession } from "./model";
import { openPairLink, type PairLink, type PairLinkProblem } from "./pair-link-model";
import { resolveFriendlyHostName } from "./direct-connection";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { getIsElectron, isWeb } from "@/constants/platform";
import { resolveHostRefusal } from "@/hosts/host-refusal";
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
  /** The pairing of an opened link, which its session owns and completes. */
  opened?: PairLink;
  onClose: () => void;
  onCancel?: () => void;
  onSaved?: (result: { serverId: string }) => void;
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
  const connected = useStableEvent((serverId: string) => {
    onSaved?.({ serverId });
    onClose();
  });
  const [pairLink] = useState(
    () =>
      opened ??
      openPairLink({
        pairing: passwordRequired?.pairing ?? beginLinkPairing(),
        attempt,
        passwordLink: passwordRequired?.link,
        onConnected: connected,
      }),
  );
  const { isPairing, needsPassword, problem } = useStore(pairLink.state);
  const { initialLink } = pairLink;
  const isMobile = useIsCompactFormFactor();

  const offerUrlRef = useRef(initialLink ?? "");
  const targetTracker = useRef(new PairingTargetTracker(initialLink));
  const inputRef = useRef<EditingTextInputHandle>(null);
  const [password, setPassword] = useState("");
  const [passwordResetKey, resetPasswordInput] = useReducer((key: number) => key + 1, 0);

  const clearInput = useCallback(() => {
    offerUrlRef.current = "";
    targetTracker.current = new PairingTargetTracker();
    inputRef.current?.replaceText("");
    setPassword("");
    pairLink.reset();
    resetPasswordInput();
  }, [pairLink]);

  const pairIcon = useMemo(() => <ThemedLink size={16} />, []);

  const handleClose = useCallback(() => {
    if (isPairing) return;
    clearInput();
    onClose();
  }, [isPairing, clearInput, onClose]);

  const handleCancel = useCallback(() => {
    if (isPairing) return;
    clearInput();
    (onCancel ?? onClose)();
  }, [isPairing, clearInput, onCancel, onClose]);

  const hostName = useCallback(
    (link: string) => resolveFriendlyHostName(link, daemons) ?? t("pairing.unknownHost"),
    [daemons, t],
  );

  const errorMessage = problem ? problemMessage(problem, t) : null;
  const refusal =
    problem?.kind === "rejected"
      ? resolveHostRefusal({
          rejection: problem.rejection,
          hostName: hostName(problem.link),
          t,
          canUpdateApp: getIsElectron(),
          canScanQr: !isWeb,
        })
      : null;

  const alertFailure = useStableEvent(() => {
    if (problem?.kind !== "failed" || isMobile) return;
    Alert.alert(t("pairing.link.alert.failedTitle"), problemMessage(problem, t) ?? "");
  });
  useEffect(() => alertFailure(), [problem, alertFailure]);

  const handleChangeOfferUrl = useCallback(
    (next: string) => {
      if (targetTracker.current.changeUrl(next)) {
        setPassword("");
        pairLink.reset();
        resetPasswordInput();
      }
      offerUrlRef.current = next;
    },
    [pairLink],
  );

  const handleSavePress = useCallback(() => {
    void pairLink.submit(offerUrlRef.current, password || undefined);
  }, [pairLink, password]);

  const header = useMemo<SheetHeader>(() => ({ title: t("pairing.link.title") }), [t]);

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={handleClose}
      testID="pair-link-modal"
    >
      <Text style={styles.helper}>{t("pairing.link.helper")}</Text>

      <Field label={t("pairing.link.label")} error={errorMessage} testID="pair-link-field">
        <FormTextInput
          ref={inputRef}
          initialValue={initialLink}
          testID="pair-link-input"
          nativeID="pair-link-input"
          accessibilityLabel={t("pairing.link.label")}
          onChangeText={handleChangeOfferUrl}
          placeholder="https://app.paseo.sh/#offer=..."
          // The keyboard would cover what an opened link brings up: its confirmation or refusal.
          autoFocus={!opened}
          // What comes back is about this link, so it stays as sent until then.
          editable={!isPairing}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          invalid={errorMessage !== null}
        />
      </Field>
      {refusal ? (
        <HostRefusalInlineAlert presentation={refusal} testID="pair-link-refusal" />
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
          disabled={isPairing}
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
          disabled={isPairing}
          testID="pair-link-submit"
          accessibilityRole="button"
          accessibilityLabel={t("pairing.link.actions.pair")}
          leftIcon={pairIcon}
        >
          {isPairing ? t("pairing.link.actions.pairing") : t("pairing.link.actions.pair")}
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}

/** The line under the link field. A rejection explains itself in the alert below it instead. */
function problemMessage(problem: PairLinkProblem, t: TFunction): string | null {
  switch (problem.kind) {
    case "required":
      return t("pairing.link.errors.required");
    case "missingOffer":
      return t("pairing.link.errors.missingOffer");
    case "failed":
      return problem.error instanceof Error
        ? problem.error.message
        : t("pairing.link.errors.unableToPair");
    case "rejected":
      return null;
  }
}

const ThemedLink = withUnistyles(Link, (theme) => ({ color: theme.colors.accentForeground }));
