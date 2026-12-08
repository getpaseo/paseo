import { formatTimeOfDay, localCalendarDaysBetween } from "@/utils/time";
import type { AggregatedSchedule } from "./aggregated-schedules";

/**
 * The schedules that send prompts to one agent. An agent's schedules are part of how it is set
 * up, not work it is doing: between runs the agent is idle and can be talked to.
 */
export function selectAgentSchedules(
  schedules: readonly AggregatedSchedule[],
  target: { serverId: string; agentId: string },
): AggregatedSchedule[] {
  return schedules
    .filter(
      (schedule) =>
        schedule.serverId === target.serverId &&
        schedule.target.type === "agent" &&
        schedule.target.agentId === target.agentId &&
        schedule.status !== "completed",
    )
    .sort(compareByNextRun);
}

function compareByNextRun(left: AggregatedSchedule, right: AggregatedSchedule): number {
  const leftNext = nextRunTime(left);
  const rightNext = nextRunTime(right);
  if (leftNext !== rightNext) return leftNext - rightNext;
  return left.createdAt.localeCompare(right.createdAt);
}

function nextRunTime(schedule: AggregatedSchedule): number {
  if (schedule.status !== "active" || !schedule.nextRunAt) return Number.POSITIVE_INFINITY;
  const time = Date.parse(schedule.nextRunAt);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

export interface AgentSchedulesSummary {
  count: number;
  /** The soonest run among active schedules, or null when every schedule is paused. */
  nextRunAt: string | null;
}

/** Expects schedules from {@link selectAgentSchedules}, which puts the soonest run first. */
export function summarizeAgentSchedules(
  schedules: readonly AggregatedSchedule[],
): AgentSchedulesSummary {
  const soonest = schedules.find((schedule) => Number.isFinite(nextRunTime(schedule)));
  return { count: schedules.length, nextRunAt: soonest?.nextRunAt ?? null };
}

/**
 * When a schedule runs next, in the device's locale and clock: "8:00 AM" later today,
 * "Wed 8:00 AM" within the week, "14 Dec, 8:00 AM" after that.
 */
export function formatScheduleRunTime(date: Date, now: Date = new Date()): string {
  const time = formatTimeOfDay(date);
  const daysAhead = localCalendarDaysBetween(now, date);
  if (daysAhead <= 0) return time;
  if (daysAhead < 7) {
    return `${date.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  }
  const day = date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `${day}, ${time}`;
}
