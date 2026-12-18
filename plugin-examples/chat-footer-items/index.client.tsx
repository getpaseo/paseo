import {
  useAgent,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { useCallback, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

function AgentSummaryScreen({ theme, params }: PluginScreenProps) {
  const styles = useMemo(() => createStyles(theme), [theme]);
  return (
    <View style={styles.screen}>
      <Text style={styles.screenText}>Agent: {params.agentId ?? "unknown"}</Text>
    </View>
  );
}

function AgentRunFooter({ agentId, theme, openScreen }: PluginChatFooterItemProps) {
  const styles = useMemo(() => createStyles(theme), [theme]);
  const agent = useAgent(agentId, (entry) => ({
    status: entry.status,
    title: entry.title,
  }));
  const handleOpenDetails = useCallback(() => {
    openScreen({ screenId: "summary", params: { agentId } });
  }, [agentId, openScreen]);
  if (!agent || agent.status !== "running") return null;

  return (
    <View style={styles.card}>
      <Text style={styles.title} numberOfLines={1}>
        {agent.title ?? "Agent"} is running
      </Text>
      <Pressable accessibilityRole="button" onPress={handleOpenDetails}>
        <Text style={styles.action}>Details</Text>
      </Pressable>
    </View>
  );
}

function createStyles(theme: PluginChatFooterItemProps["theme"]) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      padding: 24,
      backgroundColor: theme.colors.surface0,
    },
    screenText: {
      color: theme.colors.foreground,
    },
    card: {
      marginTop: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
    },
    title: {
      color: theme.colors.foreground,
      flex: 1,
    },
    action: {
      color: theme.colors.accent ?? theme.colors.foreground,
    },
  });
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "summary", title: "Agent summary", Component: AgentSummaryScreen });
  // Apps older than this API have no addChatFooterItem. Guard with `!client.addChatFooterItem`
  // rather than `typeof ... === "function"` with an `else` branch (which narrows to `never` in TypeScript).
  if (!client.addChatFooterItem) return () => {};
  return client.addChatFooterItem({
    id: "run-status",
    Component: AgentRunFooter,
  });
}
