import type {
  AgentStreamEventPayload,
  ProviderSubagentDescriptorPayload,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { create } from "zustand";
import {
  getProviderSubagentDescriptor,
  replaceProviderDescriptorBucket,
  updateProviderDescriptor,
  removeProviderDescriptor,
  type ProviderDescriptors,
  parentPrefix,
  providerSubagentKey,
} from "./provider-index";
import { applyStreamEvent } from "@/types/stream";
import {
  processTimelineResponse,
  processAgentStreamEvent,
  type TimelineCursor,
} from "@/timeline/session-stream-reducers";
import type { StreamItem } from "@/types/stream";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";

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
  descriptors: ProviderDescriptors;
  timelines: Map<string, ProviderSubagentTimelineState>;
  hiddenFromTrack: Set<string>;
  pendingArchivedIds: Set<string>;
  archiveFenceByParent: Map<string, number>;
  /** Parents a mounted observer is showing, so a resubscribed update feed catches them up. */
  trackedParents: Set<string>;
  /** Number of mounted observers behind each entry in `trackedParents`. */
  trackedParentCounts: Map<string, number>;
  trackParent(serverId: string, parentAgentId: string): void;
  untrackParent(serverId: string, parentAgentId: string): void;
  hideFromTrack(serverId: string, parentAgentId: string, subagentIds: readonly string[]): void;
  markPendingArchive(serverId: string, parentAgentId: string, subagentIds: readonly string[]): void;
  confirmArchived(
    serverId: string,
    parentAgentId: string,
    archived: ReadonlyArray<{ subagentId: string; archivedAt: string }>,
  ): void;
  rollbackPendingArchive(
    serverId: string,
    parentAgentId: string,
    subagentIds: readonly string[],
  ): void;
  replaceList(
    serverId: string,
    parentAgentId: string,
    subagents: ProviderSubagentDescriptorPayload[],
    options?: { expectedArchiveFence?: number },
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

export { providerSubagentKey } from "./provider-index";

export function providerSubagentLifecycleStatus(
  status: ProviderSubagentDescriptorPayload["status"],
): AgentLifecycleStatus {
  if (status === "running") return "running";
  if (status === "failed") return "error";
  return "idle";
}

type ProviderSubagentListClient = Pick<DaemonClient, "listProviderSubagents">;

const pendingListRequests = new WeakMap<ProviderSubagentListClient, Map<string, Promise<void>>>();

export function refreshProviderSubagents(
  client: ProviderSubagentListClient,
  serverId: string,
  parentAgentId: string,
  options?: { track?: boolean },
): Promise<void> {
  // A mounted observer owns one reference; resync passes `track: false` so catching up never
  // extends how long a parent stays tracked.
  if (options?.track !== false) {
    useProviderSubagentStore.getState().trackParent(serverId, parentAgentId);
  }
  const requestKey = `${serverId}\0${parentAgentId}`;
  let clientRequests = pendingListRequests.get(client);
  if (!clientRequests) {
    clientRequests = new Map();
    pendingListRequests.set(client, clientRequests);
  }
  const pending = clientRequests.get(requestKey);
  if (pending) return pending;

  const expectedArchiveFence =
    useProviderSubagentStore
      .getState()
      .archiveFenceByParent.get(parentPrefix(serverId, parentAgentId)) ?? 0;
  const request = client
    .listProviderSubagents(parentAgentId)
    .then((payload) => {
      useProviderSubagentStore
        .getState()
        .replaceList(serverId, parentAgentId, payload.subagents, { expectedArchiveFence });
      return undefined;
    })
    .finally(() => {
      clientRequests?.delete(requestKey);
    });
  clientRequests.set(requestKey, request);
  return request;
}

/**
 * Updates are not replayed across a reconnect, so a child that finished or started while the
 * update feed was down stays stale until its parent is listed again. Call this once the feed has
 * resubscribed, so every update after the list is delivered.
 *
 * Only parents a mounted pane is still showing are listed: each list request resumes the parent
 * on the daemon, and a chat nobody is looking at catches up when its pane mounts again. Resync
 * never adds a reference of its own.
 */
export async function resyncProviderSubagents(
  client: ProviderSubagentListClient,
  serverId: string,
): Promise<void> {
  const serverPrefix = `${serverId}\0`;
  const state = useProviderSubagentStore.getState();
  const parentAgentIds = [...state.trackedParents]
    .filter((key) => key.startsWith(serverPrefix))
    .filter((key) => (state.trackedParentCounts.get(key) ?? 1) > 0)
    .map((key) => key.slice(serverPrefix.length, -1));
  await Promise.all(
    parentAgentIds.map((parentAgentId) =>
      // A parent that was archived meanwhile has nothing left to catch up.
      refreshProviderSubagents(client, serverId, parentAgentId, { track: false }).catch(
        () => undefined,
      ),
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

function bumpArchiveFence(
  archiveFenceByParent: Map<string, number>,
  serverId: string,
  parentAgentId: string,
): Map<string, number> {
  const next = new Map(archiveFenceByParent);
  const prefix = parentPrefix(serverId, parentAgentId);
  next.set(prefix, (next.get(prefix) ?? 0) + 1);
  return next;
}

function mergeTimelineDescriptor(
  existing: ProviderSubagentDescriptorPayload | undefined,
  incoming: ProviderSubagentDescriptorPayload,
): ProviderSubagentDescriptorPayload {
  if (!existing) return incoming;
  if (incoming.updatedAt < existing.updatedAt) {
    return existing;
  }
  if (incoming.updatedAt > existing.updatedAt) {
    return incoming;
  }
  if (existing.status === "running" && existing.archivedAt == null && incoming.archivedAt != null) {
    return existing;
  }
  if (existing.archivedAt != null && incoming.archivedAt == null && incoming.status !== "running") {
    return existing;
  }
  return incoming;
}

function applyTimelineDescriptor(
  state: ProviderSubagentState,
  serverId: string,
  parentAgentId: string,
  key: string,
  incoming: ProviderSubagentDescriptorPayload | null | undefined,
) {
  if (!incoming) {
    return {
      descriptors: state.descriptors,
      pendingArchivedIds: state.pendingArchivedIds,
      archiveFenceByParent: state.archiveFenceByParent,
    };
  }
  const nextDescriptor = mergeTimelineDescriptor(
    getProviderSubagentDescriptor(state.descriptors, key),
    incoming,
  );
  const descriptors = updateProviderDescriptor(state.descriptors, key, nextDescriptor);
  let pendingArchivedIds = state.pendingArchivedIds;
  let archiveFenceByParent = state.archiveFenceByParent;
  if (nextDescriptor.archivedAt != null) {
    if (pendingArchivedIds.has(key)) {
      pendingArchivedIds = new Set(pendingArchivedIds);
      pendingArchivedIds.delete(key);
    }
    archiveFenceByParent = bumpArchiveFence(archiveFenceByParent, serverId, parentAgentId);
  }
  return { descriptors, pendingArchivedIds, archiveFenceByParent };
}

function retainListedTimelines(
  timelines: Map<string, ProviderSubagentTimelineState>,
  prefix: string,
  bucket: ReadonlyMap<string, ProviderSubagentDescriptorPayload>,
  previousBucket?: ReadonlyMap<string, ProviderSubagentDescriptorPayload>,
): Map<string, ProviderSubagentTimelineState> {
  const next = new Map(
    [...timelines].filter(([key]) => !key.startsWith(prefix) || bucket.has(key)),
  );
  for (const [key, descriptor] of bucket) {
    const current = next.get(key);
    const previous = previousBucket?.get(key);
    if (current && previous?.status !== descriptor.status) {
      next.set(key, settleTimeline(current, descriptor));
    }
  }
  return next;
}

export const useProviderSubagentStore = create<ProviderSubagentState>((set) => ({
  descriptors: new Map(),
  timelines: new Map(),
  hiddenFromTrack: new Set(),
  pendingArchivedIds: new Set(),
  archiveFenceByParent: new Map(),
  trackedParents: new Set(),
  trackedParentCounts: new Map(),
  trackParent(serverId, parentAgentId) {
    set((state) => {
      const prefix = parentPrefix(serverId, parentAgentId);
      const trackedParentCounts = new Map(state.trackedParentCounts);
      const previous = state.trackedParents.has(prefix)
        ? (trackedParentCounts.get(prefix) ?? 1)
        : 0;
      trackedParentCounts.set(prefix, previous + 1);
      if (previous > 0) return { trackedParentCounts };
      return { trackedParents: new Set(state.trackedParents).add(prefix), trackedParentCounts };
    });
  },
  untrackParent(serverId, parentAgentId) {
    set((state) => {
      const prefix = parentPrefix(serverId, parentAgentId);
      if (!state.trackedParents.has(prefix)) return state;
      const trackedParentCounts = new Map(state.trackedParentCounts);
      const remaining = (trackedParentCounts.get(prefix) ?? 1) - 1;
      if (remaining > 0) {
        trackedParentCounts.set(prefix, remaining);
        return { trackedParentCounts };
      }
      trackedParentCounts.delete(prefix);
      const trackedParents = new Set(state.trackedParents);
      trackedParents.delete(prefix);
      return { trackedParents, trackedParentCounts };
    });
  },
  // COMPAT(providerSubagentArchive): added in v0.23.0, remove after 2027-06-16.
  hideFromTrack(serverId, parentAgentId, subagentIds) {
    set((state) => {
      const hiddenFromTrack = new Set(state.hiddenFromTrack);
      for (const subagentId of subagentIds) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        if (getProviderSubagentDescriptor(state.descriptors, key)?.status !== "running")
          hiddenFromTrack.add(key);
      }
      return { hiddenFromTrack };
    });
  },
  markPendingArchive(serverId, parentAgentId, subagentIds) {
    set((state) => {
      const pendingArchivedIds = new Set(state.pendingArchivedIds);
      let added = false;
      for (const subagentId of subagentIds) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        if (getProviderSubagentDescriptor(state.descriptors, key)?.status === "running") continue;
        if (!pendingArchivedIds.has(key)) {
          pendingArchivedIds.add(key);
          added = true;
        }
      }
      const archiveFenceByParent = bumpArchiveFence(
        state.archiveFenceByParent,
        serverId,
        parentAgentId,
      );
      return added ? { pendingArchivedIds, archiveFenceByParent } : { archiveFenceByParent };
    });
  },
  confirmArchived(serverId, parentAgentId, archived) {
    set((state) => {
      const pendingArchivedIds = new Set(state.pendingArchivedIds);
      const prefix = parentPrefix(serverId, parentAgentId);
      const bucket = new Map(state.descriptors.get(prefix));
      for (const { subagentId, archivedAt } of archived) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        pendingArchivedIds.delete(key);
        const existing = bucket.get(key);
        if (existing) bucket.set(key, { ...existing, archivedAt });
      }
      const descriptors = replaceProviderDescriptorBucket(state.descriptors, prefix, bucket);
      const archiveFenceByParent = bumpArchiveFence(
        state.archiveFenceByParent,
        serverId,
        parentAgentId,
      );
      return { descriptors, pendingArchivedIds, archiveFenceByParent };
    });
  },
  rollbackPendingArchive(serverId, parentAgentId, subagentIds) {
    set((state) => {
      const pendingArchivedIds = new Set(state.pendingArchivedIds);
      let removed = false;
      for (const subagentId of subagentIds) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        if (pendingArchivedIds.delete(key)) {
          removed = true;
        }
      }
      return removed ? { pendingArchivedIds } : state;
    });
  },
  replaceList(serverId, parentAgentId, subagents, options) {
    set((state) => {
      const prefix = parentPrefix(serverId, parentAgentId);
      const currentFence = state.archiveFenceByParent.get(prefix) ?? 0;
      const isStaleArchiveFence =
        options?.expectedArchiveFence !== undefined &&
        options.expectedArchiveFence !== currentFence;
      const pendingArchivedIds = new Set(state.pendingArchivedIds);
      const previousBucket = state.descriptors.get(prefix);
      const bucket = new Map<string, ProviderSubagentDescriptorPayload>();
      if (previousBucket) {
        for (const [key, descriptor] of previousBucket) {
          if (descriptor.archivedAt != null || pendingArchivedIds.has(key)) {
            bucket.set(key, descriptor);
          }
        }
      }
      const hiddenFromTrack = new Set(state.hiddenFromTrack);
      let archiveFenceByParent = state.archiveFenceByParent;
      for (const subagent of subagents) {
        const key = providerSubagentKey(serverId, parentAgentId, subagent.id);
        const existing = previousBucket?.get(key);
        if (isStaleArchiveFence && (existing?.archivedAt != null || pendingArchivedIds.has(key))) {
          continue;
        }
        bucket.set(key, subagent);
        if (subagent.archivedAt != null) {
          pendingArchivedIds.delete(key);
          archiveFenceByParent = bumpArchiveFence(archiveFenceByParent, serverId, parentAgentId);
        } else if (subagent.status === "running") {
          pendingArchivedIds.delete(key);
          hiddenFromTrack.delete(key);
        }
      }
      const descriptors = replaceProviderDescriptorBucket(state.descriptors, prefix, bucket);
      const timelines = retainListedTimelines(state.timelines, prefix, bucket, previousBucket);
      return {
        descriptors,
        timelines,
        hiddenFromTrack,
        pendingArchivedIds,
        archiveFenceByParent,
      };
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
        const hiddenFromTrack = new Set(state.hiddenFromTrack);
        const pendingArchivedIds = new Set(state.pendingArchivedIds);
        let archiveFenceByParent = state.archiveFenceByParent;
        const previous = getProviderSubagentDescriptor(state.descriptors, key);
        const incoming = payload.subagent;
        let nextDescriptor = incoming;
        if (incoming.archivedAt != null) {
          pendingArchivedIds.delete(key);
          archiveFenceByParent = bumpArchiveFence(
            archiveFenceByParent,
            serverId,
            incoming.parentAgentId,
          );
        } else if (incoming.status === "running") {
          pendingArchivedIds.delete(key);
          hiddenFromTrack.delete(key);
        } else {
          nextDescriptor =
            previous?.archivedAt != null
              ? { ...incoming, archivedAt: previous.archivedAt }
              : incoming;
        }
        const descriptors = updateProviderDescriptor(state.descriptors, key, nextDescriptor);
        let timelines = state.timelines;
        const current = state.timelines.get(key);
        if (current && previous?.status !== incoming.status) {
          timelines = new Map(state.timelines);
          timelines.set(key, settleTimeline(current, nextDescriptor));
        }
        return {
          descriptors,
          timelines,
          hiddenFromTrack,
          pendingArchivedIds,
          archiveFenceByParent,
        };
      }
      if (payload.kind === "remove") {
        const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
        const descriptors = removeProviderDescriptor(state.descriptors, key);
        const timelines = new Map(state.timelines);
        timelines.delete(key);
        const pendingArchivedIds = new Set(state.pendingArchivedIds);
        pendingArchivedIds.delete(key);
        return { descriptors, timelines, pendingArchivedIds };
      }
      const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
      const existing = state.timelines.get(key);
      // Only a loaded history (replaceTimeline) creates a transcript, so children
      // nobody opened do not accumulate live output.
      if (!existing) return state;
      if (existing.epoch && existing.epoch !== payload.epoch) {
        return state;
      }
      if (payload.seq <= existing.lastSeq) {
        return state;
      }
      const next = processAgentStreamEvent({
        currentTail: existing.tail,
        currentHead: existing.head,
        currentCursor: existing.cursor,
        hasAuthoritativeBaseline: existing.cursor !== undefined,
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
            cursor: next.cursor ?? existing.cursor,
            hasOlder: existing.hasOlder,
            needsRefresh:
              existing.needsRefresh ||
              next.sideEffects.some((effect) => effect.type === "catch_up"),
          },
          getProviderSubagentDescriptor(state.descriptors, key),
        ),
      );
      return { timelines };
    });
  },
  replaceTimeline(serverId, payload) {
    const provider = payload.provider ?? payload.descriptor?.provider ?? null;
    if (!provider) {
      return;
    }
    set((state) => {
      const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
      const existing = state.timelines.get(key);
      const current = existing ?? EMPTY_TIMELINE;
      const { descriptors, pendingArchivedIds, archiveFenceByParent } = applyTimelineDescriptor(
        state,
        serverId,
        payload.parentAgentId,
        key,
        payload.descriptor,
      );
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
          getProviderSubagentDescriptor(descriptors, key),
        ),
      );
      return {
        descriptors,
        timelines,
        pendingArchivedIds,
        archiveFenceByParent,
      };
    });
  },
}));

