import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { isAgentBusy } from "@getpaseo/protocol/agent-state-bucket";
import { useEffect, useMemo } from "react";
import { usePendingArchiveAgentKeys } from "@/hooks/use-archive-agent";
import { useRunAfterWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import equal from "fast-deep-equal";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { selectSubagentBucket, type SessionAgentIndex } from "@/stores/session-agent-index";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { parentPrefix, type ProviderDescriptors } from "./provider-index";
import { refreshProviderSubagents, useProviderSubagentStore } from "./provider-store";
import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";

export interface PaseoSubagentRow {
  kind: "paseo";
  address: AgentAddress;
  id: Agent["id"];
  provider: Agent["provider"];
  title: Agent["title"];
  /** Managed agents have a real title, so the union's task line is always absent for them. */
  description: null;
  subtitle: null;
  status: Agent["status"];
  /** Absent from older daemons. Lets a row find the workspace the agent runs in. */
  workspaceId?: Agent["workspaceId"];
  backgroundWork?: Agent["backgroundWork"];
  hasBusyDescendant: boolean;
  waitingOn?: Agent["waitingOn"];
  turn: Agent["turn"];
  requiresAttention: Agent["requiresAttention"];
  createdAt: Agent["createdAt"];
}

export interface ProviderSubagentRow {
  kind: "provider";
  id: string;
  parentAgentId: string;
  provider: ProviderSubagentDescriptorPayload["provider"];
  // `title` is the subagent type ("Explore", "general-purpose") and repeats across a fan-out;
  // `description` is the task it was given. Both are carried so presentation can choose which
  // one names the row — collapsing them here is what makes every row read alike.
  title: string | null;
  description: string | null;
  /** Compact provider-owned context. The app displays it without interpreting its contents. */
  subtitle: string | null;
  status: ProviderSubagentDescriptorPayload["status"];
  requiresAttention: boolean;
  createdAt: Date;
}

export type SubagentRow = PaseoSubagentRow | ProviderSubagentRow;

type SessionStoreSnapshot = ReturnType<typeof useSessionStore.getState>;
type ProviderSubagentStoreSnapshot = Pick<
  ReturnType<typeof useProviderSubagentStore.getState>,
  "pendingArchivedIds" | "hiddenFromTrack"
> & {
  descriptors: Pick<ProviderDescriptors, "get">;
};

interface SelectSubagentsParams {
  serverId: string;
  parentAgentId: string;
  /** Select children of this provider subagent instead of children of the managed agent. */
  providerParentSubagentId?: string;
}

const EMPTY_SUBAGENT_ROWS: SubagentRow[] = [];
const EMPTY_PROVIDER_SUBAGENT_ROWS: ProviderSubagentRow[] = [];

type SubagentBucket = ReadonlyMap<string, Agent> | undefined;

/** Every host's subagents of `parent`, then theirs, down the tree. Each agent is visited once. */
function selectDescendantBuckets(
  state: SessionStoreSnapshot,
  parent: AgentAddress,
): SubagentBucket[] {
  const sessions = Object.entries(state.sessions);
  const buckets: SubagentBucket[] = [];
  const pending: AgentAddress[] = [parent];
  const seen = new Set([`${parent.serverId}\0${parent.agentId}`]);
  for (let address = pending.pop(); address; address = pending.pop()) {
    for (const [serverId, session] of sessions) {
      const bucket = selectSubagentBucket(session.agentIndex, address);
      if (!bucket) continue;
      buckets.push(bucket);
      for (const agent of bucket.values()) {
        const key = `${serverId}\0${agent.id}`;
        if (agent.archivedAt || seen.has(key)) continue;
        seen.add(key);
        pending.push({ serverId, agentId: agent.id });
      }
    }
  }
  return buckets;
}

// Recursive archive also reaches descendants the agent never subscribed to.
export function hasBusyDescendant(state: SessionStoreSnapshot, agent: Agent): boolean {
  const address = { serverId: agent.serverId, agentId: agent.id };
  for (const bucket of selectDescendantBuckets(state, address)) {
    for (const descendant of bucket?.values() ?? []) {
      if (!descendant.archivedAt && isAgentBusy(descendant)) return true;
    }
  }
  return false;
}

function toSubagentRow(state: SessionStoreSnapshot, agent: Agent): SubagentRow {
  return {
    kind: "paseo",
    address: { serverId: agent.serverId, agentId: agent.id },
    id: agent.id,
    provider: agent.provider,
    title: agent.title,
    description: null,
    subtitle: null,
    status: agent.status,
    workspaceId: agent.workspaceId,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
    hasBusyDescendant: hasBusyDescendant(state, agent),
    turn: agent.turn,
    requiresAttention: agent.requiresAttention,
    createdAt: agent.createdAt,
  };
}

/** Each host's direct subagents of this parent. */
function selectSubagentBuckets(
  state: SessionStoreSnapshot,
  params: SelectSubagentsParams,
): Array<[string, SubagentBucket]> {
  const parent = { serverId: params.serverId, agentId: params.parentAgentId };
  return Object.entries(state.sessions).map(([serverId, session]) => [
    serverId,
    selectSubagentBucket(session.agentIndex, parent),
  ]);
}

function isVisiblePaseoSubagent(
  agent: Agent,
  serverId: string,
  pendingArchiveIds?: ReadonlySet<string>,
): boolean {
  return (
    !agent.archivedAt &&
    !agent.background &&
    !(pendingArchiveIds && pendingArchiveIds.has(`${serverId}:${agent.id}`))
  );
}

function toSubagentRows(
  state: SessionStoreSnapshot,
  buckets: Array<[string, SubagentBucket]>,
  pendingArchiveIds: ReadonlySet<string>,
): SubagentRow[] {
  const rows: SubagentRow[] = [];
  for (const [serverId, bucket] of buckets) {
    for (const agent of bucket?.values() ?? []) {
      if (!isVisiblePaseoSubagent(agent, serverId, pendingArchiveIds)) continue;
      rows.push(toSubagentRow(state, agent));
    }
  }

  if (rows.length === 0) {
    return EMPTY_SUBAGENT_ROWS;
  }

  rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  return rows;
}

export function selectSubagentsForParent(
  state: SessionStoreSnapshot,
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
): SubagentRow[] {
  return toSubagentRows(state, selectSubagentBuckets(state, params), pendingArchiveIds);
}

function isSameList(next: readonly unknown[], previous: readonly unknown[]): boolean {
  return next.length === previous.length && next.every((item, index) => item === previous[index]);
}

// Session-store selectors run on every store update. Reuse the previous rows until a bucket in this
// parent's tree changes, and keep them when a recompute yields equal rows so the hook's
// equality check stays O(1).
export function createSubagentsForParentSelector(
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
): (state: SessionStoreSnapshot) => SubagentRow[] {
  const parent = { serverId: params.serverId, agentId: params.parentAgentId };
  let previousIndexes: SessionAgentIndex[] = [];
  let previousBuckets: SubagentBucket[] = [];
  let previousRows: SubagentRow[] | null = null;

  return (state) => {
    // A stream tick replaces no index, so it returns here without walking the tree.
    const indexes = Object.values(state.sessions).map((session) => session.agentIndex);
    if (previousRows && isSameList(indexes, previousIndexes)) return previousRows;
    previousIndexes = indexes;

    const buckets = selectDescendantBuckets(state, parent);
    if (previousRows && isSameList(buckets, previousBuckets)) return previousRows;

    const rows = selectSubagentsForParent(state, params, pendingArchiveIds);
    previousBuckets = buckets;
    if (!previousRows || !equal(previousRows, rows)) {
      previousRows = rows;
    }
    return previousRows;
  };
}

function isVisibleProviderSubagent(
  state: ProviderSubagentStoreSnapshot,
  key: string,
  subagent: ProviderSubagentDescriptorPayload,
  params: SelectSubagentsParams,
  nestingSupported: boolean,
): boolean {
  if (
    subagent.archivedAt != null ||
    state.pendingArchivedIds.has(key) ||
    state.hiddenFromTrack.has(key)
  ) {
    return false;
  }
  if (
    nestingSupported &&
    (subagent.parentSubagentId ?? null) !== (params.providerParentSubagentId ?? null)
  ) {
    return false;
  }
  return true;
}

export function selectProviderSubagentsForParent(
  state: ProviderSubagentStoreSnapshot,
  params: SelectSubagentsParams,
  supported: boolean,
  nestingSupported = false,
): ProviderSubagentRow[] {
  if (!supported) return EMPTY_PROVIDER_SUBAGENT_ROWS;
  if (params.providerParentSubagentId && !nestingSupported) return EMPTY_PROVIDER_SUBAGENT_ROWS;
  const rows: ProviderSubagentRow[] = [];
  const bucket = state.descriptors.get(parentPrefix(params.serverId, params.parentAgentId));
  if (!bucket) return EMPTY_PROVIDER_SUBAGENT_ROWS;
  for (const [key, subagent] of bucket) {
    if (!isVisibleProviderSubagent(state, key, subagent, params, nestingSupported)) {
      continue;
    }
    rows.push({
      kind: "provider",
      id: subagent.id,
      parentAgentId: subagent.parentAgentId,
      provider: subagent.provider,
      title: subagent.title,
      description: subagent.description,
      subtitle: subagent.subtitle ?? null,
      status: subagent.status,
      requiresAttention: subagent.status === "failed",
      createdAt: new Date(subagent.createdAt),
    });
  }
  rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  return rows;
}

const ignoreProviderSubagentRefreshError = () => undefined;

/** Schedules one post-switch provider subagent list refresh for `parentAgentId`. */
export function useRefreshProviderSubagents({
  serverId,
  parentAgentId,
  enabled = true,
}: {
  serverId: string;
  parentAgentId: string;
  enabled?: boolean;
}): void {
  const client = useSessionStore((state) => {
    if (!enabled) return null;
    const session = state.sessions[serverId];
    return session?.serverInfo?.features?.providerSubagents === true
      ? (session.client ?? null)
      : null;
  });
  const runAfterSwitch = useRunAfterWorkspaceSwitch();

  useEffect(() => {
    if (!enabled || !client) return;
    let tracked = false;
    const cancel = runAfterSwitch(() => {
      // This mounted track holds one reference on the parent, so a reconnect only lists the chats
      // still on screen. It starts with the deferred refresh, so a resync during a workspace
      // switch cannot list the chat ahead of the reveal.
      useProviderSubagentStore.getState().trackParent(serverId, parentAgentId);
      tracked = true;
      void refreshProviderSubagents(client, serverId, parentAgentId, { track: false }).catch(
        ignoreProviderSubagentRefreshError,
      );
    });
    return () => {
      cancel();
      if (tracked) useProviderSubagentStore.getState().untrackParent(serverId, parentAgentId);
    };
  }, [client, enabled, parentAgentId, runAfterSwitch, serverId]);
}

/** Lightweight presence check sharing the exact visibility rules of `useSubagentsForParent`. */
export function useHasSubagentsForParent(params: SelectSubagentsParams): boolean {
  const { serverId, parentAgentId, providerParentSubagentId } = params;
  const hasPaseo = useSessionStore((state) => {
    if (providerParentSubagentId) return false;
    const parent = { serverId, agentId: parentAgentId };
    for (const [hostId, session] of Object.entries(state.sessions)) {
      const bucket = selectSubagentBucket(session.agentIndex, parent);
      if (!bucket) continue;
      for (const agent of bucket.values()) {
        if (isVisiblePaseoSubagent(agent, hostId)) {
          return true;
        }
      }
    }
    return false;
  });
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerSubagents === true,
  );
  const nestingSupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerSubagentNesting === true,
  );
  const hasProvider = useProviderSubagentStore((state) => {
    if (!supported) return false;
    if (providerParentSubagentId && !nestingSupported) return false;
    const bucket = state.descriptors.get(parentPrefix(serverId, parentAgentId));
    if (!bucket || bucket.size === 0) return false;
    for (const [key, subagent] of bucket) {
      if (isVisibleProviderSubagent(state, key, subagent, params, nestingSupported)) {
        return true;
      }
    }
    return false;
  });
  return hasPaseo || hasProvider;
}

