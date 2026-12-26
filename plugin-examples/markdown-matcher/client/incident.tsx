import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { View } from "react-native";

export function IncidentScreen({ theme, layout, params }: PluginScreenProps) {
  const style = useMemo(
    () => ({
      flex: 1,
      padding: layout.compact ? 16 : 24,
      backgroundColor: theme.colors.surface0,
    }),
    [layout.compact, theme],
  );
  return (
    <View style={style}>
      <Markdown>{`## ${params.incident}

Opened from the **${params.from}** context. Follow-up work is tracked in OPS-42, and INC-9001 is
the earlier occurrence.`}</Markdown>
    </View>
  );
}