export type ProviderSubagentArchiveClient = Pick<DaemonClient, "archiveProviderSubagents">;

export interface ArchiveProviderSubagentsOptimisticResult {
  archivedIds: string[];
  skippedIds: string[];
  dismissedIds: string[];
  failures: Array<{ id: string; error: unknown }>;
}

/**
 * Optimistically marks provider subagents pending archive in 1 frame and dispatches
 * `agent.provider_subagents.archive.request` (falling back to local hide on older daemons).
 */
export async function archiveProviderSubagentsOptimistic(input: {
  client: ProviderSubagentArchiveClient | null;
  supportsProviderSubagentArchive: boolean;
  serverId: string;
  parentAgentId: string;
  subagentIds: readonly string[];
  parentSubagentId?: string | null;
}): Promise<ArchiveProviderSubagentsOptimisticResult> {
  const ids = [...new Set(input.subagentIds)];
  if (ids.length === 0) {
    return { archivedIds: [], skippedIds: [], dismissedIds: [], failures: [] };
  }
  const store = useProviderSubagentStore.getState();
  // COMPAT(providerSubagentArchive): added in v0.23.0, remove after 2027-06-16.
  if (!input.supportsProviderSubagentArchive) {
    store.hideFromTrack(input.serverId, input.parentAgentId, ids);
    return { archivedIds: [], skippedIds: [], dismissedIds: ids, failures: [] };
  }
  store.markPendingArchive(input.serverId, input.parentAgentId, ids);
  if (!input.client) {
    const error = new DaemonConnectionError("Host is disconnected", "DAEMON_CONNECTION_LOST");
    store.rollbackPendingArchive(input.serverId, input.parentAgentId, ids);
    return {
      archivedIds: [],
      skippedIds: [],
      dismissedIds: [],
      failures: ids.map((id) => ({ id, error })),
    };
  }
  try {
    const result = await input.client.archiveProviderSubagents(input.parentAgentId, {
      subagentIds: ids,
      ...(input.parentSubagentId !== undefined ? { parentSubagentId: input.parentSubagentId } : {}),
    });
    const latest = useProviderSubagentStore.getState();
    latest.confirmArchived(input.serverId, input.parentAgentId, result.archived);
    const archivedSet = new Set(result.archived.map((item) => item.subagentId));
    const unarchivedIds = ids.filter((id) => !archivedSet.has(id));
    if (unarchivedIds.length > 0) {
      latest.rollbackPendingArchive(input.serverId, input.parentAgentId, unarchivedIds);
    }
    return {
      archivedIds: result.archived.map((item) => item.subagentId),
      skippedIds: result.skippedIds,
      dismissedIds: [],
      failures: [],
    };
  } catch (error) {
    useProviderSubagentStore
      .getState()
      .rollbackPendingArchive(input.serverId, input.parentAgentId, ids);
    return {
      archivedIds: [],
      skippedIds: [],
      dismissedIds: [],
      failures: ids.map((id) => ({ id, error })),
    };
  }
}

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
      // Reopening the pane or a reconnect re-runs the observer, which retries a disconnected read.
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
