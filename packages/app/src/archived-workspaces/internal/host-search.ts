import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { hostSupportsFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { buildAgentDirectoryState } from "@/utils/agent-directory-sync";
import { workspaceHeadOf, type ArchiveCursor, type WorkspaceHeadStore } from "./head";
import { groupArchivedWorkspaces } from "./history";
import { fromPayload, type ArchivedWorkspace } from "./hosts";
import { toErrorMessage } from "@/utils/error-messages";

/** The most a host sends in one reply. */
const HOST_REPLY_LIMIT = 200;
/** One page of what is older than a host's head. */
const OLDER_PAGE_SIZE = 50;

/** A host that lists its archive, and its synced head. */
export interface ArchiveListingHost {
  serverId: string;
  client: Pick<DaemonClient, "listArchivedWorkspaces">;
  /** Null when the host keeps no head. */
  head: WorkspaceHeadStore | null;
}

interface HistoryHost {
  serverId: string;
  client: Pick<DaemonClient, "fetchAgentHistory">;
}

export interface ArchiveSearchHosts {
  /** Connected hosts that list their archive. */
  listing: ArchiveListingHost[];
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
      // COMPAT(archiveHeads): added in v0.21.3, remove gate after 2027-06-13.
      const keepsHead = hostSupportsFeature(serverInfo, "archiveHeads");
      hosts.listing.push({ serverId, client, head: keepsHead ? workspaceHeadOf(serverId) : null });
    } else if (hostSupportsFeature(serverInfo, "agentHistorySearch")) {
      hosts.history.push({ serverId, client });
    }
  }
  return hosts;
}

export function isWorkspaceActive(serverId: string, workspaceId: string): boolean {
  return useSessionStore.getState().sessions[serverId]?.workspaces.has(workspaceId) === true;
}

/**
 * The host's latest archives, for a host whose head is not in memory. A host that keeps no head
 * cannot page past them: it predates the `before` cursor.
 */
export async function listRecent(
  host: ArchiveListingHost,
  includeBackground: boolean,
  signal: AbortSignal,
): Promise<ArchivedWorkspace[]> {
  const reply = await host.client.listArchivedWorkspaces({
    limit: HOST_REPLY_LIMIT,
    includeBackground,
    signal,
  });
  return reply.workspaces.map((payload) => fromPayload(host.serverId, payload));
}

/** Everything the host has archived that matches `query`. */
export async function searchListingHost(
  host: ArchiveListingHost,
  query: string,
  signal: AbortSignal,
): Promise<ArchivedWorkspace[]> {
  const reply = await host.client.listArchivedWorkspaces({
    limit: HOST_REPLY_LIMIT,
    query,
    includeBackground: true,
    signal,
  });
  return reply.workspaces.map((payload) => fromPayload(host.serverId, payload));
}

/**
 * The archives older than `before`, one page per iteration, host after host. A page that fails
 * is asked for again when iterated afresh.
 */
export function listOlder(
  starts: readonly { host: ArchiveListingHost; before: ArchiveCursor }[],
  includeBackground: boolean,
  signal: AbortSignal,
): AsyncIterable<ArchivedWorkspace[]> {
  const cursors = starts.map(({ host, before }) => ({
    host,
    before: before as ArchiveCursor | null,
  }));
  return {
    async *[Symbol.asyncIterator]() {
      for (const cursor of cursors) {
        while (cursor.before) {
          let reply: Awaited<ReturnType<ArchiveListingHost["client"]["listArchivedWorkspaces"]>>;
          try {
            reply = await cursor.host.client.listArchivedWorkspaces({
              limit: OLDER_PAGE_SIZE,
              includeBackground,
              before: cursor.before,
              signal,
            });
          } catch (error) {
            throw new Error(toErrorMessage(error), { cause: error });
          }
          const last = reply.workspaces.at(-1);
          cursor.before =
            reply.hasMore && last
              ? { archivedAt: last.archivedAt, workspaceId: last.workspaceId }
              : null;
          yield reply.workspaces.map((payload) => fromPayload(cursor.host.serverId, payload));
        }
      }
    },
  };
}

// COMPAT(workspaceArchiveList): added in v0.21.0, remove after 2027-06-07. A host without the
// capability cannot list archived workspaces, so search infers them from its agent history.
export async function inferFromHistory(
  host: HistoryHost,
  query: string,
  searchGroup: string,
  signal: AbortSignal,
): Promise<ArchivedWorkspace[]> {
  const reply = await host.client.fetchAgentHistory({
    search: query,
    searchGroup,
    signal,
    sort: [{ key: "updated_at", direction: "desc" }],
    page: { limit: HOST_REPLY_LIMIT },
  });
  const { agents } = buildAgentDirectoryState({ serverId: host.serverId, entries: reply.entries });
  const sessions = useSessionStore.getState().sessions;
  const activeIds = new Map(
    Object.entries(sessions).map(([serverId, session]) => [
      serverId,
      new Set(session.workspaces.keys()),
    ]),
  );
  return groupArchivedWorkspaces({ agents: [...agents.values()], activeIds });
}

/**
 * Starts every reply at once and yields each as it arrives. A host that fails does not hold back
 * the others; the first failure is thrown once they have all answered.
 */
export async function* inArrivalOrder(
  replies: readonly (() => Promise<ArchivedWorkspace[]>)[],
  signal: AbortSignal,
): AsyncGenerator<ArchivedWorkspace[]> {
  const pending = new Map<
    number,
    Promise<{ index: number; reply?: ArchivedWorkspace[]; error?: unknown }>
  >();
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
  if (failure !== null && !signal.aborted) throw new Error(toErrorMessage(failure));
}
