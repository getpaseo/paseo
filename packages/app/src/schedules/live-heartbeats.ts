import {
  LiveHeartbeatCollection,
  type CollectionState,
  type SyncOptimisticHandle,
} from "@getpaseo/client";
import { countedBackgroundWork, isAgentTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useHostSchedules } from "@/hooks/use-schedules";
import { useHostFeatureAvailability } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatus,
  useHostRuntimeStore,
  useHosts,
  type HostRuntimeStore,
} from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  createHostSyncStore,
  hostRuntimeSyncHost,
  type HostRuntimeSyncSource,
  type HostSyncConnection,
  type HostSyncStore,
  type SyncClient,
} from "@/sync";
import { isVisibleAgentHeartbeat, selectAgentHeartbeats } from "./agent-heartbeats";
import { hostSchedulesQueryKey } from "./aggregated-schedules";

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

type LiveHeartbeatsRuntime = HostRuntimeSyncSource &
  Pick<HostRuntimeStore, "getHosts" | "subscribeHostList">;

const storesByRuntime = new WeakMap<LiveHeartbeatsRuntime, Map<string, LiveHeartbeatsStore>>();

function ensureRuntimeStores(runtime: LiveHeartbeatsRuntime): Map<string, LiveHeartbeatsStore> {
  let stores = storesByRuntime.get(runtime);
  if (!stores) {
    const map = new Map<string, LiveHeartbeatsStore>();
    stores = map;
    storesByRuntime.set(runtime, map);
    let knownHosts = new Set(runtime.getHosts().map((host) => host.serverId));
    runtime.subscribeHostList(() => {
      const nextHosts = new Set(runtime.getHosts().map((host) => host.serverId));
      for (const serverId of knownHosts) {
        if (!nextHosts.has(serverId)) map.delete(serverId);
      }
      knownHosts = nextHosts;
    });
  }
  return stores;
}

/** The host's shared live heartbeats store, scoped to its runtime instance. */
export function liveHeartbeatsStoreOf(
  serverId: string,
  runtime: LiveHeartbeatsRuntime = getHostRuntimeStore(),
): LiveHeartbeatsStore {
  const stores = ensureRuntimeStores(runtime);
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
 * Lightweight presence check sharing the compatibility gate and visibility predicate of
 * `useAgentHeartbeats`. Legacy hosts without `liveHeartbeats` return `true` so the full track
 * mounts its fallback schedule query.
 */
export function useHasAgentHeartbeats(serverId: string, agentId: string): boolean {
  const runtime = useHostRuntimeStore();
  // COMPAT(liveHeartbeats): added in v0.23.0, remove fallback after 2027-06-26.
  const useLegacyFallback = useHostFeatureAvailability(serverId, "liveHeartbeats") === false;
  const store = useMemo(
    () => (useLegacyFallback ? null : liveHeartbeatsStoreOf(serverId, runtime)),
    [runtime, serverId, useLegacyFallback],
  );
  const getSnapshot = useCallback(() => {
    if (useLegacyFallback) return true;
    const items = store?.getSnapshot()?.data?.items;
    if (!items) return false;
    return items.some((schedule) => isVisibleAgentHeartbeat(schedule, agentId));
  }, [agentId, store, useLegacyFallback]);
  return useSyncExternalStore(store?.subscribe ?? NO_SUBSCRIPTION, getSnapshot, getSnapshot);
}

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

  const heartbeats = useMemo(() => {
    if (useLegacyFallback) {
      return legacySchedules.loadState.status === "loaded"
        ? selectAgentHeartbeats(
            legacySchedules.loadState.data.filter((schedule) => schedule.serverId === serverId),
            agentId,
          )
        : [];
    }
    const items = liveSnapshot?.data?.items;
    return items ? selectAgentHeartbeats(items, agentId) : [];
  }, [agentId, legacySchedules.loadState, liveSnapshot?.data?.items, serverId, useLegacyFallback]);

  const queryClient = useQueryClient();
  const hasHeartbeats = heartbeats.length > 0;

  // COMPAT(liveHeartbeats): added in v0.23.0, remove fallback after 2027-06-26.
  // Switching to or reopening an agent on an older daemon may read a host schedule list cached
  // while that agent was closed and not watched; refresh the cached list when one exists.
  useEffect(() => {
    if (!useLegacyFallback) return;
    const queryKey = hostSchedulesQueryKey(serverId);
    if (queryClient.getQueryData(queryKey) !== undefined) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [agentId, queryClient, serverId, useLegacyFallback]);

  // COMPAT(liveHeartbeats): added in v0.23.0, remove fallback after 2027-06-26.
  // Older daemons do not push heartbeat.live updates; refresh the open composer's fallback
  // schedule list when this agent's waiting background work changes or when a turn starts/ends
  // while the agent has a heartbeat (advancing recurring nextRunAt).
  useEffect(() => {
    if (!useLegacyFallback) return;
    return useSessionStore.subscribe((state, prev) => {
      const session = state.sessions[serverId];
      if (!session) return;
      const agent = session.agents.get(agentId) ?? session.agentDetails.get(agentId);
      const prevSession = prev.sessions[serverId];
      const prevAgent = prevSession?.agents.get(agentId) ?? prevSession?.agentDetails.get(agentId);
      if (agent === prevAgent) return;
      const next = readLegacyHeartbeatSignal(agent);
      const before = readLegacyHeartbeatSignal(prevAgent);
      if (
        next.waiting !== before.waiting ||
        (prevAgent !== undefined && next.running !== before.running && hasHeartbeats)
      ) {
        void queryClient.invalidateQueries({ queryKey: hostSchedulesQueryKey(serverId) });
      }
    });
  }, [agentId, hasHeartbeats, queryClient, serverId, useLegacyFallback]);

  const isStale = useLegacyFallback ? !isOnline : !isOnline || liveSnapshot?.status !== "ready";
  return { heartbeats, isOnline, isStale };
}

interface LegacyHeartbeatSignal {
  waiting: number;
  running: boolean;
}

function readLegacyHeartbeatSignal(agent: Agent | undefined): LegacyHeartbeatSignal {
  if (!agent) return { waiting: 0, running: false };
  const work = agent.backgroundWork;
  return {
    waiting: work ? work.count - countedBackgroundWork(work) : 0,
    running: isAgentTurnRunning(agent),
  };
}

export type LiveHeartbeatStatusTransition =
  | { status: "paused"; pausedAt: string }
  | { status: "active"; pausedAt: null };

/** Shared optimistic status transition applied consistently across query and sync caches. */
export function applyScheduleStatusTransition(
  schedule: ScheduleSummary,
  transition: LiveHeartbeatStatusTransition,
): ScheduleSummary {
  return {
    ...schedule,
    status: transition.status,
    pausedAt: transition.pausedAt,
    // Pausing clears nextRunAt on the host; resuming waits for the host's computed nextRunAt.
    nextRunAt: null,
  };
}

/** Shows a pause or resume immediately in the live heartbeats collection until settled or rolled back. */
export function optimisticSetLiveHeartbeatStatus(
  client: Pick<SyncClient, "sync">,
  id: string,
  transition: LiveHeartbeatStatusTransition,
): SyncOptimisticHandle {
  return client.sync(LiveHeartbeatCollection, {}).optimistic({
    key: id,
    apply: (state) => {
      const existing = state?.byId.get(id);
      if (!state || !existing) return state;
      if (existing.status === transition.status) return state;
      const updated = applyScheduleStatusTransition(existing, transition);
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
      return !item || item.status === transition.status;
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
