import type { AssistantMessageProps } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { PluginTimelineStreamItem } from "@/types/stream";
import { usePluginInstallationServerId } from "../installation-provider";
import { PluginTimelineItemView, useInstalledTimelineTransform } from "../timeline";
import { Markdown } from "./markdown";

/**
 * Runs the text through the host's installed timeline transformers, as the agent tab does for a
 * completed reply, and draws each item with its plugin's renderer. Text no transformer claims is
 * plain Markdown.
 */
export function AssistantMessage({ text, agentId, hostId }: AssistantMessageProps) {
  const installationServerId = usePluginInstallationServerId();
  const serverId = hostId ?? installationServerId;
  if (!serverId) {
    throw new Error("AssistantMessage needs a hostId outside a plugin surface");
  }
  const transform = useInstalledTimelineTransform(serverId);
  const items = useMemo<PluginTimelineStreamItem[] | undefined>(() => {
    if (!text) return undefined;
    const timestamp = new Date(0);
    return transform({
      item: { type: "assistant_message", text },
      phase: "complete",
      sourceId: "assistant-message",
    })?.map((item) => ({
      kind: "plugin",
      id: JSON.stringify([item.pluginId, item.id]),
      timestamp,
      pluginId: item.pluginId,
      pluginItemId: item.id,
      itemKind: item.kind,
      version: item.version,
      data: item.data,
    }));
  }, [text, transform]);

  // A transformer may claim the text and return nothing; outside the timeline that is a blank reply.
  if (!items?.length) return <Markdown>{text}</Markdown>;
  return (
    <View style={styles.items}>
      {items.map((item) => (
        <PluginTimelineItemView key={item.id} agentId={agentId} item={item} serverId={serverId} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  items: {
    gap: theme.spacing[2],
  },
}));
