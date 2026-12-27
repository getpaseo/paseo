import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isIOS } from "@/constants/platform";
import { UsageCard } from "./card";
import { useUsageDisplay } from "./display";
import { useAgentUsage, useUsageHosts } from "./queries";
import { useUsageSetting } from "./setting";
import type { UsageReportEntry } from "./types";

/** A chat's allowance belongs to the login running its agent, even on a host with several logins. */
export function AgentMenuUsage({ serverId, agentId }: { serverId: string; agentId: string }) {
  const { t } = useTranslation();
  const view = useAgentUsage(serverId, agentId);
  let content;
  switch (view.kind) {
    case "none":
      content = <MenuUsageUnavailable serverId={serverId} />;
      break;
    case "error":
      content = <Text style={styles.message}>{view.message}</Text>;
      break;
    case "loading":
      content = <Text style={styles.message}>{t("providerUsage.loading")}</Text>;
      break;
    case "ready":
      content = (
        <AgentUsageCards
          serverId={serverId}
          agentId={agentId}
          reports={view.reports}
          variant="allowance"
          refreshable
        />
      );
  }
  return (
    <View style={styles.menu} testID="workspace-header-agent-usage">
      {content}
    </View>
  );
}

function MenuUsageUnavailable({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const host = useUsageHosts().find((item) => item.serverId === serverId);
  const setting = useUsageSetting(serverId);
  let message = t("providerUsage.empty");
  if (!host) message = t("providerUsage.clientUnavailable");
  else if (host.isConnecting) message = t("providerUsage.loading");
  else if (!host.isConnected) message = t("providerUsage.hostUnavailable", { host: host.label });
  else if (!host.supportsUsage)
    message = t("providerUsage.hostUpgradeRequired", { host: host.label });
  else if (!setting.ready) message = t("providerUsage.loading");
  else if (!setting.enabled) message = t("providerUsage.off", { host: host.label });
  return <Text style={styles.message}>{message}</Text>;
}

/**
 * The usage of the account an agent runs under, for its context window details: one card per
 * report in the user's card order, without pins. Nothing on hosts that cannot report usage, or for an
 * agent with no account to report.
 */
export function AgentUsage({
  serverId,
  agentId,
  refreshable,
}: {
  serverId: string;
  agentId: string;
  /** Whether each card has a Refresh button; a surface that cannot be pressed hides it. */
  refreshable: boolean;
}) {
  const { t } = useTranslation();
  const view = useAgentUsage(serverId, agentId);
  if (view.kind === "none") return null;
  return (
    <>
      <View style={styles.divider} />
      {view.kind === "ready" ? (
        <AgentUsageCards
          serverId={serverId}
          agentId={agentId}
          reports={view.reports}
          refreshable={refreshable}
        />
      ) : (
        <Text style={styles.message}>
          {view.kind === "loading" ? t("providerUsage.loading") : view.message}
        </Text>
      )}
    </>
  );
}

function AgentUsageCards({
  serverId,
  agentId,
  reports,
  variant = isIOS ? "allowance" : "compact",
  refreshable,
}: {
  serverId: string;
  agentId: string;
  reports: readonly UsageReportEntry[];
  variant?: "compact" | "allowance";
  refreshable: boolean;
}) {
  const { display } = useUsageDisplay(reports);
  const arranged = useMemo(() => display.arrange(reports), [display, reports]);
  return arranged.map((entry) => (
    <UsageCard
      key={entry.id}
      serverId={serverId}
      agentId={agentId}
      entry={entry}
      display={display}
      variant={variant}
      pinnable={false}
      refreshable={refreshable}
    />
  ));
}

const styles = StyleSheet.create((theme) => ({
  menu: {
    gap: theme.spacing[3],
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  divider: { height: 1, backgroundColor: theme.colors.border },
  message: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
