import { matchArchivedWorkspace } from "@getpaseo/protocol/search/archived-workspace-match";
import { compareMatchClasses, type MatchClass } from "@getpaseo/protocol/search/text-match";
import { onOnlineHostFeaturesChange } from "@/runtime/host-features";
import type { SearchHit, SearchSource } from "@/search";
import { useSessionStore } from "@/stores/session-store";
import { ARCHIVE_HEAD_LIMIT } from "@getpaseo/client";
import {
  onWorkspaceHeadsChange,
  readWorkspaceHead,
  type ArchiveCursor,
  type WorkspaceHeadView,
} from "./head";
import {
  connectedArchiveHosts,
  inArrivalOrder,
  inferFromHistory,
  isWorkspaceActive,
  listOlder,
  listRecent,
  searchListingHost,
  type ArchiveListingHost,
  type ArchiveSearchHosts,
} from "./host-search";
import { latestArchiveFirst, type ArchivedWorkspace, type ArchivedWorkspaceAgent } from "./hosts";

export interface ArchiveScope {
  /** List background workspaces too. A typed query always finds them. */
  includeBackground: boolean;
  serverId?: string;
}

/** An archived workspace a search found, and the agent whose title matched, if one did. */
export interface ArchivedWorkspaceHit {
  kind: "archived-workspace";
  workspace: ArchivedWorkspace;
  matchedAgent: ArchivedWorkspaceAgent | null;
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

/**
 * Where the host's archive continues past its head: after whichever cut point, of each kind the
 * head holds in full, comes first in the host's archive order. Rows of the other kind past that
 * point are in the head already. The head's rows are in that order, ties included, so the
 * position decides and timestamps alone do not.
 */
function olderThanHead(head: WorkspaceHeadView, includeBackground: boolean): ArchiveCursor | null {
  let continueAt: number | null = null;
  for (const background of includeBackground ? [false, true] : [false]) {
    const rowsOfKind = head.rows.filter((row) => row.background === background);
    const oldest = rowsOfKind.at(-1);
    if (rowsOfKind.length < ARCHIVE_HEAD_LIMIT || !oldest) continue;
    const at = head.rows.indexOf(oldest);
    continueAt = continueAt === null ? at : Math.min(continueAt, at);
  }
  return continueAt === null ? null : (head.rows[continueAt]?.cursor ?? null);
}

export interface ArchivedWorkspaceSourceOptions {
  /** The hosts to search. Default: every connected host, read when a search starts. */
  hosts?: readonly ArchiveListingHost[];
}

/**
 * Everything archived, on every connected host. A typed query's `now` matches each host's synced
 * head; with nothing typed, the heads are `later`, in source order with the other lists. A host
 * whose head holds everything is not asked; one whose head is cut is asked to search the rest,
 * and pages past its head with nothing typed. A host with no head in memory answers from its
 * list request, or from its agent history when it cannot list.
 */
export function createArchivedWorkspaceSource(
  options: ArchivedWorkspaceSourceOptions = {},
): SearchSource<ArchiveScope, ArchivedWorkspaceHit> {
  /** One hit per workspace and matched agent, so a row is the same object on every keystroke. */
  const hits = new WeakMap<ArchivedWorkspace, Map<string, SearchHit<ArchivedWorkspaceHit>>>();
  const emitted = new Map<string, ArchivedWorkspace>();
  const injected = options.hosts;

  function readHosts(): ArchiveSearchHosts {
    return injected ? { listing: [...injected], history: [] } : connectedArchiveHosts();
  }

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
    origin: { fromHost: boolean },
  ): SearchHit<ArchivedWorkspaceHit>[] {
    const ranked: Ranked[] = [];
    for (const workspace of workspaces) {
      if (isWorkspaceActive(workspace.serverId, workspace.workspaceId)) continue;
      if (!query) {
        ranked.push({ hit: hitOf(workspace, null), matchClass: null });
        continue;
      }
      const match = matchWorkspace(query, workspace);
      if (!match && !origin.fromHost) continue;
      ranked.push({
        hit: hitOf(workspace, match?.agents[0] ?? null),
        matchClass: match?.matchClass ?? null,
      });
    }
    return ranked.sort(compareRanked).map((entry) => entry.hit);
  }

