import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { iosGroupColor } from "@/styles/ios-surfaces";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { AgentUsage } from "@/usage";
import { formatTokenCount } from "./context-window-meter.utils";
import { MetricsList } from "./metrics-list";

interface ContextWindowDetailsProps {
  serverId: string;
  agentId: string;
  context: {
    percentage: number;
    usedTokens: number;
    maxTokens: number;
  } | null;
  sessionCost: string | null;
  indicator?: ReactNode;
  /** What the provider reports about the session. A reported cost replaces `sessionCost`. */
  sessionMetrics: AgentMetric[];
  /** The hover card and tooltip title themselves; the sheet's header carries the title instead. */
  showTitle: boolean;
  /** Whether the usage cards have a Refresh button; without one they show their freshness. */
  refreshable: boolean;
}

/**
 * What the context window meter opens: how full the window is, what the provider reports about the
 * session, then the usage of the agent's account. The desktop hover card, the native wide tooltip, and the compact sheet all render it.
 */
export function ContextWindowDetails({
  serverId,
  agentId,
  context,
  indicator,
  sessionCost,
  sessionMetrics,
  showTitle,
  refreshable,
}: ContextWindowDetailsProps) {
  const { t, i18n } = useTranslation();
  const providerReportsCost = sessionMetrics.some(
    (metric) => metric.label.toLowerCase() === "cost",
  );
  const formatCount = (value: number) =>
    indicator ? value.toLocaleString(i18n.resolvedLanguage) : formatTokenCount(value);
  const summary = (
    <View style={indicator ? styles.counts : styles.summary}>
      {showTitle ? <Text style={styles.title}>{t("contextWindow.title")}</Text> : null}
      {context ? (
        <>
          {!indicator ? (
            <Text style={styles.text}>
              {t("contextWindow.used", { percentage: context.percentage })}
            </Text>
          ) : null}
          <Text style={indicator ? styles.tokens : styles.detail}>
            {t("contextWindow.tokens", {
              used: formatCount(context.usedTokens),
              max: formatCount(context.maxTokens),
            })}
          </Text>
        </>
      ) : (
        <Text style={styles.detail}>{t("contextWindow.noData")}</Text>
      )}
      {sessionCost && !providerReportsCost ? (
        <Text style={styles.detail}>{t("contextWindow.sessionCost", { cost: sessionCost })}</Text>
      ) : null}
    </View>
  );
  return (
    <>
      {indicator ? (
        <View style={styles.readout} accessible>
          {indicator}
          {summary}
        </View>
      ) : (
        summary
      )}
      {sessionMetrics.length > 0 ? <MetricsList metrics={sessionMetrics} /> : null}
      <AgentUsage serverId={serverId} agentId={agentId} refreshable={refreshable} />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  readout: {
    flexDirection: "row",
    alignItems: "center",
    padding: 18,
    gap: 16,
    borderRadius: 22,
    borderCurve: "continuous",
    backgroundColor: iosGroupColor(theme),
  },
  counts: { flex: 1, gap: 4 },
  tokens: {
    color: theme.colors.foreground,
    fontSize: 16,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  summary: {
    gap: theme.spacing[1.5],
    minWidth: 200,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  text: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.4,
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
}));
