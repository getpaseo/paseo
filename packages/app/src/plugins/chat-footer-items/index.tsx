import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginChatFooterItemContribution,
  PluginChatFooterItemProps,
} from "@getpaseo/plugin/client";
import { createContext, useContext, useMemo } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { usePluginHostNavigation } from "../host-navigation";
import { pluginThemeMapping, usePluginItemHost } from "../item-host";
import { usePluginOpenScreen } from "../navigation";
import { PluginEnvironmentProvider } from "../popover";
import { useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin } from "../types";

const InsideChatFooterContext = createContext(false);

export function useInsidePluginChatFooter(): boolean {
  return useContext(InsideChatFooterContext);
}

interface ChatFooterItemTarget {
  plugin: InstalledPlugin;
  item: PluginChatFooterItemContribution;
}

/**
 * Declarative chat footer items at the bottom of an agent's scrolling transcript.
 * Each item receives a raw bounded canvas (chat column width, zero imposed host horizontal
 * padding or chrome) behind its own error boundary and plugin environment.
 */
export function PluginChatFooterItems({
  serverId,
  agentId,
  workspaceId,
}: {
  serverId: string;
  agentId: string;
  workspaceId?: string;
}) {
  const installed = useInstalledPlugins();
  const targets = useMemo<ChatFooterItemTarget[]>(
    () =>
      installed
        .filter((plugin) => plugin.serverId === serverId)
        .flatMap((plugin) => plugin.chatFooterItems.map((item) => ({ plugin, item }))),
    [installed, serverId],
  );
  if (targets.length === 0) return null;
  return (
    <InsideChatFooterContext.Provider value={true}>
      <View style={styles.container} testID="plugin-chat-footer-items">
        {targets.map(({ plugin, item }) => (
          <ThemedChatFooterItemHost
            key={`${plugin.id}/${item.id}:${agentId}`}
            plugin={plugin}
            item={item}
            agentId={agentId}
            workspaceId={workspaceId}
            uniProps={pluginThemeMapping}
          />
        ))}
      </View>
    </InsideChatFooterContext.Provider>
  );
}

function ChatFooterItemHost({
  plugin,
  item,
  agentId,
  workspaceId,
  theme,
}: {
  plugin: InstalledPlugin;
  item: PluginChatFooterItemContribution;
  agentId: string;
  workspaceId?: string;
  theme: PluginTheme;
}) {
  const { environment, props: hostProps } = usePluginItemHost(plugin, theme);
  const openScreen = usePluginOpenScreen(plugin);
  const navigation = usePluginHostNavigation(plugin.serverId, { pluginId: plugin.id });
  const props = useMemo<PluginChatFooterItemProps>(
    () => ({ ...hostProps, agentId, workspaceId, openScreen, navigation }),
    [agentId, hostProps, navigation, openScreen, workspaceId],
  );
  const Item = item.Component;
  return (
    <SurfaceErrorBoundary installation={plugin} resetKey={agentId} Surface={Item}>
      <PluginEnvironmentProvider environment={environment}>
        <Item {...props} />
      </PluginEnvironmentProvider>
    </SurfaceErrorBoundary>
  );
}

const ThemedChatFooterItemHost = withUnistyles(ChatFooterItemHost);

const styles = StyleSheet.create((theme) => ({
  container: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    minWidth: 0,
  },
}));
