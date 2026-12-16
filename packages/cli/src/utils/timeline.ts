import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { createDaemonConnectionLostError, isDaemonConnectionLostError } from "./wait-for-stop.js";

export const LIVE_HISTORY_FETCH_TIMEOUT_MS = 2_000;

interface FetchProjectedTimelineItemsInput {
  client: Pick<DaemonClient, "fetchAgentTimeline">;
  agentId: string;
  timeoutMs?: number;
  sinceTimestampMs?: number;
}

export async function fetchProjectedTimelineItems(
  input: FetchProjectedTimelineItemsInput,
): Promise<AgentTimelineItem[]> {
  const timeline = await input.client.fetchAgentTimeline(input.agentId, {
    direction: "tail",
    limit: 0,
    projection: "projected",
    timeout: input.timeoutMs,
  });
  let entries = timeline.entries;
  const sinceTimestampMs = input.sinceTimestampMs;
  if (sinceTimestampMs !== undefined) {
    entries = entries.filter((entry) => Date.parse(entry.timestamp) >= sinceTimestampMs);
  }
  return entries.map((entry) => entry.item);
}

/**
 * Fetch initial timeline history for streaming commands while racing against
 * stop/disconnect. Disconnect errors propagate cleanly without a warning;
 * timeouts and other transient history errors warn and fall back to empty.
 */
export async function fetchLiveTimelineHistory(
  input: FetchProjectedTimelineItemsInput,
  stopped: Promise<void>,
): Promise<AgentTimelineItem[] | null> {
  let finished = false;
  try {
    const result = await Promise.race([
      fetchProjectedTimelineItems(input).catch((error: unknown) => {
        if (finished) return [];
        if (isDaemonConnectionLostError(error)) {
          throw createDaemonConnectionLostError();
        }
        console.warn("Warning: failed to fetch existing timeline", error);
        return [];
      }),
      stopped,
    ]);
    return result ?? null;
  } finally {
    finished = true;
  }
}
