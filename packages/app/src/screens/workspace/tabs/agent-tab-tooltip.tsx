import React from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useActiveAgentProfile } from "@/agent-profiles";
import { useCompactTimeAgo } from "@/hooks/use-time-ago";
import { useSessionStore } from "@/stores/session-store";
import { formatCompactTimeAgoAsProse } from "@/utils/time";

const TITLE_MAX_LENGTH = 80;

/** Agent titles can carry line breaks; a tab's name is one line. */
export function toSingleLineTitle(title: string): string {
  return title.replace(/\s+/g, " ").trim();
}

function truncateTitle(title: string): string {
  if (title.length <= TITLE_MAX_LENGTH) return title;
  return `${title.slice(0, TITLE_MAX_LENGTH - 1).trimEnd()}…`;
}

export function AgentTabTooltipBody({
  serverId,
  agentId,
  title,
}: {
  serverId: string;
  agentId: string;
  title: string;
}) {
  const lastActivityAt = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null;
    return state.agentLastActivity.get(agentId) ?? agent?.lastActivityAt ?? null;
  });
  const storedProfile = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null;
    return agent?.profile ?? null;
  });
  const activeProfile = useActiveAgentProfile({ serverId, stored: storedProfile });
  const compactActivity = useCompactTimeAgo(lastActivityAt);
  const activity = formatCompactTimeAgoAsProse(compactActivity);

  return (
    <View style={styles.tooltipAgentContent}>
      <Text style={styles.agentTooltipTitle} numberOfLines={1} ellipsizeMode="tail">
        {truncateTitle(title)}
      </Text>
      <View style={styles.tooltipAgentMetadata}>
        {activeProfile ? (
          <>
            <Text style={styles.tooltipAgentProfileName} numberOfLines={1} ellipsizeMode="tail">
              {activeProfile.name}
            </Text>
            <Text style={styles.tooltipAgentSeparator} numberOfLines={1}>
              ·
            </Text>
          </>
        ) : null}
        <Text style={styles.tooltipAgentId} numberOfLines={1}>
          {agentId.slice(0, 7)}
        </Text>
        {activity ? (
          <>
            <Text style={styles.tooltipAgentSeparator} numberOfLines={1}>
              ·
            </Text>
            <Text style={styles.tooltipAgentActivity} numberOfLines={1}>
              {activity}
            </Text>
          </>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  tooltipAgentContent: {
    gap: theme.spacing[0.5],
    maxWidth: 420,
  },
  agentTooltipTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  tooltipAgentMetadata: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 0,
  },
  tooltipAgentProfileName: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  tooltipAgentId: {
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  tooltipAgentSeparator: {
    flexShrink: 0,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  tooltipAgentActivity: {
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
