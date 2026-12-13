import {
  compareMatchScores,
  scoreTextFields,
  type MatchScore,
} from "@getpaseo/protocol/search/text-match";
import type { SearchBatches, SearchHit, SearchSource } from "@/search";
import { onOnlineHostFeaturesChange, selectHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import {
  fetchArchivedAgentsPage,
  isBackgroundWorkspace,
  type ArchivedAgent,
  type ArchivedAgentsClient,
  type ArchivedAgentsPage,
} from "./fetch";
import { agentHeadOf, readAgentHead, type AgentHeadStore } from "./head";
import type { WorkspaceRef } from "./use-archived-agents";

/** One page of a Command Center list. Reaching its end asks the host for the next. */
const PAGE_SIZE = 50;

export interface ArchivedAgentScope {
  /** The workspace whose archived agents are wanted. Null asks for none. */
  agentsOf: WorkspaceRef | null;
}

/** A host that holds archived agents, and the synced head of each of its workspaces. */
export interface ArchivedAgentsHost {
  serverId: string;
  client: ArchivedAgentsClient;
  /** Whether the host can list only archived agents. Its head says so too, once it has one. */
  canList: boolean;
  /** Null when the host keeps no head. */
  headOf(workspaceId: string): AgentHeadStore | null;
  /** A background workspace's agents are listed only when the host is asked for them. */
  isBackgroundWorkspace(workspaceId: string): boolean;
}

export interface ArchivedAgentSourceOptions {
  /** The hosts to search. Default: the connected host of the asked workspace. */
  hosts?: readonly ArchivedAgentsHost[];
}

function connectedHost(serverId: string): ArchivedAgentsHost | null {
  const runtime = getHostRuntimeStore();
  const client = runtime.getClient(serverId);
  if (!client || runtime.getSnapshot(serverId)?.connectionStatus !== "online") return null;
  const state = useSessionStore.getState();
  return {
    serverId,
    client,
    // COMPAT(archivedAgentsFilter): added in v0.21.0, remove gate after 2027-06-08.
    canList: selectHostFeature(state, serverId, "archivedAgentsFilter"),
    // COMPAT(archiveHeads): added in v0.21.3, remove gate after 2027-06-13.
    headOf: selectHostFeature(state, serverId, "archiveHeads")
      ? (workspaceId) => agentHeadOf({ serverId, workspaceId })
      : () => null,
    isBackgroundWorkspace: (workspaceId) => isBackgroundWorkspace(serverId, workspaceId),
  };
}

function isUnarchived(agent: ArchivedAgent): boolean {
  const current = useSessionStore.getState().sessions[agent.serverId]?.agents.get(agent.id);
  return current !== undefined && current.archivedAt == null;
}

function matchTitle(query: string, agent: ArchivedAgent): MatchScore | null {
  return scoreTextFields(query, [agent.title ?? ""], { typoTolerant: true });
}

/** Best match first, then latest archive. The head is latest archive first already. */
function matchHead(query: string, agents: readonly ArchivedAgent[]): ArchivedAgent[] {
  if (!query) return [...agents];
  const matched: { agent: ArchivedAgent; score: MatchScore }[] = [];
  for (const agent of agents) {
    const score = matchTitle(query, agent);
    if (score) matched.push({ agent, score });
  }
  return matched
    .sort((left, right) => compareMatchScores(left.score, right.score))
    .map(({ agent }) => agent);
}

/** Rows held in memory, answered as `later` so they land in source order with the other lists. */
async function* landingInSourceOrder<T>(hits: readonly SearchHit<T>[]): SearchBatches<T> {
  yield hits;
}

/**
 * The archived agents of one workspace. A typed query's `now` matches the workspace's synced head;
 * with nothing typed, the head is `later`, in source order with the other lists. A head that
 * holds every archived agent is the whole answer; past a cut head, or on a host that keeps no
 * head, the host is asked: a query searches everything, and the end of the list pages on.
 */
export function createArchivedAgentSource(
  options: ArchivedAgentSourceOptions = {},
): SearchSource<ArchivedAgentScope, ArchivedAgent> {
  const emitted = new Map<string, ArchivedAgent>();
  const injected = options.hosts;
  /** The head of the workspace asked last, watched for when it first arrives. */
  let watched: { workspace: WorkspaceRef; head: AgentHeadStore } | null = null;
  const headWatchers = new Set<() => void>();

  function hostOf(serverId: string): ArchivedAgentsHost | null {
    if (injected) return injected.find((host) => host.serverId === serverId) ?? null;
    return connectedHost(serverId);
  }

  /** A page answered before an agent was restored still names it, so it is left out here. */
  function hitsOf(agents: readonly ArchivedAgent[]): SearchHit<ArchivedAgent>[] {
    return agents
      .filter((agent) => !isUnarchived(agent))
      .map((agent) => {
        const key = `archived-agent:${agent.serverId}:${agent.id}`;
        emitted.set(key, agent);
        return { key, value: agent };
      });
  }

  function watch(workspace: WorkspaceRef, head: AgentHeadStore) {
    if (watched?.head === head) return;
    watched = { workspace, head };
    for (const notify of headWatchers) notify();
  }

  return {
    id: "archived-agents",

    search(query, scope) {
      const workspace = scope.agentsOf;
      if (!workspace) return { now: [] };
      const host = hostOf(workspace.serverId);
      if (!host) return { now: [] };
      const headStore = host.headOf(workspace.workspaceId);
      if (headStore) watch(workspace, headStore);
      const head = headStore ? readAgentHead(workspace, headStore) : null;
      const search = query.trim();
      if (!head && !host.canList) return { now: [] };

      async function fetchPage(cursor: string | null, limit: number): Promise<ArchivedAgentsPage> {
        try {
          return await fetchArchivedAgentsPage({
            client: host!.client,
            serverId: workspace!.serverId,
            workspaceId: workspace!.workspaceId,
            inBackgroundWorkspace: host!.isBackgroundWorkspace(workspace!.workspaceId),
            search,
            limit,
            cursor,
          });
        } catch (error) {
          throw new Error(toErrorMessage(error), { cause: error });
        }
      }

      /**
       * Pages from the host, the first `firstLimit` long. The cursor moves on only when a page
       * arrives, so iterating again after a failure asks for the failed page.
       */
      function pagesFrom(firstLimit: number): SearchBatches<ArchivedAgent> {
        let cursor: string | null | undefined;
        return {
          async *[Symbol.asyncIterator]() {
            while (cursor !== null) {
              const page = await fetchPage(cursor ?? null, cursor ? PAGE_SIZE : firstLimit);
              cursor = page.nextCursor;
              yield hitsOf(page.agents);
            }
          },
        };
      }

      const now = head ? hitsOf(matchHead(search, head.agents)) : [];
      if (head && !search) {
        // Nothing typed lists rather than searches, so the head lands in source order with the
        // other lists. The first page past a cut head covers the head too; the rows it repeats
        // are not placed again.
        const listed = { now: [], later: landingInSourceOrder(now) };
        if (head.meta.complete) return listed;
        return { ...listed, older: pagesFrom(head.agents.length + PAGE_SIZE) };
      }
      if (head?.meta.complete) return { now };

      // The host searches everything. `later` is its first page and `older` every page after it.
      // Each pass over `older` goes on from the last page that arrived, so one that failed is
      // asked for again.
      const pages = pagesFrom(PAGE_SIZE);
      let first: Promise<IteratorResult<readonly SearchHit<ArchivedAgent>[]>> | null = null;
      const firstPage = () => (first ??= pages[Symbol.asyncIterator]().next());
      async function* later() {
        const page = await firstPage();
        if (!page.done) yield page.value;
      }
      const older: SearchBatches<ArchivedAgent> = {
        async *[Symbol.asyncIterator]() {
          await firstPage();
          yield* pages;
        },
      };
      return { now, later: later(), older };
    },

    stillMatches(query, scope, hit) {
      const agent = hit.value;
      const workspace = scope.agentsOf;
      if (workspace?.serverId !== agent.serverId || workspace.workspaceId !== agent.workspaceId) {
        return false;
      }
      return matchTitle(query.trim(), agent) !== null;
    },

    onChanged(listener) {
      // The asked workspace's head arriving answers what its host was asked. Its later changes
      // do not re-ask: rows already placed stay where they are.
      let stopHead: (() => void) | null = null;
      const followWatched = () => {
        stopHead?.();
        stopHead = null;
        const current = watched;
        if (!current) return;
        let hadHead = readAgentHead(current.workspace, current.head) !== null;
        stopHead = current.head.subscribe(() => {
          const hasHead = readAgentHead(current.workspace, current.head) !== null;
          if (hasHead && !hadHead) listener();
          hadHead = hasHead;
        });
      };
      headWatchers.add(followWatched);
      followWatched();
      // COMPAT(archivedAgentsFilter): added in v0.21.0, remove gate after 2027-06-08.
      const stopHosts = injected
        ? () => {}
        : onOnlineHostFeaturesChange(["archivedAgentsFilter", "archiveHeads"], listener);
      return () => {
        headWatchers.delete(followWatched);
        stopHead?.();
        stopHosts();
      };
    },

    onGone(listener) {
      const reported = new Set<string>();
      let sessions = useSessionStore.getState().sessions;
      return useSessionStore.subscribe((state) => {
        if (state.sessions === sessions) return;
        sessions = state.sessions;
        for (const [key, agent] of emitted) {
          if (reported.has(key) || !isUnarchived(agent)) continue;
          reported.add(key);
          listener(key);
        }
      });
    },
  };
}
