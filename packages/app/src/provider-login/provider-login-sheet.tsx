import * as Clipboard from "expo-clipboard";
import { Copy, ExternalLink } from "lucide-react-native";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ProviderLogin } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SurfaceCard } from "@/components/ui/scrollable-code-surface";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import type { Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { isHttpsUrl, useProviderLogin, type ProviderLoginPhase } from "./use-provider-login";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * Logs a provider in on a host: the host runs the provider's own login command and this sheet
 * relays the sign-in link and the code. Closing the sheet cancels the login on the host.
 */
export function ProviderLoginSheet({
  serverId,
  provider,
  label,
  visible,
  onClose,
}: {
  serverId: string;
  provider: string;
  /** The provider's name as the host shows it. */
  label: string;
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { phase, submit, retry } = useProviderLogin({ serverId, provider, active: visible });
  const header = useMemo<SheetHeader>(
    () => ({ title: t("providerLogin.title", { name: label }) }),
    [label, t],
  );
  const footer = useMemo(
    () => <LoginFooter phase={phase} onClose={onClose} onRetry={retry} />,
    [onClose, phase, retry],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      footer={footer}
      testID="provider-login-sheet"
    >
      <LoginBody phase={phase} label={label} onSubmit={submit} />
    </AdaptiveModalSheet>
  );
}

function LoginBody({
  phase,
  label,
  onSubmit,
}: {
  phase: ProviderLoginPhase;
  label: string;
  onSubmit: (code: string) => void;
}) {
  const { t } = useTranslation();
  switch (phase.kind) {
    case "idle":
    case "starting":
      return <Progress text={t("providerLogin.starting")} testID="provider-login-starting" />;
    case "ready":
      return <PasteCodeForm login={phase.login} onSubmit={onSubmit} />;
    case "completing":
      return phase.login.flow === "paste_code" ? (
        <Progress text={t("providerLogin.loggingIn")} testID="provider-login-completing" />
      ) : (
        <DeviceCodeView login={phase.login} />
      );
    case "succeeded":
      return (
        <Alert
          variant="success"
          title={t("providerLogin.succeededTitle", { name: label })}
          description={t("providerLogin.succeeded")}
          testID="provider-login-succeeded"
        />
      );
    case "failed":
      return (
        <Alert
          variant="error"
          title={t("providerLogin.failedTitle")}
          description={phase.message || t("providerLogin.hostUnavailable")}
          testID="provider-login-failed"
        />
      );
  }
}

function Progress({ text, testID }: { text: string; testID: string }) {
  return (
    <SurfaceCard>
      <View style={styles.progress} testID={testID}>
        <ThemedLoadingSpinner size="small" uniProps={mutedColorMapping} />
        <Text style={styles.mutedText}>{text}</Text>
      </View>
    </SurfaceCard>
  );
}

/** The sign-in link: selectable, with Copy and Open. Open only takes https links. */
function SignInLink({ url, hint }: { url: string; hint: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const copy = useCallback(() => {
    void Clipboard.setStringAsync(url)
      .then(() => toast.copied(t("providerLogin.link")))
      .catch(() => toast.error(t("providerLogin.copyFailed")));
  }, [t, toast, url]);
  const open = useCallback(() => {
    if (isHttpsUrl(url)) void openExternalUrl(url);
  }, [url]);
  return (
    <Field label={t("providerLogin.link")} hint={hint} testID="provider-login-link">
      <SurfaceCard>
        <Text selectable style={styles.url} testID="provider-login-url">
          {url}
        </Text>
      </SurfaceCard>
      <View style={styles.inlineActions}>
        <Button leftIcon={Copy} onPress={copy} testID="provider-login-copy">
          {t("common.actions.copy")}
        </Button>
        <Button
          leftIcon={ExternalLink}
          onPress={open}
          disabled={!isHttpsUrl(url)}
          testID="provider-login-open"
        >
          {t("providerLogin.open")}
        </Button>
      </View>
    </Field>
  );
}

function PasteCodeForm({
  login,
  onSubmit,
}: {
  login: ProviderLogin;
  onSubmit: (code: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const input = useRef<EditingTextInputHandle>(null);
  const [code, setCode] = useState("");
  const submitTyped = useCallback(() => onSubmit(code), [code, onSubmit]);
  const pasteAndSubmit = useCallback(() => {
    void Clipboard.getStringAsync()
      .then((text) => {
        const pasted = text.trim();
        if (!pasted) {
          toast.error(t("providerLogin.clipboardEmpty"));
          return pasted;
        }
        input.current?.replaceText(pasted);
        setCode(pasted);
        onSubmit(pasted);
        return pasted;
      })
      .catch(() => toast.error(t("providerLogin.clipboardFailed")));
  }, [onSubmit, t, toast]);

  return (
    <View style={styles.body}>
      <SignInLink url={login.url} hint={t("providerLogin.pasteHint")} />
      <Field label={t("providerLogin.code")} testID="provider-login-code-field">
        <FormTextInput
          ref={input}
          initialValue=""
          onChangeText={setCode}
          onSubmitEditing={isWeb ? undefined : submitTyped}
          placeholder={t("providerLogin.codePlaceholder")}
          accessibilityLabel={t("providerLogin.code")}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="go"
          testID="provider-login-code"
        />
      </Field>
      <View style={styles.inlineActions}>
        <Button onPress={submitTyped} disabled={!code.trim()} testID="provider-login-submit">
          {t("providerLogin.logIn")}
        </Button>
        <Button variant="default" onPress={pasteAndSubmit} testID="provider-login-paste">
          {t("providerLogin.pasteAndLogIn")}
        </Button>
      </View>
    </View>
  );
}

function DeviceCodeView({ login }: { login: ProviderLogin }) {
  const { t } = useTranslation();
  return (
    <View style={styles.body}>
      <SignInLink url={login.url} hint={t("providerLogin.deviceHint")} />
      {login.userCode ? (
        <Field label={t("providerLogin.deviceCode")} testID="provider-login-device-code">
          <SurfaceCard>
            <Text selectable style={styles.userCode}>
              {login.userCode}
            </Text>
          </SurfaceCard>
        </Field>
      ) : null}
      <Progress text={t("providerLogin.waiting")} testID="provider-login-waiting" />
    </View>
  );
}

function LoginFooter({
  phase,
  onClose,
  onRetry,
}: {
  phase: ProviderLoginPhase;
  onClose: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (phase.kind === "succeeded") {
    return (
      <View style={styles.footer}>
        <Button variant="default" onPress={onClose} testID="provider-login-done">
          {t("providerLogin.done")}
        </Button>
      </View>
    );
  }
  return (
    <View style={styles.footer}>
      <Button onPress={onClose} testID="provider-login-cancel">
        {t("common.actions.cancel")}
      </Button>
      {phase.kind === "failed" ? (
        <Button variant="default" onPress={onRetry} testID="provider-login-retry">
          {t("providerLogin.tryAgain")}
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    gap: theme.spacing[4],
  },
  progress: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
  },
  mutedText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  url: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[3],
  },
  userCode: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.lg,
    letterSpacing: 2,
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[3],
  },
  inlineActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    marginTop: theme.spacing[2],
  },
  footer: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));
