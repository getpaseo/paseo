import type {
  AgentStreamEventPayload,
  ProviderSubagentDescriptorPayload,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { create } from "zustand";
import { applyStreamEvent } from "@/types/stream";
import {
  processTimelineResponse,
  processAgentStreamEvent,
  type TimelineCursor,
} from "@/timeline/session-stream-reducers";
import type { StreamItem } from "@/types/stream";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";

import { providerRunningDescendants, providerSubagentKey } from "./activity";

export interface ProviderSubagentTimelineState {
  tail: StreamItem[];
  head: StreamItem[];
  epoch: string | null;
  lastSeq: number;
  hasOlder: boolean;
  cursor: TimelineCursor | undefined;
  needsRefresh: boolean;
}

interface ProviderSubagentState {
  descriptors: Map<string, ProviderSubagentDescriptorPayload>;
  timelines: Map<string, ProviderSubagentTimelineState>;
  hiddenFromTrack: Set<string>;
  /** Parents whose list this client asked for, so a resubscribed update feed can catch them up. */
  trackedParents: Set<string>;
  trackParent(serverId: string, parentAgentId: string): void;
  hideFromTrack(serverId: string, parentAgentId: string, subagentIds: readonly string[]): void;
  replaceList(
    serverId: string,
    parentAgentId: string,
    subagents: ProviderSubagentDescriptorPayload[],
  ): void;
  applyUpdate(
    serverId: string,
    payload: Extract<
      SessionOutboundMessage,
      { type: "agent.provider_subagents.update" }
    >["payload"],
  ): void;
  replaceTimeline(
    serverId: string,
    payload: Extract<
      SessionOutboundMessage,
      { type: "agent.provider_subagents.timeline.get.response" }
    >["payload"],
  ): void;
}

export { providerSubagentKey } from "./activity";

export function providerSubagentLifecycleStatus(
  status: ProviderSubagentDescriptorPayload["status"],
): AgentLifecycleStatus {
  if (status === "running") return "running";
  if (status === "failed") return "error";
  return "idle";
}

type ProviderSubagentListClient = Pick<DaemonClient, "listProviderSubagents">;

const hydratedParents = new WeakMap<ProviderSubagentListClient, Map<string, Promise<void>>>();
const pendingListRequests = new WeakMap<ProviderSubagentListClient, Map<string, Promise<void>>>();

/** Cold-load each observed managed subtree once per connection; reconnect uses trackedParents. */
export async function hydrateProviderSubagents(
  client: ProviderSubagentListClient,
  serverId: string,
  parentAgentIds: readonly string[],
): Promise<void> {
  let hydrated = hydratedParents.get(client);
  if (!hydrated) {
    hydrated = new Map();
    hydratedParents.set(client, hydrated);
  }
  const requests = parentAgentIds.map((parentAgentId) => {
    const key = `${serverId}\0${parentAgentId}`;
    const existing = pendingListRequests.get(client)?.get(key) ?? hydrated.get(key);
    if (existing) return existing;
    const request = refreshProviderSubagents(client, serverId, parentAgentId);
    hydrated.set(key, request);
    return request;
  });
  await Promise.all(requests);
}

export function refreshProviderSubagents(
  client: ProviderSubagentListClient,
  serverId: string,
  parentAgentId: string,
): Promise<void> {
  const requestKey = `${serverId}\0${parentAgentId}`;
  let clientRequests = pendingListRequests.get(client);
  if (!clientRequests) {
    clientRequests = new Map();
    pendingListRequests.set(client, clientRequests);
  }
  const pending = clientRequests.get(requestKey);
  if (pending) return pending;

  useProviderSubagentStore.getState().trackParent(serverId, parentAgentId);
  const request = client
    .listProviderSubagents(parentAgentId)
    .then((payload) => {
      useProviderSubagentStore.getState().replaceList(serverId, parentAgentId, payload.subagents);
      return undefined;
    })
    .catch((error: unknown) => {
      // A failed reconnect snapshot makes the earlier successful list unsafe for bulk archive.
      hydratedParents.get(client)?.delete(requestKey);
      throw error;
    })
    .finally(() => {
      clientRequests?.delete(requestKey);
    });
  clientRequests.set(requestKey, request);
  return request;
}

function parentPrefix(serverId: string, parentAgentId: string): string {
  return `${serverId}\0${parentAgentId}\0`;
}

/**
 * Updates are not replayed across a reconnect, so a child that finished or started while the
 * update feed was down stays stale until its parent is listed again. Call this once the feed has
 * resubscribed, so every update after the list is delivered.
 */
export async function resyncProviderSubagents(
  client: ProviderSubagentListClient,
  serverId: string,
): Promise<void> {
  const serverPrefix = `${serverId}\0`;
  const parentAgentIds = [...useProviderSubagentStore.getState().trackedParents]
    .filter((key) => key.startsWith(serverPrefix))
    .map((key) => key.slice(serverPrefix.length, -1));
  await Promise.all(
    parentAgentIds.map((parentAgentId) =>
      // A parent that was archived meanwhile has nothing left to catch up.
      refreshProviderSubagents(client, serverId, parentAgentId).catch(() => undefined),
    ),
  );
}

const EMPTY_TIMELINE: ProviderSubagentTimelineState = {
  tail: [],
  head: [],
  epoch: null,
  lastSeq: 0,
  hasOlder: false,
  cursor: undefined,
  needsRefresh: false,
};

function providerSubagentTerminalEvent(
  subagent: ProviderSubagentDescriptorPayload,
): AgentStreamEventPayload | null {
  if (subagent.status === "running") {
    return null;
  }
  if (subagent.status === "failed") {
    return { type: "turn_failed", provider: subagent.provider, error: "Subagent failed" };
  }
  if (subagent.status === "canceled") {
    return { type: "turn_canceled", provider: subagent.provider, reason: "canceled" };
  }
  return { type: "turn_completed", provider: subagent.provider };
}

function settleTimeline(
  timeline: ProviderSubagentTimelineState,
  descriptor?: ProviderSubagentDescriptorPayload,
): ProviderSubagentTimelineState {
  const event = descriptor ? providerSubagentTerminalEvent(descriptor) : null;
  if (!event || !descriptor) return timeline;
  return {
    ...timeline,
    ...applyStreamEvent({
      tail: timeline.tail,
      head: timeline.head,
      event,
      timestamp: new Date(descriptor.updatedAt),
    }),
  };
}

export const useProviderSubagentStore = create<ProviderSubagentState>((set) => ({
  descriptors: new Map(),
  timelines: new Map(),
  hiddenFromTrack: new Set(),
  trackedParents: new Set(),
  trackParent(serverId, parentAgentId) {
    set((state) => {
      const prefix = parentPrefix(serverId, parentAgentId);
      if (state.trackedParents.has(prefix)) return state;
      return { trackedParents: new Set(state.trackedParents).add(prefix) };
    });
  },
  hideFromTrack(serverId, parentAgentId, subagentIds) {
    set((state) => {
      const hiddenFromTrack = new Set(state.hiddenFromTrack);
      const runningDescendants = providerRunningDescendants(state.descriptors);
      for (const subagentId of subagentIds) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        if (state.descriptors.get(key)?.status !== "running" && !runningDescendants.has(key))
          hiddenFromTrack.add(key);
      }
      return { hiddenFromTrack };
    });
  },
  replaceList(serverId, parentAgentId, subagents) {
    set((state) => {
      const prefix = parentPrefix(serverId, parentAgentId);
      const descriptors = new Map(
        [...state.descriptors].filter(([key]) => !key.startsWith(prefix)),
      );
      const hiddenFromTrack = new Set(state.hiddenFromTrack);
      for (const subagent of subagents) {
        const key = providerSubagentKey(serverId, parentAgentId, subagent.id);
        descriptors.set(key, subagent);
        if (subagent.status === "running") {
          hiddenFromTrack.delete(key);
        }
      }
      for (const key of providerRunningDescendants(descriptors)) hiddenFromTrack.delete(key);
      const retainedKeys = new Set(descriptors.keys());
      const timelines = new Map(
        [...state.timelines].filter(([key]) => !key.startsWith(prefix) || retainedKeys.has(key)),
      );
      for (const subagent of subagents) {
        const key = providerSubagentKey(serverId, parentAgentId, subagent.id);
        const current = timelines.get(key);
        const previous = state.descriptors.get(key);
        if (current && previous?.status !== subagent.status) {
          timelines.set(key, settleTimeline(current, subagent));
        }
      }
      return { descriptors, timelines, hiddenFromTrack };
    });
  },
  applyUpdate(serverId, payload) {
    set((state) => {
      if (payload.kind === "upsert") {
        const key = providerSubagentKey(
          serverId,
          payload.subagent.parentAgentId,
          payload.subagent.id,
        );
        const descriptors = new Map(state.descriptors);
        const hiddenFromTrack = new Set(state.hiddenFromTrack);
        const previous = descriptors.get(key);
        descriptors.set(key, payload.subagent);
        if (payload.subagent.status === "running") {
          hiddenFromTrack.delete(key);
        }
        for (const ancestorKey of providerRunningDescendants(descriptors))
          hiddenFromTrack.delete(ancestorKey);
        let timelines = state.timelines;
        const current = state.timelines.get(key);
        if (current && previous?.status !== payload.subagent.status) {
          timelines = new Map(state.timelines);
          timelines.set(key, settleTimeline(current, payload.subagent));
        }
        return { descriptors, timelines, hiddenFromTrack };
      }
      if (payload.kind === "remove") {
        const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
        const descriptors = new Map(state.descriptors);
        descriptors.delete(key);
        const timelines = new Map(state.timelines);
        timelines.delete(key);
        return { descriptors, timelines };
      }
      const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
      const existing = state.timelines.get(key);
      if (existing?.epoch && existing.epoch !== payload.epoch) {
        return state;
      }
      const current = existing ?? EMPTY_TIMELINE;
      if (payload.seq <= current.lastSeq) {
        return state;
      }
      const next = processAgentStreamEvent({
        currentTail: current.tail,
        currentHead: current.head,
        currentCursor: current.cursor,
        hasAuthoritativeBaseline: current.cursor !== undefined,
        event: { type: "timeline", provider: payload.provider, item: payload.item },
        timestamp: new Date(payload.timestamp),
        seq: payload.seq,
        epoch: payload.epoch,
      });
      const timelines = new Map(state.timelines);
      timelines.set(
        key,
        settleTimeline(
          {
            tail: next.tail,
            head: next.head,
            epoch: payload.epoch,
            lastSeq: payload.seq,
            cursor: next.cursor ?? current.cursor,
            hasOlder: current.hasOlder,
            needsRefresh:
              current.needsRefresh || next.sideEffects.some((effect) => effect.type === "catch_up"),
          },
          state.descriptors.get(key),
        ),
      );
      return { timelines };
    });
  },
  replaceTimeline(serverId, payload) {
    const provider = payload.provider;
    if (!provider) {
      return;
    }
    set((state) => {
      const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
      const existing = state.timelines.get(key);
      const current = existing ?? EMPTY_TIMELINE;
      // Normalize optional wire metadata at the child timeline boundary. Legacy
      // notices are complete singleton items; history always comes from a projected host.
      const entries = payload.rows.map((row) => ({
        ...row,
        provider,
        seqStart: row.seqStart ?? row.seq,
        seqEnd: row.seqEnd ?? row.seq,
      }));
      const result = processTimelineResponse({
        payload: {
          ...payload,
          agentId: payload.subagentId,
          projection: "projected",
          startCursor:
            payload.startCursor ??
            (entries.length ? { seq: Math.min(...entries.map((entry) => entry.seqStart)) } : null),
          endCursor:
            payload.endCursor ??
            (entries.length ? { seq: Math.max(...entries.map((entry) => entry.seqEnd)) } : null),
          entries,
        },
        currentTail: current.tail,
        currentHead: current.head,
        currentCursor: current.cursor,
        isInitializing: current.cursor === undefined,
        hasActiveInitDeferred: current.cursor === undefined,
        initRequestDirection: "tail",
        sendingClientMessageIds: [],
      });
      const timelines = new Map(state.timelines);
      timelines.set(
        key,
        settleTimeline(
          {
            tail: result.tail,
            head: result.head,
            epoch: payload.epoch,
            lastSeq:
              payload.reset || current.epoch !== payload.epoch
                ? (result.cursor?.endSeq ?? 0)
                : Math.max(current.lastSeq, result.cursor?.endSeq ?? 0),
            cursor: result.cursor ?? undefined,
            hasOlder:
              result.older === "unchanged" ? current.hasOlder : result.older === "available",
            needsRefresh:
              result.sideEffects.some((effect) => effect.type === "catch_up") &&
              (payload.hasNewer || current.lastSeq > (result.cursor?.endSeq ?? 0)),
          },
          state.descriptors.get(key),
        ),
      );
      return { timelines };
    });
  },
}));

