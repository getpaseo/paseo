import * as Clipboard from "expo-clipboard";
import { Copy } from "lucide-react-native";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/form-field";
import { useToast } from "@/contexts/toast-context";
import { useFetchQuery } from "@/data/query";
import { getDeviceSshKey } from "@/ssh/remote-ssh";

const ThemedCopy = withUnistyles(Copy);
const DEVICE_SSH_KEY_QUERY_KEY = ["ssh", "device-key"] as const;

const styles = StyleSheet.create((theme) => ({
  key: {
    alignSelf: "stretch",
    gap: theme.spacing[2],
  },
  keyText: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    color: theme.colors.foreground,
  },
  keyPending: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  copyButton: {
    alignSelf: "flex-start",
  },
}));

/** The public key this device logs in with, to add to `~/.ssh/authorized_keys` on the host. */
export function RemoteSshDeviceKey() {
  const { t } = useTranslation();
  const toast = useToast();
  // The key is made once and kept, so the first answer is the only one.
  const deviceKey = useFetchQuery({
    queryKey: DEVICE_SSH_KEY_QUERY_KEY,
    queryFn: getDeviceSshKey,
    dataShape: "value",
    immutableWhen: () => true,
  });
  const authorizedKey = deviceKey.data?.authorizedKey ?? null;

  const handleCopy = useCallback(() => {
    if (authorizedKey === null) return;
    void Clipboard.setStringAsync(authorizedKey)
      .then(() => toast.copied(t("pairing.remoteSsh.deviceKey.copyLabel")))
      .catch(() => toast.error(t("pairing.remoteSsh.deviceKey.copyFailed")));
  }, [authorizedKey, t, toast]);

  return (
    <Field
      label={t("pairing.remoteSsh.deviceKey.label")}
      hint={t("pairing.remoteSsh.deviceKey.hint")}
      error={deviceKey.isError ? t("pairing.remoteSsh.deviceKey.unavailable") : null}
      testID="remote-ssh-device-key"
    >
      <View style={styles.key}>
        {authorizedKey === null ? (
          <Text style={styles.keyPending}>{t("pairing.remoteSsh.deviceKey.loading")}</Text>
        ) : (
          <Text selectable style={styles.keyText} testID="remote-ssh-device-key-text">
            {authorizedKey}
          </Text>
        )}
        <Button
          style={styles.copyButton}
          variant="secondary"
          leftIcon={ThemedCopy}
          onPress={handleCopy}
          disabled={authorizedKey === null}
          testID="remote-ssh-device-key-copy"
        >
          {t("pairing.remoteSsh.deviceKey.copy")}
        </Button>
      </View>
    </Field>
  );
}
