import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { isNative } from "@/constants/platform";
import { settingsStyles } from "@/styles/settings";
import { getMobileExternalProtocolRuntime } from "./internal/mobile-policy";

/**
 * In-app confirmation sheet for custom external app schemes on Mobile
 * (iOS/Android), mounted once at the app root alongside HostConfirmationSheet.
 */
export function ExternalProtocolPromptSheet() {
  if (!isNative) {
    return null;
  }
  return <NativeExternalProtocolPromptSheet />;
}

function NativeExternalProtocolPromptSheet() {
  const { t } = useTranslation();
  const runtime = getMobileExternalProtocolRuntime();
  const pending = useSyncExternalStore(
    (listener) => runtime.prompts.subscribe(listener),
    () => runtime.prompts.getPending(),
    () => runtime.prompts.getPending(),
  );
  const [alwaysAllow, setAlwaysAllow] = useState(false);

  const pendingId = pending?.id ?? null;
  useEffect(() => {
    setAlwaysAllow(false);
  }, [pendingId]);

  const cancel = useCallback(() => {
    if (!pending) return;
    runtime.prompts.answer(pending.id, { allowed: false, alwaysAllow: false });
  }, [pending, runtime.prompts]);

  const confirm = useCallback(() => {
    if (!pending) return;
    runtime.prompts.answer(pending.id, { allowed: true, alwaysAllow });
  }, [alwaysAllow, pending, runtime.prompts]);

  const header = useMemo<SheetHeader>(
    () => ({
      title: t("externalProtocolPrompt.title"),
    }),
    [t],
  );

  if (!pending) {
    return null;
  }

  return (
    <AdaptiveModalSheet header={header} visible onClose={cancel} testID="external-protocol-prompt">
      <Text style={styles.message}>
        {t("externalProtocolPrompt.message", { protocol: pending.protocol })}
      </Text>
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>
              {t("externalProtocolPrompt.destinationLabel")}
            </Text>
            <Text style={settingsStyles.rowHint} selectable testID="external-protocol-prompt-url">
              {pending.url}
            </Text>
          </View>
        </View>
        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>
              {t("externalProtocolPrompt.alwaysAllow", { protocol: pending.protocol })}
            </Text>
          </View>
          <Switch
            value={alwaysAllow}
            onValueChange={setAlwaysAllow}
            testID="external-protocol-prompt-always-allow"
          />
        </View>
      </View>
      <View style={styles.actions}>
        <Button
          variant="secondary"
          style={FLEX_1_STYLE}
          onPress={cancel}
          testID="external-protocol-prompt-cancel"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant="default"
          style={FLEX_1_STYLE}
          onPress={confirm}
          testID="external-protocol-prompt-open"
        >
          {t("externalProtocolPrompt.open")}
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  message: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
}));

const FLEX_1_STYLE = { flex: 1 };