export function useSubagentsForParent(
  params: SelectSubagentsParams,
  options: { refresh?: boolean } = {},
): SubagentRow[] {
  const { serverId, parentAgentId } = params;
  const pendingArchiveIds = usePendingArchiveAgentKeys();
  const selectPaseoRows = useMemo(
    () => createSubagentsForParentSelector({ serverId, parentAgentId }, pendingArchiveIds),
    [serverId, parentAgentId, pendingArchiveIds],
  );
  const paseoRows = useStoreWithEqualityFn(useSessionStore, selectPaseoRows, equal);
  const supported = useSessionStore(
    (state) => state.sessions[params.serverId]?.serverInfo?.features?.providerSubagents === true,
  );
  const nestingSupported = useSessionStore(
    (state) =>
      state.sessions[params.serverId]?.serverInfo?.features?.providerSubagentNesting === true,
  );
  const providerRows = useStoreWithEqualityFn(
    useProviderSubagentStore,
    (state) => selectProviderSubagentsForParent(state, params, supported, nestingSupported),
    equal,
  );

  useRefreshProviderSubagents({
    serverId: params.serverId,
    parentAgentId: params.parentAgentId,
    enabled: options.refresh !== false,
  });

  return useMemo(() => {
    if (params.providerParentSubagentId) return providerRows;
    if (providerRows.length === 0) return paseoRows;
    const rows = [...paseoRows, ...providerRows];
    rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
    return rows;
  }, [params.providerParentSubagentId, paseoRows, providerRows]);
}
