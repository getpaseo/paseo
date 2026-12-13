import { matchArchivedWorkspace } from "@getpaseo/protocol/search/archived-workspace-match";
import { compareMatchClasses, type MatchClass } from "@getpaseo/protocol/search/text-match";
import { onOnlineHostFeaturesChange } from "@/runtime/host-features";
import type { SearchHit, SearchSource } from "@/search";
import { useSessionStore } from "@/stores/session-store";
import { readCurrentRecentArchive, readRecentArchive } from "./head";
import {
  connectedArchiveHosts,
  inArrivalOrder,
  inferFromHistory,
  isWorkspaceActive,
  listRecent,
  searchListingHost,
  type HostReply,
} from "./host-search";
import {
  fromPayload,
  latestArchiveFirst,
  type ArchivedWorkspace,
  type ArchivedWorkspaceAgent,
  type HostArchive,
} from "./hosts";

export interface ArchiveScope {
  /** List background workspaces too. A typed query always finds them. */
  includeBackground: boolean;
}

/** An archived workspace a search found, and the agent whose title matched, if one did. */
export interface ArchivedWorkspaceHit {
  kind: "archived-workspace";
  workspace: ArchivedWorkspace;
  matchedAgent: ArchivedWorkspaceAgent | null;
}

export interface ArchivedWorkspaceSource extends SearchSource<ArchiveScope, ArchivedWorkspaceHit> {
  /** A host held more archives than it sent for the latest search. */
  readonly cut: boolean;
}

interface Ranked {
  hit: SearchHit<ArchivedWorkspaceHit>;
  /** Null when only the host could match it. */
  matchClass: MatchClass | null;
}

function matchWorkspace(query: string, workspace: ArchivedWorkspace) {
  return matchArchivedWorkspace({
    query,
    names: [workspace.name, workspace.projectName ?? "", workspace.branch ?? ""],
    agents: workspace.agents,
  });
}

function compareRanked(left: Ranked, right: Ranked): number {
  if (left.matchClass !== right.matchClass) {
    if (left.matchClass === null) return 1;
    if (right.matchClass === null) return -1;
    const delta = compareMatchClasses(left.matchClass, right.matchClass);
    if (delta !== 0) return delta;
  }
  return latestArchiveFirst(left.hit.value.workspace, right.hit.value.workspace);
}

async function* once<T>(batch: T): AsyncGenerator<T> {
  yield batch;
}

/**
 * Everything archived, on every connected host. `now` matches the latest archives each host last
 * sent. `later` asks each host: for a query, to search everything it has archived; with nothing
 * typed, for its latest archives.
 */
