import type {
  AgentMessageSearchResult,
  DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import { phrasePattern } from "@getpaseo/protocol/search/phrase-match";
import { useMemo } from "react";
import { useFetchQuery } from "@/data/query";
import { useShallow } from "zustand/shallow";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import {
  getHostRuntimeStore,
  type HostRuntimeConnectionStatus,
  useHostRuntimeConnectionStatuses,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

const MESSAGE_SEARCH_DEBOUNCE_MS = 150;
/** How often a search repeats while a host is still importing older sessions' histories. */
const INDEXING_REFRESH_MS = 1500;
/** Results kept across hosts, newest first. Each host returns at most this many too. */
export const MESSAGE_SEARCH_LIMIT = 50;
const NO_HITS: MessageSearchHit[] = [];
const NO_HOSTS: string[] = [];

/** One message a host found, with the host it lives on and the query that found it. */
export interface MessageSearchHit extends AgentMessageSearchResult {
  serverId: string;
  serverLabel: string;
  query: string;
}

export interface MessageSearchHost {
  serverId: string;
  serverLabel: string;
  client: Pick<DaemonClient, "searchAgentMessages">;
}

export interface MessageSearchBatch {
  hits: MessageSearchHit[];
  /** Older matches may exist beyond the hits kept. */
  limited: boolean;
  /** Hosts whose search failed while others answered. Their messages are missing. */
  failedHosts: string[];
  /** Sessions whose history the hosts are still importing; results grow as they land. */
  indexing: number;
  /** Sessions whose history cannot be read: their provider is unavailable on the host. */
  unavailable: number;
}

/** Searches every host at once and keeps the newest `limit` messages across them. */
export async function searchMessagesOnHosts(input: {
  hosts: readonly MessageSearchHost[];
  query: string;
  limit?: number;
}): Promise<MessageSearchBatch> {
  const limit = input.limit ?? MESSAGE_SEARCH_LIMIT;
  const settled = await Promise.allSettled(
    input.hosts.map((host) =>
      host.client.searchAgentMessages({ query: input.query, limit, includeBackground: true }),
    ),
  );
  if (settled.length > 0 && settled.every((result) => result.status === "rejected")) {
    throw settled[0].reason;
  }
  let limited = false;
  let indexing = 0;
  let unavailable = 0;
  const failedHosts: string[] = [];
  const hits: MessageSearchHit[] = [];
  settled.forEach((result, index) => {
    const host = input.hosts[index];
    if (result.status === "rejected") {
      failedHosts.push(host.serverLabel);
      return;
    }
    limited ||= result.value.limited;
    indexing += result.value.indexing;
    unavailable += result.value.unavailable;
    for (const hit of result.value.results) {
      hits.push({
        ...hit,
        serverId: host.serverId,
        serverLabel: host.serverLabel,
        query: input.query,
      });
    }
  });
  hits.sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp));
  if (hits.length > limit) limited = true;
  return { hits: hits.slice(0, limit), limited, failedHosts, indexing, unavailable };
}

/**
 * The hits that answer `query`. Hits a previous query found stay on screen while the next
 * query's search runs, but only those whose preview still holds `query`, marked and opened for
 * it: a row never claims a match the user cannot see, nor opens a chat on an old query.
 */
export function hitsForQuery(hits: readonly MessageSearchHit[], query: string): MessageSearchHit[] {
  return hits.flatMap((hit) => {
    if (hit.query === query) return [hit];
    const matches = Array.from(hit.preview.matchAll(phrasePattern(query)), (found) => ({
      start: found.index,
      length: found[0].length,
    }));
    return matches.length > 0 ? [{ ...hit, query, matches }] : [];
  });
}

export interface AgentMessageSearch {
  hits: readonly MessageSearchHit[];
  limited: boolean;
  /** Still searching for the current query, debounce included. */
  loading: boolean;
  error: string | null;
  /** Online hosts that predate message search; their messages cannot be searched. */
  unsupportedHosts: readonly string[];
  /** Hosts that are offline or whose search failed. Their messages are missing. */
  failedHosts: readonly string[];
  indexing: number;
  unavailable: number;
  /** A query is typed but no host can be searched: every host is offline or predates message
   * search. An empty result then says nothing about the messages. */
  unsearchable: boolean;
}

/** Whether a host's daemon serves message search, as far as the app knows yet. */
export type MessageSearchSupport = "supported" | "unsupported" | "unknown";

export interface MessageSearchHostState {
  serverId: string;
  serverLabel: string;
  connection: HostRuntimeConnectionStatus;
  support: MessageSearchSupport;
}

export interface MessageSearchHostClasses {
  /** Online hosts that serve message search. */
  searchable: string[];
  /** Hosts that will be searchable or classified shortly: connecting, or online before their
   * server info arrived. Until they settle a search is not finished. */
  pending: string[];
  /** Online hosts that predate message search. */
  unsupported: string[];
  /** Offline hosts, by label. Their messages are missing from the results. */
  unreachable: string[];
}

