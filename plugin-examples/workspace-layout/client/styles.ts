import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { StyleSheet } from "react-native";

export function useListStyles(theme: PluginWorkspacePanelProps["theme"], compact: boolean) {
  return useMemo(
    () =>
      StyleSheet.create({
        screen: { flex: 1, backgroundColor: theme.colors.surface0 },
        content: { padding: compact ? 16 : 24, gap: 12 },
        title: { color: theme.colors.foreground, fontSize: 16, fontWeight: "600" },
        text: { color: theme.colors.foreground },
        muted: { color: theme.colors.foregroundMuted },
      }),
    [theme, compact],
  );
}
