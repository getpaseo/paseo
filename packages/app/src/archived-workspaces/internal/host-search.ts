import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { fetchAgentHistoryPage, type AgentHistoryClient } from "@/hooks/use-agent-history";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { hostSupportsFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { toArchiveErrorMessage } from "./errors";
import { ARCHIVED_WORKSPACES_LIST_LIMIT, fetchRecentArchive } from "./head";
import { groupArchivedWorkspaces } from "./history";
import { fromPayload, type ArchivedWorkspace } from "./hosts";
import type { ArchiveHostClient } from "./live-hosts";

/** One host's answer. */
export interface HostReply {
  workspaces: ArchivedWorkspace[];
  /** The host holds more than it sent. */
  hasMore: boolean;
}

interface HistoryHost {
  serverId: string;
  client: AgentHistoryClient;
}

export interface ArchiveSearchHosts {
  /** Connected hosts that list their archive. */
  listing: ArchiveHostClient[];
  /** Connected hosts that can only search their agent history. */
  history: HistoryHost[];
}

/** The connected hosts an archive search asks, read when the search starts. */
export function connectedArchiveHosts(): ArchiveSearchHosts {
  const runtime = getHostRuntimeStore();
  const sessions = useSessionStore.getState().sessions;
  const hosts: ArchiveSearchHosts = { listing: [], history: [] };
  for (const { serverId } of runtime.getHosts()) {
    const client: DaemonClient | null = runtime.getClient(serverId);
    if (!client || runtime.getSnapshot(serverId)?.connectionStatus !== "online") continue;
    const serverInfo = sessions[serverId]?.serverInfo;
    // COMPAT(workspaceArchiveList): added in v0.21.0, remove gate after 2027-06-07.
    if (hostSupportsFeature(serverInfo, "workspaceArchiveList")) {
      hosts.listing.push({ serverId, client });
    } else if (hostSupportsFeature(serverInfo, "agentHistorySearch")) {
      hosts.history.push({ serverId, client });
    }
  }
  return hosts;
}

export function isWorkspaceActive(serverId: string, workspaceId: string): boolean {
  return useSessionStore.getState().sessions[serverId]?.workspaces.has(workspaceId) === true;
}

/** The host's latest archives. */
export async function listRecent(
  host: ArchiveHostClient,
  includeBackground: boolean,
): Promise<HostReply> {
  const reply = await fetchRecentArchive(host, includeBackground);
  return {
    workspaces: reply.workspaces.map((payload) => fromPayload(host.serverId, payload)),
    hasMore: reply.hasMore,
  };
}

/** Everything the host has archived that matches `query`. */
export async function searchListingHost(
  host: ArchiveHostClient,
  query: string,
  signal: AbortSignal,
): Promise<HostReply> {
  const reply = await host.client.listArchivedWorkspaces({
    limit: ARCHIVED_WORKSPACES_LIST_LIMIT,
    query,
    includeBackground: true,
    signal,
  });
  return {
    workspaces: reply.workspaces.map((payload) => fromPayload(host.serverId, payload)),
    hasMore: reply.hasMore,
  };
}

// COMPAT(workspaceArchiveList): added in v0.21.0, remove after 2027-06-07. A host without the
// capability cannot list archived workspaces, so search infers them from its agent history.
export async function inferFromHistory(host: HistoryHost, query: string): Promise<HostReply> {
  const page = await fetchAgentHistoryPage({
    client: host.client,
    serverId: host.serverId,
    cursor: null,
    search: query,
  });
  const sessions = useSessionStore.getState().sessions;
  const activeIds = new Map(
    Object.entries(sessions).map(([serverId, session]) => [
      serverId,
      new Set(session.workspaces.keys()),
    ]),
  );
  return {
    workspaces: groupArchivedWorkspaces({ agents: page.agents, activeIds }),
    hasMore: false,
  };
}

/**
 * Starts every reply at once and yields each as it arrives. A host that fails does not hold back
 * the others; the first failure is thrown once they have all answered.
 */
export async function* inArrivalOrder(
  replies: readonly (() => Promise<HostReply>)[],
  signal: AbortSignal,
): AsyncGenerator<HostReply> {
  const pending = new Map<number, Promise<{ index: number; reply?: HostReply; error?: unknown }>>();
  replies.forEach((start, index) => {
    pending.set(
      index,
      start().then(
        (reply) => ({ index, reply }),
        (error: unknown) => ({ index, error }),
      ),
    );
  });
  let failure: unknown = null;
  while (pending.size > 0) {
    const settled = await Promise.race(pending.values());
    pending.delete(settled.index);
    if (settled.reply) yield settled.reply;
    else failure ??= settled.error;
  }
  if (failure !== null && !signal.aborted) throw new Error(toArchiveErrorMessage(failure));
}
