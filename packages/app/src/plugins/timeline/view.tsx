import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import React, { type ComponentType, useMemo } from "react";
import { Text } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import type { PluginTimelineStreamItem } from "@/types/stream";
import { useInstalledPlugin } from "../registry";
import { PluginInstallationProvider } from "../installation-provider";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import { toPluginTheme } from "../theme";
import { resolvePluginPlatform } from "../platform";
import type { AssistantTurnForkHandler } from "@/agent-stream/turn-footer";
import { TimelineForkContext } from "../react-native/fork-menu";
import { resolvePluginTimelineFork } from "./fork";

const pluginThemeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });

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
  item,
  serverId,
  theme,
  supportsTimelineCursor = false,
  onForkAssistantTurn,
}: {
  agentId: string;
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
    theme,
    host,
    layout,
    timestamp: item.timestamp,
    item: {
      type: "plugin",
      kind: item.itemKind,
      version: item.version,
      data: parsed.data,
    },
  };
  return (
    <SurfaceErrorBoundary installation={plugin} resetKey={item.data} Surface={Component}>
      <PluginInstallationProvider plugin={plugin}>
        <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
          <TimelineForkContext.Provider value={onFork}>
            <Component {...props} />
          </TimelineForkContext.Provider>
        </MarkdownOccurrenceContext.Provider>
      </PluginInstallationProvider>
    </SurfaceErrorBoundary>
  );
}

const ThemedPluginTimelineItemBody = withUnistyles(PluginTimelineItemBody);

export function PluginTimelineItemView(props: {
  agentId: string;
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
