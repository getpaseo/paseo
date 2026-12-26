import type { ScheduleSummary, StoredSchedule } from "@getpaseo/protocol/schedule/types";
import { LiveHeartbeatCollection } from "@getpaseo/protocol/sync/resources";
import { createMemoryCollectionBackend, type MemoryCollectionBackend } from "../sync/index.js";
import type { ScheduleService } from "./service.js";

export type LiveHeartbeatsBackend = MemoryCollectionBackend<
  Record<string, never>,
  ScheduleSummary,
  null
>;

const HOST_PARTITION: Record<string, never> = {};

function toScheduleSummary(schedule: StoredSchedule): ScheduleSummary {
  const { runs: _runs, ...summary } = schedule;
  return summary;
}

function isLiveAgentHeartbeat(schedule: StoredSchedule): boolean {
  return schedule.target.type === "agent" && schedule.status !== "completed";
}

/**
 * The host's live (`active` and `paused`) agent heartbeats as a synced collection.
 * Ignores `new-agent` schedules and drops completed or deleted heartbeats automatically.
 */
export function createLiveHeartbeatsBackend(options: {
  scheduleService: Pick<ScheduleService, "list" | "onChange">;
  onError?: (error: unknown) => void;
}): LiveHeartbeatsBackend {
  const { scheduleService, onError } = options;
  return createMemoryCollectionBackend({
    resource: LiveHeartbeatCollection,
    read: async () => {
      const schedules = await scheduleService.list();
      return {
        items: schedules.filter(isLiveAgentHeartbeat).map(toScheduleSummary),
        meta: null,
      };
    },
    onChange: (notify) =>
      scheduleService.onChange((schedule) => {
        if (schedule.target.type !== "agent") return;
        notify(HOST_PARTITION);
      }),
    ...(onError ? { onError: (error) => onError(error) } : {}),
  });
}
