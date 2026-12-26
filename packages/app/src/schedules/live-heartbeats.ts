import {
  LiveHeartbeatCollection,
  type CollectionState,
  type SyncOptimisticHandle,
} from "@getpaseo/client";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useHostSchedules } from "@/hooks/use-schedules";
import { useHostFeatureAvailability } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatus,
  useHostRuntimeStore,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  createHostSyncStore,
  hostRuntimeSyncHost,
  type HostRuntimeSyncSource,
  type HostSyncConnection,
  type HostSyncStore,
  type SyncClient,
} from "@/sync";
import { selectAgentHeartbeats } from "./agent-heartbeats";

/**
 * One host's live (`active` and `paused`) agent heartbeats, held once per host so switching
 * agents reads from memory with zero extra RPCs and cold-starts from `ReplicaCache` before
 * handshake.
 */
export type LiveHeartbeatsStore = HostSyncStore<CollectionState<ScheduleSummary, null>>;

export function createLiveHeartbeatsStore(connection: HostSyncConnection): LiveHeartbeatsStore {
  return createHostSyncStore({
    host: connection,
    resource: LiveHeartbeatCollection,
    args: {},
    // COMPAT(liveHeartbeats): added in v0.23.0, remove gate after 2027-06-26.
    feature: "liveHeartbeats",
    active: true,
  });
}

const storesByRuntime = new WeakMap<HostRuntimeSyncSource, Map<string, LiveHeartbeatsStore>>();

/** The host's shared live heartbeats store, scoped to its runtime instance. */
export function liveHeartbeatsStoreOf(
  serverId: string,
  runtime: HostRuntimeSyncSource = getHostRuntimeStore(),
): LiveHeartbeatsStore {
  let stores = storesByRuntime.get(runtime);
  if (!stores) {
    stores = new Map();
    storesByRuntime.set(runtime, stores);
  }
  let store = stores.get(serverId);
  if (!store) {
    store = createLiveHeartbeatsStore(hostRuntimeSyncHost(serverId, runtime));
    stores.set(serverId, store);
  }
  return store;
}

const NO_SERVER_IDS = "";

/**
 * Keeps every host's live heartbeats synced while the app is visible, so switching agents never
 * tears down or re-requests the host subscription. Mount once at the app shell.
 */
export function useHoldLiveHeartbeats(): void {
  const visible = useAppVisible();
  const runtime = useHostRuntimeStore();
  const serverIds = useHosts()
    .map((host) => host.serverId)
    .join("\n");
  useEffect(() => {
    if (!visible || serverIds === NO_SERVER_IDS) return;
    const releases = serverIds
      .split("\n")
      .map((serverId) => liveHeartbeatsStoreOf(serverId, runtime).subscribe(() => {}));
    return () => {
      for (const release of releases) release();
    };
  }, [runtime, serverIds, visible]);
}

export function LiveHeartbeatsHost(): null {
  useHoldLiveHeartbeats();
  return null;
}

export interface AgentHeartbeatsState {
  heartbeats: ScheduleSummary[];
  isOnline: boolean;
  /** True while offline or showing cached/reconciling data, so past run times are hidden. */
  isStale: boolean;
}

const NO_SUBSCRIPTION = () => () => {};
const NO_SNAPSHOT = () => null;

/**
 * Live heartbeats for one agent on a host: reads the host-wide `LiveHeartbeatCollection`
 * (including pre-handshake `ReplicaCache` hydration) on capable hosts, and falls back to
 * `useHostSchedules` (`schedule/list`) only when the host is confirmed not to advertise
 * `features.liveHeartbeats`.
 */
