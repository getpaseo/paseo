import { useIsFocused } from "expo-router/react-navigation";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, ScrollView, Text, View, type ListRenderItemInfo } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { MenuHeader } from "@/components/headers/menu-header";
import { useProviderIcon } from "@/components/provider-icons";
import { DensityIcon } from "@/components/ui/density-icon";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useAggregatedAgents, type AggregatedAgent } from "@/hooks/use-aggregated-agents";
import {
  useHostRuntimeAgentDirectoryStatus,
  useHostRuntimeConnectionStatus,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { checklistPercentRemaining, groupBoardAgents, type BoardColumn } from "./board-state";

const COLUMNS: readonly BoardColumn[] = ["running", "needsInput", "failed", "idle"];
const ThemedSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));

export function BoardScreen() {
  const isFocused = useIsFocused();
  if (!isFocused) return <View style={styles.screen} />;
  return <BoardScreenContent />;
}

function BoardScreenContent() {
  const { t } = useTranslation();
  const hosts = useHosts();
  const { agents, isInitialLoad } = useAggregatedAgents();
  const columns = useMemo(() => groupBoardAgents(agents), [agents]);

  return (
    <View style={styles.screen} testID="board-screen">
      <MenuHeader title={t("board.title")} />
      {hosts.map((host) => (
        <BoardHostWarning key={host.serverId} serverId={host.serverId} label={host.label} />
      ))}
      {isInitialLoad ? (
        <View style={styles.loading}>
          <ThemedSpinner />
        </View>
      ) : (
        <ScrollView horizontal style={styles.scroll} contentContainerStyle={styles.board}>
          {COLUMNS.map((column) => (
            <BoardLane key={column} column={column} agents={columns[column]} />
          ))}
        </ScrollView>
      )}
    </View>
  );
}

function BoardHostWarning({ serverId, label }: { serverId: string; label: string }) {
  const { t } = useTranslation();
  const connection = useHostRuntimeConnectionStatus(serverId);
  const directory = useHostRuntimeAgentDirectoryStatus(serverId);
  const unavailable = connection === "offline" || connection === "error";
  const directoryFailed =
    directory === "error_before_first_success" || directory === "error_after_ready";
  if (!unavailable && !directoryFailed) return null;
  return <Text style={styles.hostWarning}>{t("board.hostUnavailable", { host: label })}</Text>;
}

function BoardLane({ column, agents }: { column: BoardColumn; agents: AggregatedAgent[] }) {
  const { t } = useTranslation();
  return (
    <View style={styles.lane} testID={`board-column-${column}`}>
      <View style={styles.laneHeader}>
        <Text accessibilityRole="header" style={styles.laneTitle}>
          {t(`board.columns.${column}`)}
        </Text>
        <Text style={styles.secondary}>{agents.length}</Text>
      </View>
      <FlatList
        style={styles.laneList}
        contentContainerStyle={styles.cards}
        data={agents}
        keyExtractor={boardCardKey}
        renderItem={renderBoardCard}
        ListEmptyComponent={BoardEmptyLane}
      />
    </View>
  );
}

function BoardEmptyLane() {
  const { t } = useTranslation();
  return <Text style={styles.secondary}>{t("board.emptyColumn")}</Text>;
}

function boardCardKey(agent: AggregatedAgent) {
  return `${agent.serverId}:${agent.id}`;
}

function renderBoardCard({ item }: ListRenderItemInfo<AggregatedAgent>) {
  return <BoardCard agent={item} />;
}

const BoardCard = memo(function BoardCard({ agent }: { agent: AggregatedAgent }) {
  const { t } = useTranslation();
  const ProviderIcon = useProviderIcon(agent.provider, agent.serverId);
  const tasks = useSessionStore((state) =>
    state.sessions[agent.serverId]?.agentTasks.get(agent.id),
  );
  const remaining = useMemo(() => checklistPercentRemaining(tasks), [tasks]);
  const project = agent.projectPlacement?.projectName || agent.cwd;
  const workspace = agent.projectPlacement?.workspaceName;
  const location = workspace && workspace !== project ? `${project} / ${workspace}` : project;
  const progressFill = useMemo(() => {
    if (remaining === null) return null;
    const width: `${number}%` = `${100 - remaining}%`;
    return { width };
  }, [remaining]);

  const openAgent = useCallback(() => {
    navigateToAgent({
      serverId: agent.serverId,
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      pin: true,
    });
  }, [agent]);

  return (
    <PressHighlight
      accessibilityRole="button"
      onPress={openAgent}
      style={styles.card}
      highlightStyle={styles.cardHighlighted}
    >
      <View style={styles.cardTitleRow}>
        <DensityIcon icon={ProviderIcon} size="sm" color="foregroundMuted" />
        <Text style={styles.cardTitle} numberOfLines={2}>
          {agent.title || t("agentList.fallbackTitle")}
        </Text>
      </View>
      <Text style={styles.secondary} numberOfLines={1}>
        {location}
      </Text>
      <Text style={styles.secondary} numberOfLines={1}>
        {agent.serverLabel}
      </Text>
      {remaining !== null && (
        <View style={styles.progress}>
          <Text style={styles.secondary}>
            {t("board.checklistRemaining", { percent: remaining })}
          </Text>
          <View style={styles.progressTrack}>
            <View style={[styles.progressFill, progressFill]} />
          </View>
        </View>
      )}
    </PressHighlight>
  );
});

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 },
  loading: { flex: 1, alignItems: "center", justifyContent: "center" },
  hostWarning: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[3],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  scroll: { flex: 1, minHeight: 0 },
  board: { flexGrow: 1, gap: theme.spacing[3], padding: theme.spacing[4] },
  lane: {
    flex: 1,
    minWidth: 200,
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.borderRadius.lg,
  },
  laneHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
  },
  laneTitle: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  laneList: { flex: 1, minHeight: 0 },
  cards: {
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[3],
  },
  card: {
    backgroundColor: theme.colors.surface0,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    gap: theme.spacing[1],
    padding: theme.spacing[3],
  },
  cardHighlighted: { backgroundColor: theme.colors.surface2 },
  cardTitleRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  cardTitle: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  secondary: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  progress: { gap: theme.spacing[1], marginTop: theme.spacing[2] },
  progressTrack: {
    height: 3,
    overflow: "hidden",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  progressFill: { height: "100%", backgroundColor: theme.colors.accent },
}));