  function headOf(host: ArchiveListingHost): WorkspaceHeadView | null {
    return host.head ? readWorkspaceHead(host.serverId, host.head) : null;
  }

  function scopedHosts(serverId?: string): ArchiveSearchHosts {
    const hosts = readHosts();
    if (!serverId) return hosts;
    return {
      listing: hosts.listing.filter((host) => host.serverId === serverId),
      history: hosts.history.filter((host) => host.serverId === serverId),
    };
  }

  /** The listing hosts whose head is in memory. */
  function hostsWithHeads(): Set<string> {
    return new Set(
      readHosts()
        .listing.filter((host) => headOf(host) !== null)
        .map((host) => host.serverId),
    );
  }

  return {
    id: "archived-workspaces",

    search(query, scope, signal) {
      const typed = query.trim();
      const hosts = scopedHosts(scope.serverId);
      const inMemory: ArchivedWorkspace[] = [];
      const replies: (() => Promise<ArchivedWorkspace[]>)[] = [];
      const older: { host: ArchiveListingHost; before: ArchiveCursor }[] = [];
      for (const host of hosts.listing) {
        const head = headOf(host);
        if (!head) {
          // No head in memory: the host's list request is the answer.
          replies.push(
            typed
              ? () => searchListingHost(host, typed, signal)
              : () => listRecent(host, scope.includeBackground, signal),
          );
          continue;
        }
        for (const row of head.rows) {
          if (scope.includeBackground || !row.background) inMemory.push(row.workspace);
        }
        if (head.meta.complete) continue;
        if (typed) {
          replies.push(() => searchListingHost(host, typed, signal));
          continue;
        }
        const before = olderThanHead(head, scope.includeBackground);
        if (before) older.push({ host, before });
      }
      if (typed) {
        for (const host of hosts.history) replies.push(() => inferFromHistory(host, typed));
      }

      // Nothing typed lists rather than searches: the heads answer as a host that replied at once,
      // so they land in source order with the other lists.
      if (!typed && inMemory.length > 0) {
        replies.unshift(async () => inMemory);
      }

      const now = typed ? rank(typed, inMemory, { fromHost: false }) : [];
      async function* later() {
        for await (const workspaces of inArrivalOrder(replies, signal)) {
          yield rank(typed, workspaces, { fromHost: true });
        }
      }
      async function* olderPages() {
        for await (const page of listOlder(older, scope.includeBackground, signal)) {
          yield rank("", page, { fromHost: true });
        }
      }
      return {
        now,
        ...(replies.length > 0 ? { later: later() } : {}),
        ...(older.length > 0 ? { older: { [Symbol.asyncIterator]: olderPages } } : {}),
      };
    },

    stillMatches(query, _scope, hit) {
      return matchWorkspace(query.trim(), hit.value.workspace) !== null;
    },

    onChanged(listener) {
      // A head that arrives answers what its host was asked. Its later changes do not re-ask:
      // rows already placed stay where they are.
      let withHeads = hostsWithHeads();
      const check = () => {
        const next = hostsWithHeads();
        const arrived = [...next].some((serverId) => !withHeads.has(serverId));
        withHeads = next;
        if (arrived) listener();
      };
      if (injected) {
        const stops = injected.flatMap((host) => (host.head ? [host.head.subscribe(check)] : []));
        return () => {
          for (const stop of stops) stop();
        };
      }
      const stopHeads = onWorkspaceHeadsChange(check);
      // COMPAT(workspaceArchiveList): added in v0.21.0, remove gate after 2027-06-07.
      const stopHosts = onOnlineHostFeaturesChange(
        ["workspaceArchiveList", "agentHistorySearch", "archiveHeads"],
        () => {
          withHeads = hostsWithHeads();
          listener();
        },
      );
      return () => {
        stopHeads();
        stopHosts();
      };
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
