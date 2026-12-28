import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

type TimelineClient = Pick<DaemonClient, "fetchAgentTimeline">;
type TimelineRequest = Parameters<TimelineClient["fetchAgentTimeline"]>[1];
type TimelinePage = Awaited<ReturnType<TimelineClient["fetchAgentTimeline"]>>;

const inFlightByClient = new WeakMap<object, Map<string, Promise<TimelinePage>>>();

export interface TimelineReadOptions {
  /**
   * Send a new request even when an identical one is in flight. The host may have read the answer
   * to that one before whatever this read is for.
   */
  fresh?: boolean;
}

/** Identical reads in flight share one answer. */
export function fetchAgentTimelineOnce(
  client: TimelineClient,
  agentId: string,
  request: TimelineRequest,
  options?: TimelineReadOptions,
): Promise<TimelinePage> {
  let inFlight = inFlightByClient.get(client);
  if (!inFlight) {
    inFlight = new Map();
    inFlightByClient.set(client, inFlight);
  }

  const key = `${agentId}:${JSON.stringify(request)}`;
  const existing = inFlight.get(key);
  if (existing && !options?.fresh) return existing;

  const fetch = client.fetchAgentTimeline(agentId, request);
  inFlight.set(key, fetch);
  const clear = () => {
    if (inFlight.get(key) === fetch) inFlight.delete(key);
  };
  void fetch.then(clear, clear);
  return fetch;
}
