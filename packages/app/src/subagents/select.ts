import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { useEffect, useMemo } from "react";
import { usePendingArchiveAgentKeys } from "@/hooks/use-archive-agent";
import { useWaitForWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import equal from "fast-deep-equal";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { selectSubagentBucket } from "@/stores/session-agent-index";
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

function toSubagentRow(agent: Agent): SubagentRow {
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
    turn: agent.turn,
    requiresAttention: agent.requiresAttention,
    createdAt: agent.createdAt,
  };
}

type SubagentBucket = ReadonlyMap<string, Agent> | undefined;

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

function toSubagentRows(
  buckets: Array<[string, SubagentBucket]>,
  pendingArchiveIds: ReadonlySet<string>,
): SubagentRow[] {
  const rows: SubagentRow[] = [];
  for (const [serverId, bucket] of buckets) {
    for (const agent of bucket?.values() ?? []) {
      if (agent.archivedAt || agent.background || pendingArchiveIds.has(`${serverId}:${agent.id}`))
        continue;
      rows.push(toSubagentRow(agent));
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
  return toSubagentRows(selectSubagentBuckets(state, params), pendingArchiveIds);
}

// Session-store selectors run on every store update. Reuse the previous rows until one of this
// parent's buckets changes, and keep them when a recompute yields equal rows so the hook's
// equality check stays O(1).
export function createSubagentsForParentSelector(
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
): (state: SessionStoreSnapshot) => SubagentRow[] {
  let previousBuckets: Array<[string, SubagentBucket]> = [];
  let previousRows: SubagentRow[] | null = null;

  return (state) => {
    const buckets = selectSubagentBuckets(state, params);
    if (
      previousRows &&
      buckets.length === previousBuckets.length &&
      buckets.every(
        ([serverId, bucket], index) =>
          previousBuckets[index]?.[0] === serverId && previousBuckets[index]?.[1] === bucket,
      )
    ) {
      return previousRows;
    }

    const rows = toSubagentRows(buckets, pendingArchiveIds);
    previousBuckets = buckets;
    if (!previousRows || !equal(previousRows, rows)) {
      previousRows = rows;
    }
    return previousRows;
  };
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
    if (
      subagent.archivedAt != null ||
      state.pendingArchivedIds.has(key) ||
      state.hiddenFromTrack.has(key)
    ) {
      continue;
    }
    if (
      nestingSupported &&
      (subagent.parentSubagentId ?? null) !== (params.providerParentSubagentId ?? null)
    ) {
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

export function useSubagentsForParent(params: SelectSubagentsParams): SubagentRow[] {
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
  const client = useSessionStore((state) => state.sessions[params.serverId]?.client ?? null);

  const waitForSwitch = useWaitForWorkspaceSwitch();

  useEffect(() => {
    if (!client || !supported) return;
    let cancelled = false;
    void waitForSwitch()
      .then(() => {
        if (cancelled) return undefined;
        return refreshProviderSubagents(client, params.serverId, params.parentAgentId);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, params.parentAgentId, params.serverId, supported, waitForSwitch]);

  return useMemo(() => {
    if (params.providerParentSubagentId) return providerRows;
    if (providerRows.length === 0) return paseoRows;
    const rows = [...paseoRows, ...providerRows];
    rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
    return rows;
  }, [params.providerParentSubagentId, paseoRows, providerRows]);
}
