import { useEffect } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { TerminalEmulatorProps } from "./terminal-emulator-contract";

/** What a native terminal shows for a host too old to drive it. */
export function TerminalUpdateHost({
  streamKey,
  onRendererReadyChange,
}: Pick<TerminalEmulatorProps, "streamKey" | "onRendererReadyChange">) {
  const { t } = useTranslation();

  useEffect(() => {
    onRendererReadyChange?.({ streamKey, isReady: false });
  }, [onRendererReadyChange, streamKey]);

  return (
    <View style={styles.container}>
      <Text style={styles.message}>{t("workspace.terminal.updateHost")}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  message: {
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