export function useAgentHeartbeats(serverId: string, agentId: string): AgentHeartbeatsState {
  const runtime = useHostRuntimeStore();
  const connectionStatus = useHostRuntimeConnectionStatus(serverId);
  const isOnline = connectionStatus === "online";
  // COMPAT(liveHeartbeats): added in v0.23.0, remove fallback after 2027-06-26.
  const featureAvailability = useHostFeatureAvailability(serverId, "liveHeartbeats");
  const useLegacyFallback = featureAvailability === false;

  const store = useMemo(
    () => (useLegacyFallback ? null : liveHeartbeatsStoreOf(serverId, runtime)),
    [runtime, serverId, useLegacyFallback],
  );
  const liveSnapshot = useSyncExternalStore(
    store?.subscribe ?? NO_SUBSCRIPTION,
    store?.getSnapshot ?? NO_SNAPSHOT,
    store?.getSnapshot ?? NO_SNAPSHOT,
  );
  const legacySchedules = useHostSchedules(serverId, { enabled: useLegacyFallback });

  // COMPAT(liveHeartbeats): added in v0.23.0, remove fallback after 2027-06-26.
  // Older daemons do not push heartbeat.live updates; refresh the open composer's fallback
  // schedule list when this agent's waiting background work count changes.
  const waitingBackgroundWork = useSessionStore((state) => {
    if (!useLegacyFallback) return 0;
    const session = state.sessions[serverId];
    const work = (session?.agents.get(agentId) ?? session?.agentDetails.get(agentId))
      ?.backgroundWork;
    return work ? work.count - (work.runningCount ?? work.count) : 0;
  });
  const previousWaitingWork = useRef<{
    serverId: string;
    agentId: string;
    count: number;
  } | null>(null);
  const legacyRefetch = legacySchedules.refetch;
  useEffect(() => {
    if (!useLegacyFallback) {
      previousWaitingWork.current = null;
      return;
    }
    const previous = previousWaitingWork.current;
    previousWaitingWork.current = { serverId, agentId, count: waitingBackgroundWork };
    if (
      previous &&
      previous.serverId === serverId &&
      previous.agentId === agentId &&
      previous.count !== waitingBackgroundWork
    ) {
      legacyRefetch();
    }
  }, [agentId, legacyRefetch, serverId, useLegacyFallback, waitingBackgroundWork]);

  const heartbeats = useMemo(() => {
    if (useLegacyFallback) {
      return legacySchedules.loadState.status === "loaded"
        ? selectAgentHeartbeats(legacySchedules.loadState.data, { serverId, agentId })
        : [];
    }
    const items = liveSnapshot?.data?.items;
    return items ? selectAgentHeartbeats(items, { agentId }) : [];
  }, [agentId, legacySchedules.loadState, liveSnapshot?.data?.items, serverId, useLegacyFallback]);

  const isStale = useLegacyFallback ? !isOnline : !isOnline || liveSnapshot?.status !== "ready";
  return { heartbeats, isOnline, isStale };
}

/** Shared optimistic status transition applied consistently across query and sync caches. */
export function applyScheduleStatusTransition(
  schedule: ScheduleSummary,
  status: "active" | "paused",
  pausedAt: string | null,
): ScheduleSummary {
  return {
    ...schedule,
    status,
    pausedAt,
    // Pausing clears nextRunAt on the host; resuming waits for the host's computed nextRunAt.
    nextRunAt: null,
  };
}

/** Shows a pause or resume immediately in the live heartbeats collection until settled or rolled back. */
export function optimisticSetLiveHeartbeatStatus(
  client: Pick<SyncClient, "sync">,
  id: string,
  status: "active" | "paused",
  pausedAt: string | null = status === "paused" ? new Date().toISOString() : null,
): SyncOptimisticHandle {
  return client.sync(LiveHeartbeatCollection, {}).optimistic({
    key: id,
    apply: (state) => {
      const existing = state?.byId.get(id);
      if (!state || !existing) return state;
      if (existing.status === status) return state;
      const updated = applyScheduleStatusTransition(existing, status, pausedAt);
      const byId = new Map(state.byId);
      byId.set(id, updated);
      return {
        items: state.items.map((item) => (item.id === id ? updated : item)),
        byId,
        meta: state.meta,
      };
    },
    settled: (authoritative) => {
      const item = authoritative.byId.get(id);
      return !item || item.status === status;
    },
  });
}

/** Hides a deleted heartbeat immediately in the live heartbeats collection until settled or rolled back. */
export function optimisticDeleteLiveHeartbeat(
  client: Pick<SyncClient, "sync">,
  id: string,
): SyncOptimisticHandle {
  return client.sync(LiveHeartbeatCollection, {}).optimistic({
    key: id,
    apply: (state) => {
      if (!state || !state.byId.has(id)) return state;
      const byId = new Map(state.byId);
      byId.delete(id);
      return {
        items: state.items.filter((item) => item.id !== id),
        byId,
        meta: state.meta,
      };
    },
    settled: (authoritative) => !authoritative.byId.has(id),
  });
}
