import { scoreTextFields } from "@getpaseo/protocol/search/text-match";
import type { SearchHit, SearchSource } from "@/search";
import { onOnlineHostFeaturesChange, selectHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import { fetchArchivedAgentsPage, type ArchivedAgent, type ArchivedAgentsPage } from "./fetch";
import { fetchLatestArchivedAgents, readCurrentLatestArchivedAgents } from "./latest";
import type { WorkspaceRef } from "./use-archived-agents";

/** One page of a Command Center list. Reaching its end asks the host for the next. */
const PAGE_SIZE = 50;

export interface ArchivedAgentScope {
  /** The workspace whose archived agents are wanted. Null asks for none. */
  agentsOf: WorkspaceRef | null;
}

function isUnarchived(agent: ArchivedAgent): boolean {
  const current = useSessionStore.getState().sessions[agent.serverId]?.agents.get(agent.id);
  return current !== undefined && current.archivedAt == null;
}

/**
 * The archived agents of one workspace, searched on its host. `later` is the first page and
 * `older` every page after it. With nothing typed, a cached first page that still stands is the
 * first page, so a warm list lands at once, still in source order with the other lists.
 */
export function createArchivedAgentSource(): SearchSource<ArchivedAgentScope, ArchivedAgent> {
  const emitted = new Map<string, ArchivedAgent>();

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

  return {
    id: "archived-agents",

    search(query, scope) {
      const workspace = scope.agentsOf;
      if (!workspace) return { now: [] };
      const runtime = getHostRuntimeStore();
      const client = runtime.getClient(workspace.serverId);
      const online = runtime.getSnapshot(workspace.serverId)?.connectionStatus === "online";
      // COMPAT(archivedAgentsFilter): added in v0.21.0, remove gate after 2027-06-08.
      const supported = selectHostFeature(
        useSessionStore.getState(),
        workspace.serverId,
        "archivedAgentsFilter",
      );
      if (!client || !online || !supported) return { now: [] };

      const search = query.trim();
      async function fetchPage(cursor: string | null): Promise<ArchivedAgentsPage> {
        try {
          if (!search && !cursor) {
            return await fetchLatestArchivedAgents({
              client: client!,
              workspace: workspace!,
              pageSize: PAGE_SIZE,
            });
          }
          return await fetchArchivedAgentsPage({
            client: client!,
            serverId: workspace!.serverId,
            workspaceId: workspace!.workspaceId,
            search,
            limit: PAGE_SIZE,
            cursor,
          });
        } catch (error) {
          throw new Error(toErrorMessage(error), { cause: error });
        }
      }
      const current = search ? undefined : readCurrentLatestArchivedAgents(workspace, PAGE_SIZE);
      let first: Promise<ArchivedAgentsPage> | null = current ? Promise.resolve(current) : null;
      const firstPage = () => (first ??= fetchPage(null));

      async function* later() {
        yield hitsOf((await firstPage()).agents);
      }
      // The next page to read, once the first is in. It moves on only when a page arrives, so
      // iterating again after a failure asks for the failed page.
      let cursor: string | null | undefined;
      const older = {
        async *[Symbol.asyncIterator]() {
          if (cursor === undefined) cursor = (await firstPage()).nextCursor;
          while (cursor) {
            const page = await fetchPage(cursor);
            cursor = page.nextCursor;
            yield hitsOf(page.agents);
          }
        },
      };
      return { now: [], later: later(), older };
    },

    stillMatches(query, scope, hit) {
      const agent = hit.value;
      const workspace = scope.agentsOf;
      if (workspace?.serverId !== agent.serverId || workspace.workspaceId !== agent.workspaceId) {
        return false;
      }
      return scoreTextFields(query.trim(), [agent.title ?? ""], { typoTolerant: true }) !== null;
    },

    onChanged(listener) {
      // COMPAT(archivedAgentsFilter): added in v0.21.0, remove gate after 2027-06-08.
      return onOnlineHostFeaturesChange(["archivedAgentsFilter"], listener);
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
