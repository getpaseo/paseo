import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import type { BrowserLoginCredentials, BrowserLoginRequest } from ".";

interface BrowserLoginDialogProps {
  request: BrowserLoginRequest | null;
  onSubmit: (credentials: BrowserLoginCredentials) => void;
  onCancel: () => void;
}

// Shows the site as the address bar does: the port is dropped when it is the default one.
function displayHost(request: BrowserLoginRequest): string {
  try {
    return new URL(request.url).host || request.host;
  } catch {
    return request.host;
  }
}

function isPlainHttp(url: string): boolean {
  try {
    return new URL(url).protocol === "http:";
  } catch {
    return false;
  }
}

export function BrowserLoginDialog({ request, onSubmit, onCancel }: BrowserLoginDialogProps) {
  const { t } = useTranslation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const usernameRef = useRef<EditingTextInputHandle>(null);
  const requestId = request?.requestId ?? null;

  // Each request starts with empty fields, so one site's password never carries to the next.
  useEffect(() => {
    setUsername("");
    setPassword("");
    if (!requestId) {
      return;
    }
    const timeout = setTimeout(() => usernameRef.current?.focus(), 50);
    return () => clearTimeout(timeout);
  }, [requestId]);

  const handleSubmit = useCallback(() => {
    onSubmit({ username, password });
  }, [onSubmit, password, username]);

  const header = useMemo<SheetHeader>(
    () => ({ title: t("browserLogin.title", { host: request ? displayHost(request) : "" }) }),
    [request, t],
  );

  return (
    <AdaptiveModalSheet
      visible={request !== null}
      onClose={onCancel}
      header={header}
      testID="browser-login-dialog"
    >
      <View style={styles.body}>
        {request?.realm ? (
          <Text style={styles.hint}>{t("browserLogin.realm", { realm: request.realm })}</Text>
        ) : null}
        {request && isPlainHttp(request.url) ? (
          <Text style={styles.warning} testID="browser-login-insecure">
            {t("browserLogin.insecure")}
          </Text>
        ) : null}
        <Field label={t("browserLogin.username")}>
          <FormTextInput
            ref={usernameRef}
            initialValue=""
            onChangeText={setUsername}
            autoCapitalize="none"
            autoCorrect={false}
            onSubmitEditing={handleSubmit}
            testID="browser-login-username"
          />
        </Field>
        <Field label={t("browserLogin.password")}>
          <FormTextInput
            initialValue=""
            onChangeText={setPassword}
            secureTextEntry
            revealable
            autoCapitalize="none"
            autoCorrect={false}
            onSubmitEditing={handleSubmit}
            testID="browser-login-password"
          />
        </Field>
        <View style={styles.actions}>
          <Button
            variant="secondary"
            style={styles.actionButton}
            onPress={onCancel}
            testID="browser-login-cancel"
          >
            {t("common.actions.cancel")}
          </Button>
          <Button
            variant="default"
            style={styles.actionButton}
            onPress={handleSubmit}
            testID="browser-login-submit"
          >
            {t("browserLogin.submit")}
          </Button>
        </View>
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    gap: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  warning: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  actionButton: {
    flex: 1,
  },
}));
