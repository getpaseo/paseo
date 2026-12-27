import { type ComponentType, useEffect } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { TerminalEmulatorProps } from "./terminal-emulator-contract";

/**
 * A native terminal can only drive a host that replays input modes, and asks to
 * update any other. `Terminal` is the platform's renderer.
 */
export function requireInputModeReplay(Terminal: ComponentType<TerminalEmulatorProps>) {
  return function TerminalEmulator(props: TerminalEmulatorProps) {
    if (props.supportsTerminalInputModeReplay === false) return <UpdateHost {...props} />;
    return <Terminal {...props} />;
  };
}

function UpdateHost({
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
