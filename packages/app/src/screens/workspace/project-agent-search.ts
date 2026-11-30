import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";

export const PROJECT_AGENT_SEARCH_LIMIT = 50;

export interface ProjectAgentSearchInput {
  agents: readonly AggregatedAgent[];
  serverId: string;
  workspaceId: string;
  projectId: string | null | undefined;
  /** `workspaceId -> projectId`, read from the session's workspace map. */
  workspaceProjectById: ReadonlyMap<string, string>;
  workspaceNameById?: ReadonlyMap<string, string>;
  projectRootPath: string | null | undefined;
  query: string;
  limit?: number;
  /** The quick-open palette lists recent agents before the user types. */
  emptyQueryReturnsAll?: boolean;
}

function normalizePath(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/** Archived workspaces can be missing from the workspace map, so fall back to the cwd. */
export function isUnderProjectRoot(
  cwd: string | null | undefined,
  projectRootPath: string | null | undefined,
): boolean {
  const normalizedCwd = normalizePath(cwd);
  const normalizedRoot = normalizePath(projectRootPath);
  if (!normalizedCwd || !normalizedRoot) {
    return false;
  }
  return normalizedCwd === normalizedRoot || normalizedCwd.startsWith(`${normalizedRoot}/`);
}

function matchesQuery(
  agent: AggregatedAgent,
  workspaceName: string | undefined,
  query: string,
): boolean {
  if (agent.title?.toLowerCase().includes(query)) {
    return true;
  }
  if (agent.id.toLowerCase().includes(query)) {
    return true;
  }
  return workspaceName ? workspaceName.toLowerCase().includes(query) : false;
}

function activityTime(agent: AggregatedAgent): number {
  const value = agent.lastActivityAt ?? agent.createdAt;
  if (!value) {
    return 0;
  }
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

function isAgentInProject(
  agent: AggregatedAgent,
  input: ProjectAgentSearchInput,
  projectId: string | null,
): boolean {
  if (!projectId) {
    return agent.workspaceId === input.workspaceId;
  }
  const agentProjectId = input.workspaceProjectById.get(agent.workspaceId ?? "");
  if (agentProjectId) {
    return agentProjectId === projectId;
  }
  return isUnderProjectRoot(agent.cwd, input.projectRootPath);
}

/**
 * Agents of the workspace's project, newest activity first. The project is the unit the
 * sidebar groups worktrees under, so an agent from a sibling worktree is still "this project".
 * An empty query returns nothing unless the caller lists recents (`emptyQueryReturnsAll`).
 */
export function selectProjectAgentMatches(input: ProjectAgentSearchInput): AggregatedAgent[] {
  const query = input.query.trim().toLowerCase();
  if (!query && !input.emptyQueryReturnsAll) {
    return [];
  }
  const limit = input.limit ?? PROJECT_AGENT_SEARCH_LIMIT;
  const projectId = input.projectId ?? null;
  const matches: AggregatedAgent[] = [];
  for (const agent of input.agents) {
    if (agent.serverId !== input.serverId) {
      continue;
    }
    if (!isAgentInProject(agent, input, projectId)) {
      continue;
    }
    if (query) {
      const workspaceName = input.workspaceNameById?.get(agent.workspaceId ?? "");
      if (!matchesQuery(agent, workspaceName, query)) {
        continue;
      }
    }
    matches.push(agent);
  }
  matches.sort((a, b) => activityTime(b) - activityTime(a));
  return matches.slice(0, limit);
}
