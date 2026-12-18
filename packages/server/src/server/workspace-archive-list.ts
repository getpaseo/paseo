import { matchAgentIdQuery, scoreTextFields } from "@getpaseo/protocol/search/text-match";
import type { ArchivedWorkspacePayload, WorkspaceArchiveListRequest } from "./messages.js";
import type { AgentStorage, StoredAgentRecord } from "./agent/agent-storage.js";
import {
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
} from "./workspace-registry.js";

/** Matched agents sent along with the latest one, so one busy workspace cannot swell a reply. */
const MATCHED_AGENT_LIMIT = 4;

export interface WorkspaceArchiveListDependencies {
  listWorkspaces(): Promise<PersistedWorkspaceRecord[]>;
  listProjects(): Promise<PersistedProjectRecord[]>;
  agentStorage: Pick<AgentStorage, "listByWorkspaces">;
}

export type WorkspaceArchiveListQuery = Pick<
  WorkspaceArchiveListRequest,
  "limit" | "query" | "workspaceId" | "includeBackground"
>;

type ArchivedRecord = PersistedWorkspaceRecord & { archivedAt: string };

function isArchived(workspace: PersistedWorkspaceRecord): workspace is ArchivedRecord {
  return workspace.archivedAt !== null;
}

function latestArchiveFirst(left: ArchivedRecord, right: ArchivedRecord): number {
  return (
    right.archivedAt.localeCompare(left.archivedAt) ||
    left.workspaceId.localeCompare(right.workspaceId)
  );
}

/**
 * When the user last used the chat. Not its activity time: archiving rewrites that, so it would
 * order agents by which one happened to be archived last.
 */
function lastUsedAt(agent: StoredAgentRecord): string {
  return agent.lastUserMessageAt ?? agent.createdAt;
}

async function listWorkspaceAgents(
  dependencies: WorkspaceArchiveListDependencies,
  workspace: PersistedWorkspaceRecord,
): Promise<StoredAgentRecord[]> {
  const records = await dependencies.agentStorage.listByWorkspaces([workspace.workspaceId], {
    includeArchived: true,
  });
  // Every agent of a background workspace is background; elsewhere those stay hidden.
  return records
    .filter((agent) => !agent.internal && (workspace.background || !agent.background))
    .sort((left, right) => lastUsedAt(right).localeCompare(lastUsedAt(left)));
}

/**
 * Matches the names people recall, as agent history search does: the workspace's own, those
 * together with one agent's title, or a strict agent-ID prefix/substring. Null when the workspace
 * does not match.
 */
function matchArchivedWorkspace(input: {
  query: string;
  names: string[];
  agents: readonly StoredAgentRecord[];
}): { agents: StoredAgentRecord[] } | null {
  const matches = (fields: string[]) =>
    scoreTextFields(input.query, fields, { typoTolerant: true }) !== null;
  const idMatchedAgents = input.agents.filter(
    (agent) => matchAgentIdQuery(input.query, agent.id) !== null,
  );
  if (matches(input.names)) return { agents: idMatchedAgents };
  const textMatchedAgents = input.agents.filter((agent) =>
    matches([...input.names, agent.title ?? ""]),
  );
  if (idMatchedAgents.length === 0 && textMatchedAgents.length === 0) return null;
  const seen = new Set(idMatchedAgents.map((agent) => agent.id));
  const agents = [...idMatchedAgents, ...textMatchedAgents.filter((agent) => !seen.has(agent.id))];
  return { agents };
}

function toPayload(input: {
  workspace: ArchivedRecord;
  projectName: string;
  agents: readonly StoredAgentRecord[];
  matched: readonly StoredAgentRecord[];
}): ArchivedWorkspacePayload {
  const latest = input.agents.slice(0, 1);
  const matched = input.matched.filter((agent) => agent !== latest[0]);
  return {
    workspaceId: input.workspace.workspaceId,
    projectId: input.workspace.projectId,
    projectName: input.projectName,
    name: resolveWorkspaceDisplayName(input.workspace),
    branch: input.workspace.branch,
    archivedAt: input.workspace.archivedAt,
    agents: [...latest, ...matched.slice(0, MATCHED_AGENT_LIMIT)].map((agent) => ({
      id: agent.id,
      title: agent.title ?? null,
      provider: agent.provider,
    })),
  };
}

/**
 * Archived workspaces, latest archive first. A workspace whose project was removed is left out:
 * the host can no longer restore it.
 */
export async function listArchivedWorkspaces({
  dependencies,
  request,
}: {
  dependencies: WorkspaceArchiveListDependencies;
  request: WorkspaceArchiveListQuery;
}): Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }> {
  const projectNames = new Map(
    (await dependencies.listProjects()).map((project) => [
      project.projectId,
      resolveProjectDisplayName(project),
    ]),
  );
  const candidates = (await dependencies.listWorkspaces())
    .filter(isArchived)
    .filter(
      (workspace) =>
        projectNames.has(workspace.projectId) &&
        (request.includeBackground || !workspace.background) &&
        (!request.workspaceId || workspace.workspaceId === request.workspaceId),
    )
    .sort(latestArchiveFirst);

  const query = request.query?.trim();
  const workspaces: ArchivedWorkspacePayload[] = [];
  for (const workspace of candidates) {
    const projectName = projectNames.get(workspace.projectId)!;
    // Agents are read only for rows that can be returned, or to match a query.
    if (!query && workspaces.length === request.limit) return { workspaces, hasMore: true };
    const agents = await listWorkspaceAgents(dependencies, workspace);
    const match = query
      ? matchArchivedWorkspace({
          query,
          names: [resolveWorkspaceDisplayName(workspace), projectName, workspace.branch ?? ""],
          agents,
        })
      : { agents: [] };
    if (!match) continue;
    if (workspaces.length === request.limit) return { workspaces, hasMore: true };
    workspaces.push(toPayload({ workspace, projectName, agents, matched: match.agents }));
  }
  return { workspaces, hasMore: false };
}