/** Sorts hosts by what a message search can do with them right now. */
export function classifyMessageSearchHosts(
  hosts: readonly MessageSearchHostState[],
): MessageSearchHostClasses {
  const classes: MessageSearchHostClasses = {
    searchable: [],
    pending: [],
    unsupported: [],
    unreachable: [],
  };
  for (const host of hosts) {
    if (host.connection === "connecting" || host.connection === "idle") {
      classes.pending.push(host.serverId);
    } else if (host.connection !== "online") {
      classes.unreachable.push(host.serverLabel);
    } else if (host.support === "unknown") {
      classes.pending.push(host.serverId);
    } else if (host.support === "unsupported") {
      classes.unsupported.push(host.serverLabel);
    } else {
      classes.searchable.push(host.serverId);
    }
  }
  return classes;
}

function supportOf(serverInfo: { features?: { agentMessageSearch?: boolean } } | null | undefined) {
  if (!serverInfo) return "unknown";
  return serverInfo.features?.agentMessageSearch === true ? "supported" : "unsupported";
}

interface MessageSearchHosts {
  hosts: MessageSearchHost[];
  pendingHosts: number;
  unsupportedHosts: string[];
  unreachableHosts: string[];
}

/** Every host, sorted by what a message search can do with it right now. */
function useMessageSearchHosts(enabled: boolean): MessageSearchHosts {
  const hostProfiles = useHosts();
  const serverIds = useMemo(
    () => (enabled ? hostProfiles.map((host) => host.serverId) : NO_HOSTS),
    [hostProfiles, enabled],
  );
  const connectionStatuses = useHostRuntimeConnectionStatuses(serverIds);
  const supports = useSessionStore(
    useShallow((state) =>
      serverIds.map((serverId) => supportOf(state.sessions[serverId]?.serverInfo)),
    ),
  );
  return useMemo(() => {
    const labels = new Map(hostProfiles.map((host) => [host.serverId, host.label]));
    const classes = classifyMessageSearchHosts(
      serverIds.map((serverId, index) => ({
        serverId,
        serverLabel: labels.get(serverId) ?? serverId,
        connection: connectionStatuses.get(serverId) ?? "connecting",
        support: supports[index] ?? "unknown",
      })),
    );
    const runtime = getHostRuntimeStore();
    const hosts: MessageSearchHost[] = [];
    let pendingHosts = classes.pending.length;
    for (const serverId of classes.searchable) {
      const client = runtime.getClient(serverId);
      // Online without a client yet: the runtime is still handing it over.
      if (!client) pendingHosts += 1;
      else hosts.push({ serverId, serverLabel: labels.get(serverId) ?? serverId, client });
    }
    return {
      hosts,
      pendingHosts,
      unsupportedHosts: classes.unsupported,
      unreachableHosts: classes.unreachable,
    };
  }, [connectionStatuses, hostProfiles, serverIds, supports]);
}

/**
 * The newest messages across every connected host that contain `query`, for the Command
 * Center's Messages tab. The previous query's results stay until the next query's arrive.
 */
export function useAgentMessageSearch(input: {
  enabled: boolean;
  query: string;
}): AgentMessageSearch {
  const trimmed = input.query.trim();
  const debounced = useDebouncedValue(trimmed, MESSAGE_SEARCH_DEBOUNCE_MS);
  const { hosts, pendingHosts, unsupportedHosts, unreachableHosts } = useMessageSearchHosts(
    input.enabled,
  );
  const hostKey = hosts.map((host) => host.serverId).join("\u0000");
  const enabled = input.enabled && debounced.length > 0 && hosts.length > 0;
  const query = useFetchQuery({
    queryKey: ["command-center-message-search", hostKey, debounced],
    enabled,
    // A list: the previous query's results stay until the next query's arrive.
    dataShape: "list",
    // A message sent a moment ago must be found by the next search, never a cached miss.
    staleTimeMs: 0,
    queryFn: () => searchMessagesOnHosts({ hosts, query: debounced }),
    refetchInterval: (current) => (current.state.data?.indexing ? INDEXING_REFRESH_MS : false),
  });
  const active = input.enabled && trimmed.length > 0;
  const data = active ? query.data : undefined;
  const hits = useMemo(() => (data ? hitsForQuery(data.hits, trimmed) : NO_HITS), [data, trimmed]);
  // A refresh while hosts index older sessions is not a new search; it shows as progress.
  const searching =
    trimmed !== debounced || query.isPending || (query.isFetching && query.isPlaceholderData);
  // A host still connecting answers once it is online; until then no answer is "no matches".
  const loading = active && (pendingHosts > 0 || (hosts.length > 0 && searching));
  return {
    hits,
    limited: data?.limited ?? false,
    loading,
    unsearchable: active && hosts.length === 0 && pendingHosts === 0,
    error: active && query.isError ? query.error.message : null,
    unsupportedHosts: input.enabled ? unsupportedHosts : NO_HOSTS,
    ...batchStatus(data, active ? unreachableHosts : NO_HOSTS),
  };
}

function batchStatus(data: MessageSearchBatch | undefined, unreachableHosts: readonly string[]) {
  const failedHosts = data?.failedHosts ?? NO_HOSTS;
  return {
    failedHosts: unreachableHosts.length > 0 ? [...unreachableHosts, ...failedHosts] : failedHosts,
    indexing: data?.indexing ?? 0,
    unavailable: data?.unavailable ?? 0,
  };
}
