import { router } from "expo-router";
import { useCallback, useEffect, useEffectEvent, useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { ComposerTrackPill, ComposerTrackRow } from "@/composer/tracks";
import { Button } from "@/components/ui/button";
import { useScheduleMutations } from "@/hooks/use-schedule-mutations";
import { useSchedules } from "@/hooks/use-schedules";
import { useSessionStore } from "@/stores/session-store";
import { buildSchedulesRoute } from "@/utils/host-routes";
import { formatCadence, resolveScheduleTitle } from "@/utils/schedule-format";
import type { AggregatedSchedule } from "./aggregated-schedules";
import {
  formatScheduleRunTime,
  selectAgentSchedules,
  summarizeAgentSchedules,
} from "./agent-schedules";

/**
 * The agent's schedules, beside its other tracks. A schedule sends the agent a prompt at a set
 * time; between runs the agent is idle and can be talked to, so this pill carries no running or
 * waiting mark, only when the next run is.
 */
export function AgentSchedulesTrack({
  serverId,
  agentId,
}: {
  serverId: string;
  agentId: string;
}): ReactElement | null {
  const { t } = useTranslation();
  const { loadState, refetch } = useSchedules();
  const schedules = useMemo(
    () =>
      loadState.status === "loaded"
        ? selectAgentSchedules(loadState.data, { serverId, agentId })
        : [],
    [agentId, loadState, serverId],
  );
  // A run starts and ends a turn, and moves the next run along: refresh when the turn changes.
  const agentStatus = useSessionStore((state) => {
    const session = state.sessions[serverId];
    return (session?.agents.get(agentId) ?? session?.agentDetails.get(agentId))?.status;
  });
  const hasSchedules = schedules.length > 0;
  const refreshSchedules = useEffectEvent(() => {
    if (hasSchedules) refetch();
  });
  useEffect(() => {
    refreshSchedules();
  }, [agentStatus]);
  const openSchedules = useCallback(() => router.push(buildSchedulesRoute()), []);

  if (!hasSchedules) return null;
  const summary = summarizeAgentSchedules(schedules);
  const countText =
    summary.count === 1
      ? t("message.agentSchedules.pillOne")
      : t("message.agentSchedules.pillMany", { count: summary.count });
  const whenText = summary.nextRunAt
    ? t("message.agentSchedules.next", {
        time: formatScheduleRunTime(new Date(summary.nextRunAt)),
      })
    : t("message.agentSchedules.paused");

  return (
    <ComposerTrackPill
      testID="agent-schedules"
      panelTitle={t("message.agentSchedules.title")}
      segments={[{ bucket: null, text: `${countText} · ${whenText}` }]}
    >
      {schedules.map((schedule) => (
        <AgentScheduleRow key={schedule.id} schedule={schedule} />
      ))}
      <ComposerTrackRow onPress={openSchedules} testID="agent-schedules-manage">
        <Text style={styles.title}>{t("message.agentSchedules.manage")}</Text>
      </ComposerTrackRow>
    </ComposerTrackPill>
  );
}

function AgentScheduleRow({ schedule }: { schedule: AggregatedSchedule }): ReactElement {
  const { t } = useTranslation();
  const { pauseSchedule, resumeSchedule, runScheduleNow, isPausing, isResuming, isRunningNow } =
    useScheduleMutations({ serverId: schedule.serverId });
  const paused = schedule.status === "paused";
  const when =
    !paused && schedule.nextRunAt
      ? t("message.agentSchedules.next", {
          time: formatScheduleRunTime(new Date(schedule.nextRunAt)),
        })
      : t("message.agentSchedules.paused");
  const title = resolveScheduleTitle(schedule);
  const runNow = useCallback(() => {
    void runScheduleNow(schedule.id);
  }, [runScheduleNow, schedule.id]);
  const togglePaused = useCallback(() => {
    void (paused ? resumeSchedule(schedule.id) : pauseSchedule(schedule.id));
  }, [pauseSchedule, paused, resumeSchedule, schedule.id]);

  return (
    <ComposerTrackRow>
      <View style={styles.row} testID={`agent-schedule-${schedule.id}`}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.facts}>
          {formatCadence(schedule.cadence)} · {when}
        </Text>
      </View>
      {paused ? null : (
        <Button
          variant="ghost"
          size="sm"
          accessibilityLabel={`${t("message.agentSchedules.runNow")} ${title}`}
          disabled={isRunningNow}
          onPress={runNow}
        >
          {t("message.agentSchedules.runNow")}
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        accessibilityLabel={`${t(
          paused ? "message.agentSchedules.resume" : "message.agentSchedules.pause",
        )} ${title}`}
        disabled={isPausing || isResuming}
        onPress={togglePaused}
      >
        {t(paused ? "message.agentSchedules.resume" : "message.agentSchedules.pause")}
      </Button>
    </ComposerTrackRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { flexGrow: 1, flexShrink: 1, flexBasis: "auto", minWidth: 0 },
  title: { fontSize: theme.fontSize.base, color: theme.colors.foreground },
  facts: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
