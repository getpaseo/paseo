import { useEffect, useMemo, useSyncExternalStore } from "react";
import { ArchivedAgentHead, type CollectionState } from "@getpaseo/client";
import type { ArchivedAgentHeadItem, ArchiveHeadMeta } from "@getpaseo/protocol/messages";
import { useFetchQuery } from "@/data/query";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  createHostSyncStore,
  hostRuntimeSyncHost,
  type HostSyncConnection,
  type HostSyncStore,
} from "@/sync";
import { toErrorMessage } from "@/utils/error-messages";
import { fetchArchivedAgentsPage, isBackgroundWorkspace, type ArchivedAgent } from "./fetch";
import { useCanListArchivedAgents, type WorkspaceRef } from "./use-archived-agents";

// A workspace's latest archived agents, synced and held while the workspace is open and the app
// is in the foreground, so its archived agents list without asking the host.

export type AgentHeadStore = HostSyncStore<CollectionState<ArchivedAgentHeadItem, ArchiveHeadMeta>>;

export interface AgentHeadView {
  /** Latest archive first. */
  agents: readonly ArchivedAgent[];
  meta: ArchiveHeadMeta;
}

export function createAgentHead(
  connection: HostSyncConnection,
  workspaceId: string,
): AgentHeadStore {
  return createHostSyncStore({
    host: connection,
    resource: ArchivedAgentHead,
    args: { workspaceId },
    // COMPAT(archiveHeads): added in v0.21.3, remove gate after 2027-06-13.
    feature: "archiveHeads",
    active: true,
  });
}

const views = new WeakMap<object, AgentHeadView>();
const agents = new WeakMap<ArchivedAgentHeadItem, ArchivedAgent>();

function agentOf(workspace: WorkspaceRef, item: ArchivedAgentHeadItem): ArchivedAgent {
  let agent = agents.get(item);
  if (!agent) {
    agent = {
      kind: "archived-agent",
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      id: item.id,
      title: item.title,
      provider: item.provider,
      archivedAt: new Date(item.archivedAt),
    };
    agents.set(item, agent);
  }
  return agent;
}

type AgentHeadData = NonNullable<ReturnType<AgentHeadStore["getSnapshot"]>["data"]>;

/** An agent is the same object until the host changes it. */
function viewOf(workspace: WorkspaceRef, data: AgentHeadData): AgentHeadView {
  let view = views.get(data);
  if (!view) {
    view = { agents: data.items.map((item) => agentOf(workspace, item)), meta: data.meta };
    views.set(data, view);
  }
  return view;
}

/**
 * The head as last received, stale or current. Null when the host has sent none: it cannot, or
 * has not yet. Outside React only: a component reads its own snapshot, so a render follows it.
 */
export function readAgentHead(workspace: WorkspaceRef, head: AgentHeadStore): AgentHeadView | null {
  const data = head.getSnapshot().data;
  return data ? viewOf(workspace, data) : null;
}

const heads = new Map<string, AgentHeadStore>();

/** The workspace's head. Held only while someone subscribes. */
export function agentHeadOf(workspace: WorkspaceRef): AgentHeadStore {
  const key = `${workspace.serverId}:${workspace.workspaceId}`;
  let head = heads.get(key);
  if (!head) {
    head = createAgentHead(hostRuntimeSyncHost(workspace.serverId), workspace.workspaceId);
    heads.set(key, head);
  }
  return head;
}

/** Keeps the workspace's head synced while the app is in the foreground. */
export function useHoldArchivedAgentHead(workspace: WorkspaceRef | null): void {
  const visible = useAppVisible();
  const serverId = workspace?.serverId ?? null;
  const workspaceId = workspace?.workspaceId ?? null;
  useEffect(() => {
    if (!visible || !serverId || !workspaceId) return;
    return agentHeadOf({ serverId, workspaceId }).subscribe(() => {});
  }, [serverId, visible, workspaceId]);
}

export interface LatestArchivedAgents {
  /** Latest archive first. */
  agents: readonly ArchivedAgent[];
  /** The host has not answered for this workspace yet. */
  pending: boolean;
  /** Why there is no list from the host. A head kept through a failed refresh reports none. */
  error: string | null;
}

const NO_AGENTS: readonly ArchivedAgent[] = [];
const NO_HEAD_SUBSCRIPTION = () => () => {};
const NO_SNAPSHOT = () => null;

/**
 * The workspace's latest `limit` archived agents: from its head, or from one request to a host
 * that keeps no head. No workspace lists none.
 */
export function useLatestArchivedAgents(
  workspace: WorkspaceRef | null,
  limit: number,
): LatestArchivedAgents {
  const serverId = workspace?.serverId ?? null;
  const workspaceId = workspace?.workspaceId ?? null;
  // COMPAT(archiveHeads): added in v0.21.3, remove gate after 2027-06-13.
  const hasHead = useHostFeature(serverId, "archiveHeads");
  const head = useMemo(
    () => (hasHead && serverId && workspaceId ? agentHeadOf({ serverId, workspaceId }) : null),
    [hasHead, serverId, workspaceId],
  );
  const snapshot = useSyncExternalStore(
    head?.subscribe ?? NO_HEAD_SUBSCRIPTION,
    head?.getSnapshot ?? NO_SNAPSHOT,
    head?.getSnapshot ?? NO_SNAPSHOT,
  );
  const fetched = useFetchedArchivedAgents(workspace, limit, !hasHead);
  if (!workspace || !head || !snapshot) return fetched;
  const view = snapshot.data ? viewOf(workspace, snapshot.data) : null;
  return {
    agents: view ? view.agents.slice(0, limit) : NO_AGENTS,
    pending: !view && snapshot.status !== "error",
    error: snapshot.status === "error" ? toErrorMessage(snapshot.error) : null,
  };
}

// COMPAT(archiveHeads): added in v0.21.3, remove after 2027-06-13 with the hosts that keep no head.
function useFetchedArchivedAgents(
  workspace: WorkspaceRef | null,
  limit: number,
  wanted: boolean,
): LatestArchivedAgents {
  const serverId = workspace?.serverId ?? "";
  const workspaceId = workspace?.workspaceId ?? "";
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useCanListArchivedAgents(workspace?.serverId ?? null);
  const enabled = wanted && workspace !== null && supported && connected && client !== null;
  const query = useFetchQuery({
    queryKey: ["latestArchivedAgents", serverId, workspaceId, limit],
    queryFn: async () => {
      if (!client) throw new Error("The host is not connected.");
      const page = await fetchArchivedAgentsPage({
        client,
        serverId,
        workspaceId,
        inBackgroundWorkspace: isBackgroundWorkspace(serverId, workspaceId),
        search: "",
        limit,
        cursor: null,
      });
      return page.agents;
    },
    dataShape: "list",
    staleTimeMs: 0,
    enabled,
  });
  return {
    agents: enabled ? (query.data ?? NO_AGENTS) : NO_AGENTS,
    pending: enabled && query.isLoading,
    error: enabled && query.error ? toErrorMessage(query.error) : null,
  };
}
