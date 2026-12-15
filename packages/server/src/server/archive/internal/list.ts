import { matchArchivedWorkspace } from "@getpaseo/protocol/search/archived-workspace-match";
import type { ArchivedWorkspacePayload, WorkspaceArchiveListRequest } from "../../messages.js";
import type { AgentStorage } from "../../agent/agent-storage.js";
import {
  resolveWorkspaceDisplayName,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
} from "../../workspace-registry.js";
import {
  agentsOfWorkspaces,
  archivedCandidates,
  latestArchiveFirst,
  projectNameOf,
  projectNamesOf,
  toArchivedWorkspacePayload,
} from "./rows.js";

/** Matched agents sent along with the latest one, so one busy workspace cannot swell a reply. */
const MATCHED_AGENT_LIMIT = 4;

export interface WorkspaceArchiveListDependencies {
  listWorkspaces(): Promise<PersistedWorkspaceRecord[]>;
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
  const { before } = request;
  const candidates = archivedCandidates(await dependencies.listWorkspaces(), projectNames, {
    includeProjectless: request.includeProjectless ?? true,
  }).filter(
    (workspace) =>
      (request.includeBackground || !workspace.background) &&
      (!request.workspaceId || workspace.workspaceId === request.workspaceId) &&
      (!before || latestArchiveFirst(before, workspace) < 0),
  );

  const query = request.query?.trim();
  // Agents are read only for rows that can be returned, or to match a query.
  const read = query ? candidates : candidates.slice(0, request.limit);
  const agentsByWorkspace = await agentsOfWorkspaces(dependencies.agentStorage, read);
  const workspaces: ArchivedWorkspacePayload[] = [];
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
  return { workspaces, hasMore: read.length < candidates.length };
}
