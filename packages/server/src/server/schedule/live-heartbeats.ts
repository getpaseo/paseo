import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { LiveHeartbeatCollection } from "@getpaseo/protocol/sync/resources";
import { createMemoryCollectionBackend, type MemoryCollectionBackend } from "../sync/index.js";
import type { ScheduleService } from "./service.js";

export type LiveHeartbeatsBackend = MemoryCollectionBackend<
  Record<string, never>,
  ScheduleSummary,
  null
>;

const HOST_PARTITION: Record<string, never> = {};

/**
 * The host's live (`active` and `paused`) agent heartbeats as a synced collection.
 * Reads only live agent summaries (never cloning completed schedules or run history) and ignores
 * `new-agent` writes.
 */
export function createLiveHeartbeatsBackend(options: {
  scheduleService: Pick<ScheduleService, "listLiveAgentHeartbeats" | "onChange">;
  onError?: (error: unknown) => void;
}): LiveHeartbeatsBackend {
  const { scheduleService, onError } = options;
  return createMemoryCollectionBackend({
    resource: LiveHeartbeatCollection,
    read: async () => ({
      items: await scheduleService.listLiveAgentHeartbeats(),
      meta: null,
    }),
    onChange: (notify) =>
      scheduleService.onChange((schedule) => {
        if (schedule.target.type !== "agent") return;
        notify(HOST_PARTITION);
      }),
    ...(onError ? { onError: (error) => onError(error) } : {}),
  });
}
