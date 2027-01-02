import type { PluginLinkHoverCardProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";

export function GitHubCard({ href, theme }: PluginLinkHoverCardProps) {
  // The host draws the popover around the card. The pattern matched, so the path is
  // `/owner/repo/(pull|issues)/N`.
  const [owner, repo, kind, number] = new URL(href).pathname.slice(1).split("/");
  const styles = useMemo(
    () => ({
      card: {
        gap: 4,
        padding: 12,
      },
      title: { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 },
      kind: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 },
    }),
    [theme],
  );
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{`${owner}/${repo} #${number}`}</Text>
      <Text style={styles.kind}>{kind === "pull" ? "Pull request" : "Issue"}</Text>
    </View>
  );
}
