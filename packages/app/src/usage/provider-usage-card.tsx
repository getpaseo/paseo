import { useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { UsageCard } from "./card";
import { useUsageDisplay } from "./display";
import { formatUsageAccountName } from "./format";
import { providerUsageSummary, reportsForProvider } from "./provider-usage";
import { useHostReportsUsage, useUsageHostReports } from "./queries";
import type { UsageReportEntry } from "./types";

const USAGE_CARD_WIDTH = 300;
const NO_REPORTS: UsageReportEntry[] = [];

export interface ProviderUsage {
  /** The host's reports of the provider's accounts, in the user's card order. */
  reportsFor: (providerId: string) => UsageReportEntry[];
  /** A one-line reading of the provider's accounts, or an empty string when there is none. */
  summaryFor: (providerId: string) => string;
}

/**
 * The host's usage reports, read once for a whole provider list. Uses the report list the sidebar
 * and Usage settings share, so opening a picker does not add a request of its own.
 */
export function useProviderUsage(serverId: string | null): ProviderUsage {
  const canReport = useHostReportsUsage(serverId ?? "");
  const { reports } = useUsageHostReports({ serverId: canReport ? serverId : null });
  const shown = canReport ? reports : NO_REPORTS;
  const { display } = useUsageDisplay(shown);
  const arranged = useMemo(() => display.arrange(shown), [display, shown]);
  const reportsFor = useCallback(
    (providerId: string) => reportsForProvider(arranged, providerId),
    [arranged],
  );
  const summaryFor = useCallback(
    (providerId: string) =>
      providerUsageSummary(reportsForProvider(arranged, providerId), display.displayAs),
    [arranged, display.displayAs],
  );
  return { reportsFor, summaryFor };
}

/**
 * A provider row that shows its accounts' usage cards while a mouse rests on it. Without reports,
 * or where nothing hovers, the row renders alone.
 */
export function ProviderUsageHoverCard({
  serverId,
  reports,
  children,
}: {
  serverId: string | null;
  reports: readonly UsageReportEntry[];
  children: ReactNode;
}): ReactNode {
  if (!serverId || reports.length === 0) return children;
  return (
    <HoverCard>
      <HoverCardTrigger>{children}</HoverCardTrigger>
      <HoverCardContent
        placement="right"
        alignment="start"
        offset={8}
        role="dialog"
        accessibilityLabel={reports.map(formatUsageAccountName).join(", ")}
        style={styles.card}
        testID="provider-usage-card"
      >
        <ProviderUsageCards serverId={serverId} reports={reports} />
      </HoverCardContent>
    </HoverCard>
  );
}

function ProviderUsageCards({
  serverId,
  reports,
}: {
  serverId: string;
  reports: readonly UsageReportEntry[];
}): ReactElement {
  const { display } = useUsageDisplay(reports);
  return (
    <>
      {reports.map((entry, index) => (
        <View key={entry.id} style={index > 0 ? styles.divided : undefined}>
          <UsageCard
            serverId={serverId}
            entry={entry}
            display={display}
            compact
            pinnable={false}
            refreshable
          />
        </View>
      ))}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    width: USAGE_CARD_WIDTH,
    padding: theme.spacing[3],
    gap: theme.spacing[3],
  },
  divided: {
    paddingTop: theme.spacing[3],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
}));