/** Owns child history bootstrap and recovery while a pane observes the child. */
export async function loadOlderProviderSubagentTimeline({
  client,
  serverId,
  parentAgentId,
  subagentId,
  limit,
}: {
  client: Pick<DaemonClient, "fetchProviderSubagentTimeline">;
  serverId: string;
  parentAgentId: string;
  subagentId: string;
  limit: number;
}): Promise<boolean> {
  const timeline = useProviderSubagentStore
    .getState()
    .timelines.get(providerSubagentKey(serverId, parentAgentId, subagentId));
  const seq = timeline?.cursor?.startSeq;
  if (!timeline?.hasOlder || !timeline.epoch || seq == null) return false;
  const payload = await client.fetchProviderSubagentTimeline(parentAgentId, subagentId, {
    direction: "before",
    cursor: { epoch: timeline.epoch, seq },
    limit,
    timeout: 10_000,
  });
  if (payload.error) return false;
  useProviderSubagentStore.getState().replaceTimeline(serverId, payload);
  return true;
}

export function observeProviderSubagentTimeline({
  client,
  serverId,
  parentAgentId,
  subagentId,
  limit,
  reportError,
}: {
  client: Pick<DaemonClient, "fetchProviderSubagentTimeline">;
  serverId: string;
  parentAgentId: string;
  subagentId: string;
  limit: number;
  reportError: (error: unknown) => void;
}): () => void {
  const key = providerSubagentKey(serverId, parentAgentId, subagentId);
  let active = true;
  let fetching = false;
  const refresh = async () => {
    if (!active || fetching) return;
    fetching = true;
    let succeeded = false;
    try {
      const payload = await client.fetchProviderSubagentTimeline(parentAgentId, subagentId, {
        direction: "tail",
        limit,
      });
      if (active) useProviderSubagentStore.getState().replaceTimeline(serverId, payload);
      succeeded = true;
    } catch (error) {
      // A later stream update or reopening the pane retries a disconnected read.
      if (!(error instanceof DaemonConnectionError)) throw error;
    } finally {
      fetching = false;
      if (
        succeeded &&
        active &&
        useProviderSubagentStore.getState().timelines.get(key)?.needsRefresh
      )
        requestRefresh();
    }
  };
  const requestRefresh = () => {
    void refresh().catch(reportError);
  };
  const unsubscribe = useProviderSubagentStore.subscribe((state) => {
    if (state.timelines.get(key)?.needsRefresh) requestRefresh();
  });
  requestRefresh();
  return () => {
    active = false;
    unsubscribe();
  };
}
