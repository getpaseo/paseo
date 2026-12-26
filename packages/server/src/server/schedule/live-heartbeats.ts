import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { LiveHeartbeatCollection } from "@getpaseo/protocol/sync/resources";
import { createMemoryCollectionBackend, type MemoryCollectionBackend } from "../sync/index.js";
import type { ScheduleService } from "./service.js";

export type LiveHeartbeatsBackend = MemoryCollectionBackend<
  Record<string, never>,
  ScheduleSummary,
  null
> & {
  /** Target agent ID remembered for a live or recently removed heartbeat, for scoped filtering. */
  agentIdFor(scheduleId: string): string | undefined;
};

const HOST_PARTITION: Record<string, never> = {};
// Matches VersionedCollection's default maxTombstones so catch-up removals stay resolvable.
const MAX_TRACKED_AGENT_IDS = 5_000;

/**
 * The host's live (`active` and `paused`) agent heartbeats as a synced collection.
 * Reads only live agent summaries (never cloning completed schedules or run history), ignores
 * `new-agent` writes, and remembers target agent IDs so scoped sessions filter removals cleanly.
 */
export function createLiveHeartbeatsBackend(options: {
  scheduleService: Pick<ScheduleService, "listLiveAgentHeartbeats" | "onChange">;
  maxTrackedAgentIds?: number;
  onError?: (error: unknown) => void;
}): LiveHeartbeatsBackend {
  const { scheduleService, onError } = options;
  const maxTrackedAgentIds = options.maxTrackedAgentIds ?? MAX_TRACKED_AGENT_IDS;
  const agentIdByScheduleId = new Map<string, string>();

  const rememberAgentId = (scheduleId: string, agentId: string): void => {
    agentIdByScheduleId.delete(scheduleId);
    agentIdByScheduleId.set(scheduleId, agentId);
    while (agentIdByScheduleId.size > maxTrackedAgentIds) {
      const oldest = agentIdByScheduleId.keys().next().value;
      if (oldest === undefined) break;
      agentIdByScheduleId.delete(oldest);
    }
  };

  const backend = createMemoryCollectionBackend({
    resource: LiveHeartbeatCollection,
    read: async () => {
      const items = await scheduleService.listLiveAgentHeartbeats();
      for (const item of items) {
        if (item.target.type === "agent") {
          rememberAgentId(item.id, item.target.agentId);
        }
      }
      return { items, meta: null };
    },
    onChange: (notify) =>
      scheduleService.onChange((schedule) => {
        if (schedule.target.type !== "agent") return;
        rememberAgentId(schedule.id, schedule.target.agentId);
        notify(HOST_PARTITION);
      }),
    ...(onError ? { onError: (error) => onError(error) } : {}),
  });

  return {
    ...backend,
    agentIdFor: (scheduleId) => agentIdByScheduleId.get(scheduleId),
    close() {
      agentIdByScheduleId.clear();
      backend.close();
    },
  };
}
