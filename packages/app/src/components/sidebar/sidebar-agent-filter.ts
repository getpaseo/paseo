import { resolveAgentLabel } from "@/agent-presentation";
import {
  joinSubtitleParts,
  type CommandCenterWorkspaceAgent,
  type CommandCenterWorkspaceResult,
} from "@/command-center/results";
import { createWorkspaceRanker } from "@/command-center/workspace-search";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";

export interface SidebarFilterAgent {
  id: string;
  serverId: string;
  workspaceId?: string | null;
  title: string | null;
  provider: string;
  lastActivityAt: Date;
}

export interface SidebarAgentFilterResult {
  workspaces: SidebarWorkspaceEntry[];
  matchedAgentByWorkspaceKey: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
  rankByWorkspaceKey: ReadonlyMap<string, number>;
}

const EMPTY_WORKSPACE_AGENTS: readonly CommandCenterWorkspaceAgent[] = [];
const EMPTY_MATCHED_AGENTS: ReadonlyMap<string, CommandCenterWorkspaceAgent> = new Map();
const EMPTY_RANKS: ReadonlyMap<string, number> = new Map();
const rankWorkspaces = createWorkspaceRanker();

function noop(): void {}

interface WorkspaceAgentGroup {
  titled: CommandCenterWorkspaceAgent[];
  untitled: CommandCenterWorkspaceAgent[];
}

export function hasActiveSidebarSearchQuery(query: string): boolean {
  return query.trim().length > 0;
}

/**
 * Group each workspace's agents most-recent-first, keeping untitled agents apart so only agent-ID
 * queries match them — matching Command Center's `groupWorkspaceAgents`.
 */
