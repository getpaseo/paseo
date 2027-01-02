import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import React, { type ComponentType, type CSSProperties, useMemo } from "react";
import { Text } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import type { PluginTimelineStreamItem } from "@/types/stream";
import { useInstalledPlugin } from "../registry";
import { PluginInstallationProvider } from "../installation-provider";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import { toPluginTheme } from "../theme";
import { resolvePluginPlatform } from "../platform";
import { usePluginHostNavigation } from "../host-navigation";
import { usePluginOpenScreen } from "../navigation";
import type { AssistantTurnForkHandler } from "@/agent-stream/turn-footer";
import { TimelineForkContext } from "../react-native/fork-menu";
import { resolvePluginTimelineFork } from "./fork";

const pluginThemeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });

// React Native Web's word-wrap: break-word leaves long tokens in the flex minimum size.
// Inherit breaks that count toward that size, without adding another layout box.
const webTimelineTextStyle: CSSProperties = { display: "contents", wordBreak: "break-word" };

function TimelineItemUnavailable() {
  return <Text style={styles.unavailable}>Plugin timeline item unavailable.</Text>;
}

function parseRendererData(
  renderer:
    | { schema: { safeParse(value: unknown): { success: boolean; data?: unknown } } }
    | undefined,
  data: unknown,
) {
  if (!renderer) return null;
  try {
    const parsed = renderer.schema.safeParse(data);
    return parsed.success ? parsed : null;
  } catch (error) {
    console.warn("[Plugins] Timeline renderer schema failed", error);
    return null;
  }
}

function PluginTimelineItemBody({
  agentId,
  workspaceId,
  item,
  serverId,
  theme,
  supportsTimelineCursor = false,
  onForkAssistantTurn,
}: {
  agentId: string;
  workspaceId?: string;
  item: PluginTimelineStreamItem;
  serverId: string;
  theme: PluginTheme;
  supportsTimelineCursor?: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
}) {
  const plugin = useInstalledPlugin(serverId, item.pluginId);
  const renderer = plugin?.timelineRenderers.find(
    (candidate) => candidate.kind === item.itemKind && candidate.version === item.version,
  );
  const parsed = parseRendererData(renderer, item.data);
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const host = useMemo(() => ({ id: serverId, label: hostLabel }), [hostLabel, serverId]);
  const layout = useMemo(() => ({ compact, platform: resolvePluginPlatform() }), [compact]);
  const navigation = usePluginHostNavigation(serverId);
  const openScreen = usePluginOpenScreen(plugin);
  const itemTimestampMs = item.timestamp.getTime();
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: createAssistantImageOccurrenceKey({ agentId, itemId: item.id }),
      itemTimestampMs,
    }),
    [agentId, item.id, itemTimestampMs],
  );

  const onFork = useMemo(
    () => resolvePluginTimelineFork({ item, supportsTimelineCursor, onForkAssistantTurn }),
    [item, supportsTimelineCursor, onForkAssistantTurn],
  );

  if (!plugin || !renderer || !parsed) {
    return <TimelineItemUnavailable />;
  }

  const Component = renderer.Component as ComponentType<PluginTimelineItemProps>;
  const props: PluginTimelineItemProps = {
    agentId,
    workspaceId,
    openScreen,
    theme,
    host,
    layout,
    navigation,
    timestamp: item.timestamp,
    item: {
      type: "plugin",
      kind: item.itemKind,
      version: item.version,
      data: parsed.data,
    },
  };
  const content = <Component {...props} />;
  return (
    <SurfaceErrorBoundary installation={plugin} resetKey={item.data} Surface={Component}>
      <PluginInstallationProvider plugin={plugin}>
        <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
          <TimelineForkContext.Provider value={onFork}>
            {isWeb ? <div style={webTimelineTextStyle}>{content}</div> : content}
          </TimelineForkContext.Provider>
        </MarkdownOccurrenceContext.Provider>
      </PluginInstallationProvider>
    </SurfaceErrorBoundary>
  );
}

const ThemedPluginTimelineItemBody = withUnistyles(PluginTimelineItemBody);

export function PluginTimelineItemView(props: {
  agentId: string;
  workspaceId?: string;
  item: PluginTimelineStreamItem;
  serverId: string;
  supportsTimelineCursor?: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
}) {
  return <ThemedPluginTimelineItemBody {...props} uniProps={pluginThemeMapping} />;
}

const styles = StyleSheet.create((theme) => ({
  unavailable: {
    color: theme.colors.foregroundMuted,
    paddingVertical: theme.spacing[2],
  },
}));