export function createArchivedWorkspaceSource(): ArchivedWorkspaceSource {
  /** One hit per workspace and matched agent, so a row is the same object on every keystroke. */
  const hits = new WeakMap<ArchivedWorkspace, Map<string, SearchHit<ArchivedWorkspaceHit>>>();
  const fromCache = new WeakMap<object, ArchivedWorkspace>();
  const emitted = new Map<string, ArchivedWorkspace>();
  let cut = false;
  let latestSignal: AbortSignal | null = null;

  function hitOf(
    workspace: ArchivedWorkspace,
    matchedAgent: ArchivedWorkspaceAgent | null,
  ): SearchHit<ArchivedWorkspaceHit> {
    let byAgent = hits.get(workspace);
    if (!byAgent) {
      byAgent = new Map();
      hits.set(workspace, byAgent);
    }
    const agentKey = matchedAgent?.id ?? "";
    let hit = byAgent.get(agentKey);
    if (!hit) {
      hit = {
        key: `workspace:${workspace.key}`,
        value: { kind: "archived-workspace", workspace, matchedAgent },
      };
      byAgent.set(agentKey, hit);
    }
    emitted.set(hit.key, workspace);
    return hit;
  }

  /** Best match first. With nothing typed, latest archive first. */
  function rank(
    query: string,
    workspaces: readonly ArchivedWorkspace[],
    /** The host already matched these, on fields the app may not hold. */
    options: { fromHost: boolean },
  ): SearchHit<ArchivedWorkspaceHit>[] {
    const ranked: Ranked[] = [];
    for (const workspace of workspaces) {
      if (isWorkspaceActive(workspace.serverId, workspace.workspaceId)) continue;
      if (!query) {
        ranked.push({ hit: hitOf(workspace, null), matchClass: null });
        continue;
      }
      const match = matchWorkspace(query, workspace);
      if (!match && !options.fromHost) continue;
      ranked.push({
        hit: hitOf(workspace, match?.agents[0] ?? null),
        matchClass: match?.matchClass ?? null,
      });
    }
    return ranked.sort(compareRanked).map((entry) => entry.hit);
  }

  function fromCachedReply(reply: HostArchive): ArchivedWorkspace[] {
    return reply.workspaces.map((payload) => {
      let workspace = fromCache.get(payload);
      if (!workspace) {
        workspace = fromPayload(reply.serverId, payload);
        fromCache.set(payload, workspace);
      }
      return workspace;
    });
  }

  function cachedWorkspaces(serverIds: readonly string[]): ArchivedWorkspace[] {
    return serverIds.flatMap((serverId) => {
      const reply = readRecentArchive(serverId);
      return reply ? fromCachedReply(reply) : [];
    });
  }

  /** Every host's latest archives, when each host's last reply still stands. */
  function currentRecent(
    serverIds: readonly string[],
    includeBackground: boolean,
  ): HostReply | null {
    const replies: HostArchive[] = [];
    for (const serverId of serverIds) {
      const reply = readCurrentRecentArchive(serverId, includeBackground);
      if (!reply) return null;
      replies.push(reply);
    }
    return {
      workspaces: replies.flatMap(fromCachedReply),
      hasMore: replies.some((reply) => reply.hasMore),
    };
  }

  return {
    id: "archived-workspaces",

    get cut() {
      return cut;
    },

    search(query, scope, signal) {
      cut = false;
      latestSignal = signal;
      const typed = query.trim();
      const hosts = connectedArchiveHosts();
      const listing = hosts.listing.map((host) => host.serverId);
      // Nothing typed lists what the hosts last sent, when that still stands, without asking. It
      // is still `later`, so it lands in source order with the other lists.
      const current = typed ? null : currentRecent(listing, scope.includeBackground);
      if (current) {
        cut = current.hasMore;
        return { now: [], later: once(rank("", current.workspaces, { fromHost: true })) };
      }
      const replies: (() => Promise<HostReply>)[] = typed
        ? [
            ...hosts.listing.map((host) => () => searchListingHost(host, typed, signal)),
            ...hosts.history.map((host) => () => inferFromHistory(host, typed)),
          ]
        : hosts.listing.map((host) => () => listRecent(host, scope.includeBackground));
      // Nothing typed, and some host's last reply no longer stands: only the hosts can say.
      const now = typed ? rank(typed, cachedWorkspaces(listing), { fromHost: false }) : [];
      if (replies.length === 0) return { now };
      async function* later() {
        for await (const reply of inArrivalOrder(replies, signal)) {
          if (reply.hasMore && latestSignal === signal) cut = true;
          yield rank(typed, reply.workspaces, { fromHost: true });
        }
      }
      return { now, later: later() };
    },

    stillMatches(query, _scope, hit) {
      return matchWorkspace(query.trim(), hit.value.workspace) !== null;
    },

    onChanged(listener) {
      // COMPAT(workspaceArchiveList): added in v0.21.0, remove gate after 2027-06-07.
      return onOnlineHostFeaturesChange(["workspaceArchiveList", "agentHistorySearch"], listener);
    },

    onGone(listener) {
      const reported = new Set<string>();
      let sessions = useSessionStore.getState().sessions;
      return useSessionStore.subscribe((state) => {
        if (state.sessions === sessions) return;
        sessions = state.sessions;
        for (const [key, workspace] of emitted) {
          const active = isWorkspaceActive(workspace.serverId, workspace.workspaceId);
          if (active && !reported.has(key)) {
            reported.add(key);
            listener(key);
          } else if (!active) {
            reported.delete(key);
          }
        }
      });
    },
  };
}
