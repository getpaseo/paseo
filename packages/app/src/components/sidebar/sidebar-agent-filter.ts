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

export function hasActiveSidebarSearchQuery(query: string): boolean {
  return query.trim().length > 0;
}

/**
 * Group each workspace's titled agents most-recent-first. An untitled agent has nothing to match
 * a query on, so it is left out — the same rule as Command Center's `groupWorkspaceAgents`.
 */
function groupAgentsByWorkspace(
  agents: readonly SidebarFilterAgent[],
): Map<string, CommandCenterWorkspaceAgent[]> {
  const byWorkspace = new Map<string, CommandCenterWorkspaceAgent[]>();
  const newestFirst = [...agents].sort(
    (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
  );
  for (const agent of newestFirst) {
    const title = resolveAgentLabel(agent.title);
    if (!agent.workspaceId || !title) continue;
    const key = `${agent.serverId}:${agent.workspaceId}`;
    const list = byWorkspace.get(key) ?? [];
    list.push({ id: agent.id, title, provider: agent.provider });
    byWorkspace.set(key, list);
  }
  return byWorkspace;
}

function toWorkspaceCandidate(input: {
  workspace: SidebarWorkspaceEntry;
  agents: readonly CommandCenterWorkspaceAgent[] | undefined;
  hostLabel: string | null;
}): CommandCenterWorkspaceResult {
  const { workspace, agents, hostLabel } = input;
  const title = workspace.title ?? workspace.name;
  // Text the row can be found by but the chooser's own subtitle does not carry: the workspace's
  // name when a title hides it, its directory name, and its labels.
  const distinctName =
    workspace.title && workspace.title !== workspace.name ? workspace.name : null;
  const directoryLeaf = workspace.workspaceDirectoryLabel?.split(/[\\/]/).findLast(Boolean) ?? null;
  const directoryName = directoryLeaf && directoryLeaf !== title ? directoryLeaf : null;

  return {
    kind: "workspace",
    id: workspace.workspaceKey,
    title,
    subtitle: joinSubtitleParts([
      hostLabel,
      workspace.projectName,
      workspace.currentBranch,
      distinctName,
      directoryName,
      ...(workspace.labels ?? []),
    ]),
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    // A workspace that belongs to no project has no project to name.
    project:
      workspace.projectViewKey !== null && workspace.projectName !== null
        ? { viewKey: workspace.projectViewKey, name: workspace.projectName, iconDataUri: null }
        : null,
    changeRequestNumber: workspace.prHint?.number ?? null,
    activityAt: workspace.statusEnteredAt,
    agents: agents ?? EMPTY_WORKSPACE_AGENTS,
    matchedAgent: null,
    archived: false,
    background: workspace.background ?? false,
    run: noop,
    openAgent: noop,
  };
}

/**
 * Filter and rank sidebar workspaces using the same matcher as Command Center's chooser:
 * per-token multi-field matching across title, project, branch, labels, multi-host label,
 * change-request numbers (`#42`, `pr 42`, `mr!42`), and the titles of the workspace's agents.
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
        agents: agentsByWorkspace.get(workspace.workspaceKey),
        hostLabel: hostLabels?.get(workspace.serverId) ?? null,
      }),
    );
  }

  const ranked = rankWorkspaces({ workspaces: candidates, query: input.query });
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

  return { workspaces, matchedAgentByWorkspaceKey, rankByWorkspaceKey };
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
 * Order matching projects and their workspaces by best match rank so the strongest match floats
 * to the top of the sidebar while filtering. Equal ranks keep their original project order.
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
    return { project: { ...project, workspaces }, bestRank, index };
  });
  scored.sort((left, right) => left.bestRank - right.bestRank || left.index - right.index);
  return scored.map((entry) => entry.project);
}