function groupAgentsByWorkspace(
  agents: readonly SidebarFilterAgent[],
): Map<string, WorkspaceAgentGroup> {
  const byWorkspace = new Map<string, WorkspaceAgentGroup>();
  const newestFirst = [...agents].sort(
    (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
  );
  for (const agent of newestFirst) {
    if (!agent.workspaceId) continue;
    const key = `${agent.serverId}:${agent.workspaceId}`;
    const group = byWorkspace.get(key) ?? { titled: [], untitled: [] };
    const title = resolveAgentLabel(agent.title);
    if (title) {
      group.titled.push({ id: agent.id, title, provider: agent.provider });
    } else {
      group.untitled.push({ id: agent.id, title: agent.id, provider: agent.provider });
    }
    byWorkspace.set(key, group);
  }
  return byWorkspace;
}

function toWorkspaceCandidate(input: {
  workspace: SidebarWorkspaceEntry;
  agentGroup: WorkspaceAgentGroup | undefined;
  hostLabel: string | null;
}): CommandCenterWorkspaceResult {
  const { workspace, agentGroup, hostLabel } = input;
  const distinctName =
    workspace.title && workspace.title !== workspace.name ? workspace.name : null;

  return {
    kind: "workspace",
    id: workspace.workspaceKey,
    title: workspace.title ?? workspace.name,
    subtitle: joinSubtitleParts([
      hostLabel,
      workspace.projectName,
      workspace.currentBranch,
      distinctName,
      ...(workspace.labels ?? []),
    ]),
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    project: {
      viewKey: workspace.projectViewKey,
      name: workspace.projectName,
      iconDataUri: null,
    },
    changeRequestNumber: workspace.prHint?.number ?? null,
    activityAt: workspace.statusEnteredAt,
    agents: agentGroup?.titled ?? EMPTY_WORKSPACE_AGENTS,
    untitledAgents: agentGroup?.untitled ?? EMPTY_WORKSPACE_AGENTS,
    matchedAgent: null,
    archived: false,
    background: workspace.background ?? false,
    run: noop,
    openAgent: noop,
  };
}

/**
 * Filter and rank sidebar workspaces using the same matcher as Command Center's agent chooser:
 * per-token multi-field matching across title, project, branch, labels, multi-host label,
 * change-request numbers (`#42`, `pr 42`, `mr!42`), agent titles, and agent ID prefixes/substrings.
 */
export function filterWorkspacesByQuery(input: {
  workspaces: readonly SidebarWorkspaceEntry[];
  agents: readonly SidebarFilterAgent[];
  hostLabelsByServerId?: ReadonlyMap<string, string>;
  query: string;
}): SidebarAgentFilterResult {
  if (!hasActiveSidebarSearchQuery(input.query)) {
    return {
      workspaces: [...input.workspaces],
      matchedAgentByWorkspaceKey: EMPTY_MATCHED_AGENTS,
      rankByWorkspaceKey: EMPTY_RANKS,
    };
  }

  const agentsByWorkspace = groupAgentsByWorkspace(input.agents);
  const hostLabels =
    input.hostLabelsByServerId && input.hostLabelsByServerId.size > 1
      ? input.hostLabelsByServerId
      : null;
  const entryByWorkspaceKey = new Map<string, SidebarWorkspaceEntry>();
  const candidates: CommandCenterWorkspaceResult[] = [];

  for (const workspace of input.workspaces) {
    entryByWorkspaceKey.set(workspace.workspaceKey, workspace);
    candidates.push(
      toWorkspaceCandidate({
        workspace,
        agentGroup: agentsByWorkspace.get(workspace.workspaceKey),
        hostLabel: hostLabels?.get(workspace.serverId) ?? null,
      }),
    );
  }

  const ranked = rankWorkspaces(candidates, input.query);
  const workspaces: SidebarWorkspaceEntry[] = [];
  const matchedAgentByWorkspaceKey = new Map<string, CommandCenterWorkspaceAgent>();
  const rankByWorkspaceKey = new Map<string, number>();

  for (const row of ranked) {
    const entry = entryByWorkspaceKey.get(row.id);
    if (!entry) continue;
    rankByWorkspaceKey.set(entry.workspaceKey, workspaces.length);
    workspaces.push(entry);
    if (row.matchedAgent) {
      matchedAgentByWorkspaceKey.set(entry.workspaceKey, row.matchedAgent);
    }
  }

  return {
    workspaces,
    matchedAgentByWorkspaceKey,
    rankByWorkspaceKey,
  };
}

function rankForKey(workspaceKey: string, rankByWorkspaceKey: ReadonlyMap<string, number>): number {
  return rankByWorkspaceKey.get(workspaceKey) ?? Number.MAX_SAFE_INTEGER;
}

export function orderFilteredWorkspacesByRank<T extends { workspaceKey: string }>(
  workspaces: readonly T[],
  rankByWorkspaceKey: ReadonlyMap<string, number>,
): T[] {
  if (rankByWorkspaceKey.size === 0 || workspaces.length <= 1) {
    return [...workspaces];
  }
  return [...workspaces].sort(
    (left, right) =>
      rankForKey(left.workspaceKey, rankByWorkspaceKey) -
      rankForKey(right.workspaceKey, rankByWorkspaceKey),
  );
}

/**
 * Order matching projects and their workspaces by best Command Center match rank so the strongest
 * match floats to the top of the sidebar while filtering.
 */
export function orderFilteredProjectsByRank(
  projects: readonly SidebarProjectEntry[],
  rankByWorkspaceKey: ReadonlyMap<string, number>,
): SidebarProjectEntry[] {
  if (rankByWorkspaceKey.size === 0) {
    return [...projects];
  }
  const scored = projects.map((project, index) => {
    const workspaces = orderFilteredWorkspacesByRank(project.workspaces, rankByWorkspaceKey);
    const bestRank = workspaces.reduce(
      (best, workspace) => Math.min(best, rankForKey(workspace.workspaceKey, rankByWorkspaceKey)),
      Number.MAX_SAFE_INTEGER,
    );
    return {
      project: { ...project, workspaces },
      bestRank,
      index,
    };
  });
  scored.sort((left, right) => left.bestRank - right.bestRank || left.index - right.index);
  return scored.map((entry) => entry.project);
}
