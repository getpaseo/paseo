import { useCallback, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { Link } from "lucide-react-native";
import type { HostProfile } from "@/types/host-connection";
import { useHosts, useHostMutations, type PasswordRequiredPairing } from "@/runtime/host-runtime";
import { parseRelayConnectionUri } from "@/utils/daemon-endpoints";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import {
  AdaptiveModalSheet,
  AdaptiveTextInput,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { getIsElectron, isWeb } from "@/constants/platform";
import {
  isPasswordRefusal,
  resolveHostRefusal,
  type HostRefusalPresentation,
} from "@/hosts/host-refusal";
import { HostRefusalInlineAlert } from "@/hosts/host-refusal-body";
import { getConnectionHelloRejection } from "@/utils/test-daemon-connection";
import { PairingTargetTracker } from "@/components/pair-link-credentials";
import { Button } from "@/components/ui/button";
import type { EditingTextInputHandle } from "@/components/ui/text-input";

const FLEX_ONE_STYLE = { flex: 1 } as const;

function parsedHostLabel(input: string): string {
  try {
    if (input.startsWith("relay://") || input.includes("#connect=")) {
      return parseRelayConnectionUri(input).offer.serverId;
    }
    return parseConnectionOfferFromUrl(input)?.serverId ?? "host";
  } catch {
    return "host";
  }
}

const styles = StyleSheet.create((theme) => ({
  helper: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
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
  error: {
    color: theme.colors.destructive,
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
  passwordRequired,
  onClose,
  onCancel,
  onSaved,
}: PairLinkModalProps) {
  return (
    <PairLinkModalContent
      key={`${visible}:${passwordRequired?.link ?? ""}`}
      visible={visible}
      passwordRequired={passwordRequired}
      onClose={onClose}
      onCancel={onCancel}
      onSaved={onSaved}
    />
  );
}

function PairLinkModalContent({
  visible,
  passwordRequired,
  onClose,
  onCancel,
  onSaved,
}: PairLinkModalProps) {
  const { t } = useTranslation();
  const daemons = useHosts();
  const { beginLinkPairing } = useHostMutations();
  const [pairing] = useState(() => passwordRequired?.pairing ?? beginLinkPairing());
  const initialUrl = passwordRequired?.link;
  const isMobile = useIsCompactFormFactor();

  const offerUrlRef = useRef(initialUrl ?? "");
  const targetTracker = useRef(new PairingTargetTracker(initialUrl));
  const inputRef = useRef<EditingTextInputHandle>(null);
  const [isSaving, setIsSaving] = useState(false);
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

  const handleSave = useCallback(
    async (input?: string) => {
      if (isSaving) return;
      const raw = (input ?? offerUrlRef.current).trim();
      if (!raw) {
        setErrorMessage(t("pairing.link.errors.required"));
        return;
      }
      if (!raw.includes("#offer=") && !raw.startsWith("relay://") && !raw.includes("#connect=")) {
        setErrorMessage(t("pairing.link.errors.missingOffer"));
        return;
      }

      try {
        setIsSaving(true);
        setErrorMessage("");
        setRefusalPresentation(null);
        const result = await pairing.submit(raw, password || undefined);
        if (result.status === "cancelled") return;
        const { profile, serverId, hostname } = result;
        const isNewHost = !daemons.some((daemon) => daemon.serverId === serverId);
        onSaved?.({ profile, serverId, hostname, isNewHost });
        handleClose();
      } catch (error) {
        const rejection = getConnectionHelloRejection(error);
        if (rejection) {
          const presentation = resolveHostRefusal({
            rejection,
            hostName: parsedHostLabel(raw),
            t,
            canUpdateApp: getIsElectron(),
            canScanQr: !isWeb,
          });
          setRefusalPresentation(presentation);
          setNeedsPassword(isPasswordRefusal(rejection));
          return;
        }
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

      <View style={styles.field}>
        <Text style={styles.label}>{t("pairing.link.label")}</Text>
        <AdaptiveTextInput
          ref={inputRef}
          initialValue={initialUrl}
          testID="pair-link-input"
          nativeID="pair-link-input"
          accessibilityLabel={t("pairing.link.label")}
          onChangeText={handleChangeOfferUrl}
          placeholder="https://app.paseo.sh/#offer=..."
          style={styles.input}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}
        {refusalPresentation ? (
          <HostRefusalInlineAlert presentation={refusalPresentation} testID="pair-link-refusal" />
        ) : null}
      </View>

      {needsPassword ? (
        <View style={styles.field}>
          <Text style={styles.label}>
            {t("pairing.hostPassword.title", { host: parsedHostLabel(offerUrlRef.current) })}
          </Text>
          <AdaptiveTextInput
            testID="pair-link-password-input"
            resetKey={`pair-link-password-${passwordResetKey}`}
            accessibilityLabel={t("pairing.hostPassword.label")}
            placeholder={t("pairing.hostPassword.label")}
            onChangeText={setPassword}
            autoFocus
            secureTextEntry
            style={styles.input}
          />
        </View>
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
