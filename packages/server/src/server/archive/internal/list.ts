import { matchArchivedWorkspace } from "@getpaseo/protocol/search/archived-workspace-match";
import type { ArchivedWorkspacePayload, WorkspaceArchiveListRequest } from "../../messages.js";
import type { AgentStorage } from "../../agent/agent-storage.js";
import {
  resolveWorkspaceDisplayName,
  type PersistedProjectRecord,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import {
  agentsOfWorkspaces,
  latestArchiveFirst,
  projectNameOf,
  projectNamesOf,
  restorableArchivePages,
  restorableArchives,
  toArchivedWorkspacePayload,
  type ArchivedRecord,
} from "./rows.js";

/** Matched agents sent along with the latest one, so one busy workspace cannot swell a reply. */
const MATCHED_AGENT_LIMIT = 4;
/** Archives read at a time while a query looks for matches. */
const QUERY_PAGE_SIZE = 200;

export interface WorkspaceArchiveListDependencies {
  workspaceRegistry: Pick<WorkspaceRegistry, "get" | "listArchived">;
  listProjects(): Promise<PersistedProjectRecord[]>;
  agentStorage: Pick<AgentStorage, "listByWorkspaces">;
}

export type WorkspaceArchiveListQuery = Pick<
  WorkspaceArchiveListRequest,
  "limit" | "query" | "workspaceId" | "includeBackground" | "before"
> & {
  /** Whether workspaces without a project count toward the page. Legacy clients cannot show them. */
  includeProjectless?: boolean;
};

/**
 * Archived workspaces, latest archive first. A workspace whose project was removed is left out:
 * the host can no longer restore it. A projectless workspace has no project and is always listed
 * unless the client cannot show it.
 */
export async function listArchivedWorkspaces({
  dependencies,
  request,
}: {
  dependencies: WorkspaceArchiveListDependencies;
  request: WorkspaceArchiveListQuery;
}): Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }> {
  const projectNames = projectNamesOf(await dependencies.listProjects());
  const query = request.query?.trim();
  const pageSize = query ? QUERY_PAGE_SIZE : request.limit + 1;
  const workspaces: ArchivedWorkspacePayload[] = [];
  for await (const page of candidatePages({ dependencies, request, projectNames, pageSize })) {
    // Agents are read only for rows that can be returned, or to match a query.
    const read = query ? page : page.slice(0, request.limit - workspaces.length);
    const agentsByWorkspace = await agentsOfWorkspaces(dependencies.agentStorage, read);
    for (const workspace of read) {
      const projectName = projectNameOf(workspace, projectNames);
      const agents = agentsByWorkspace.get(workspace.workspaceId)!;
      const match = query
        ? matchArchivedWorkspace({
            query,
            names: [
              resolveWorkspaceDisplayName(workspace),
              projectName ?? "",
              workspace.branch ?? "",
            ],
            agents,
          })
        : { agents: [] };
      if (!match) continue;
      if (workspaces.length === request.limit) return { workspaces, hasMore: true };
      const latest = agents.slice(0, 1);
      const matched = match.agents.filter((agent) => agent !== latest[0]);
      workspaces.push(
        toArchivedWorkspacePayload({
          workspace,
          projectName,
          agents: [...latest, ...matched.slice(0, MATCHED_AGENT_LIMIT)],
        }),
      );
    }
    if (read.length < page.length) return { workspaces, hasMore: true };
  }
  return { workspaces, hasMore: false };
}

/** The archives a request can return: the one it names, or all of them, page by page. */
async function* candidatePages(input: {
  dependencies: WorkspaceArchiveListDependencies;
  request: WorkspaceArchiveListQuery;
  projectNames: ReadonlyMap<string, string>;
  pageSize: number;
}): AsyncGenerator<ArchivedRecord[]> {
  const { dependencies, request, projectNames, pageSize } = input;
  const { before, includeBackground, workspaceId } = request;
  const includeProjectless = request.includeProjectless ?? true;
  if (!workspaceId) {
    yield* restorableArchivePages(dependencies.workspaceRegistry, {
      projectNames,
      includeProjectless,
      background: includeBackground ? undefined : false,
      before,
      pageSize,
    });
    return;
  }
  const workspace = await dependencies.workspaceRegistry.get(workspaceId);
  yield restorableArchives(workspace ? [workspace] : [], projectNames, {
    includeProjectless,
  }).filter(
    (candidate) =>
      (includeBackground || !candidate.background) &&
      (!before || latestArchiveFirst(before, candidate) < 0),
  );
}
