import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { BUILTIN_VIDEO_BOT_ID, type AgentProfile } from "@getpaseo/protocol/agent-profile";
import {
  deriveAgentStateBucket,
  type AgentStateBucketInput,
} from "@getpaseo/protocol/agent-state-bucket";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import type { ProjectPlacementPayload } from "@getpaseo/protocol/messages";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/sidebar-workspaces-view-model";
import type { Agent } from "@/stores/session-store";
import {
  selectProviderSubagentsForParent,
  selectSubagentsForParent,
  type PaseoSubagentRow,
  type ProviderSubagentRow,
} from "@/subagents/select";
import type { useProviderSubagentStore } from "@/subagents/provider-store";
import type { useSessionStore } from "@/stores/session-store";
import { aggregateSidebarStateBuckets, type SidebarStateBucket } from "@/utils/sidebar-agent-state";

export const NO_PROJECT_GROUP_ID = "no-project";
export { BUILTIN_VIDEO_BOT_ID };

export type BotTreeStatusBucket =
  | "running"
  | "needs_input"
  | "failed"
  | "attention"
  | "waiting"
  | "idle";

export interface BotSidebarTreeSubagentNode {
  key: string;
  kind: "paseo" | "provider";
  id: string;
  parentAgentId: string;
  serverId: string;
  workspaceId: string;
  title: string | null;
  description: string | null;
  subtitle: string | null;
  provider: string;
  statusBucket: BotTreeStatusBucket;
  requiresAttention: boolean;
  createdAt: Date;
}

export interface BotSidebarTreeAgentNode {
  key: string;
  agentId: string;
  serverId: string;
  workspaceId: string;
  title: string | null;
  statusBucket: BotTreeStatusBucket;
  subagents: BotSidebarTreeSubagentNode[];
}

export interface BotSidebarTreeProjectNode {
  key: string;
  kind: "project" | "no-project";
  projectId: string | null;
  projectViewKey: string | null;
  name: string;
  project: SidebarProjectEntry | null;
  agents: BotSidebarTreeAgentNode[];
  sessionCount: number;
  statusBucket: BotTreeStatusBucket;
}

export interface BotSidebarTreeBotNode {
  id: string;
  bot: AgentProfile;
  name: string;
  isFallback: boolean;
  locked: boolean;
  statusBucket: BotTreeStatusBucket;
  projects: BotSidebarTreeProjectNode[];
  allProjects: SidebarProjectEntry[];
  sessionCount: number;
}

export interface BotSidebarTreeModel {
  bots: BotSidebarTreeBotNode[];
  allProjects: SidebarProjectEntry[];
}

export interface BuildBotSidebarTreeModelInput {
  serverId: string | null;
  bots: readonly AgentProfile[];
  projects: readonly SidebarProjectEntry[];
  unownedWorkspaces: readonly SidebarWorkspacePlacement[];
  sessions: SessionStoreSnapshot["sessions"];
  providerSubagents: Pick<ProviderSubagentStoreSnapshot, "descriptors" | "hiddenFromTrack">;
  pendingArchiveIds?: ReadonlySet<string>;
  activeAgentIds?: ReadonlySet<string>;
}

type SessionStoreSnapshot = ReturnType<typeof useSessionStore.getState>;
type ProviderSubagentStoreSnapshot = ReturnType<typeof useProviderSubagentStore.getState>;

interface WorkspaceProjectCandidate {
  projectViewKey: string | null;
  projectId: string | null;
  name: string;
  project: SidebarProjectEntry | null;
}

interface MainAgentCandidate {
  agent: Agent;
  botId: string;
  project: WorkspaceProjectCandidate;
  statusBucket: BotTreeStatusBucket;
}

interface ProjectCandidate {
  project: WorkspaceProjectCandidate;
  agents: MainAgentCandidate[];
}

interface StatusCandidate {
  statusBucket: BotTreeStatusBucket;
}

/**
 * Projects session state into the four visible levels. Workspaces only resolve the project;
 * the main agent row is the workspace navigation target.
 */
export function buildBotSidebarTreeModel(
  input: BuildBotSidebarTreeModelInput,
): BotSidebarTreeModel {
  const projectsByViewKey = new Map(input.projects.map((project) => [project.viewKey, project]));
  const workspaces = buildWorkspaceLookup(input.projects, input.unownedWorkspaces);
  const configuredBotIds = new Set(input.bots.map((bot) => bot.id));
  const hasVideoStudio = configuredBotIds.has(BUILTIN_VIDEO_BOT_ID);
  const mainAgents = collectMainAgents({
    input,
    projectsByViewKey,
    workspaces,
    configuredBotIds,
    hasVideoStudio,
  });
  const usesFallback =
    !hasVideoStudio && mainAgents.some((agent) => agent.botId === VIDEO_FALLBACK);
  const nodes = buildBotNodes(input.bots, usesFallback);
  const nodeIds = new Set(nodes.map((node) => node.id));
  const rootsByBot = groupAgentsByProject(mainAgents.filter((agent) => nodeIds.has(agent.botId)));
  const childrenByParent = collectSubagentsByParent(
    input,
    mainAgents.map((agent) => agent.agent),
  );

  for (const node of nodes) {
    node.allProjects = [...input.projects];
    const projectsByKey = rootsByBot.get(node.id);
    if (projectsByKey) {
      node.projects = [...projectsByKey.values()]
        .map((project) => buildProjectNode(project, childrenByParent))
        .sort(compareProjectNodes);
    }
    node.sessionCount = node.projects.reduce((total, project) => total + project.sessionCount, 0);
    node.statusBucket = aggregateBotTreeStatus(node.projects);
  }

  return { bots: nodes, allProjects: [...input.projects] };
}

function collectMainAgents(input: {
  input: BuildBotSidebarTreeModelInput;
  projectsByViewKey: ReadonlyMap<string, SidebarProjectEntry>;
  workspaces: ReadonlyMap<string, SidebarWorkspacePlacement>;
  configuredBotIds: ReadonlySet<string>;
  hasVideoStudio: boolean;
}): MainAgentCandidate[] {
  const roots: MainAgentCandidate[] = [];
  for (const session of Object.values(input.input.sessions)) {
    if (!session) continue;
    for (const agent of session.agents.values()) {
      if (input.input.serverId && agent.serverId !== input.input.serverId) continue;
      if (!isVisibleRootAgent(agent)) continue;
      const workspace = agent.workspaceId
        ? input.workspaces.get(workspaceKey(agent.serverId, agent.workspaceId))
        : undefined;
      roots.push({
        agent,
        botId: resolveBotId(agent, input.configuredBotIds, input.hasVideoStudio),
        project: resolveWorkspaceProject(
          workspace,
          agent.projectPlacement,
          input.projectsByViewKey,
        ),
        statusBucket: deriveMainAgentStatusBucket(agent),
      });
    }
  }
  return roots.sort(
    (left, right) =>
      left.agent.createdAt.getTime() - right.agent.createdAt.getTime() ||
      left.agent.id.localeCompare(right.agent.id),
  );
}

function isVisibleRootAgent(agent: Agent): boolean {
  if (agent.archivedAt || agent.background || agent.parentAgentId !== null) return false;
  return getParentAddressFromLabels(agent.labels, agent.serverId) === null;
}

function resolveBotId(
  agent: Agent,
  configuredBotIds: ReadonlySet<string>,
  hasVideoStudio: boolean,
): string {
  const profileId = agent.metadata?.agentProfileId;
  if (typeof profileId === "string" && profileId !== "none" && configuredBotIds.has(profileId)) {
    return profileId;
  }
  return hasVideoStudio ? BUILTIN_VIDEO_BOT_ID : VIDEO_FALLBACK;
}

function resolveWorkspaceProject(
  workspace: SidebarWorkspacePlacement | undefined,
  placement: ProjectPlacementPayload | null | undefined,
  projectsByViewKey: ReadonlyMap<string, SidebarProjectEntry>,
): WorkspaceProjectCandidate {
  if (!workspace?.projectViewKey) {
    return { projectViewKey: null, projectId: null, name: "No project", project: null };
  }
  return {
    projectViewKey: workspace.projectViewKey,
    projectId: projectsByViewKey.get(workspace.projectViewKey)?.hosts[0]?.projectId ?? null,
    name:
      projectsByViewKey.get(workspace.projectViewKey)?.projectName ??
      workspace.projectName ??
      placement?.projectName ??
      "No project",
    project: projectsByViewKey.get(workspace.projectViewKey) ?? null,
  };
}

function buildWorkspaceLookup(
  projects: readonly SidebarProjectEntry[],
  unownedWorkspaces: readonly SidebarWorkspacePlacement[],
): ReadonlyMap<string, SidebarWorkspacePlacement> {
  const workspaces = new Map<string, SidebarWorkspacePlacement>();
  for (const project of projects) {
    for (const workspace of project.workspaces) {
      workspaces.set(workspaceKey(workspace.serverId, workspace.workspaceId), workspace);
    }
  }
  for (const workspace of unownedWorkspaces) {
    workspaces.set(workspaceKey(workspace.serverId, workspace.workspaceId), workspace);
  }
  return workspaces;
}

function groupAgentsByProject(
  roots: readonly MainAgentCandidate[],
): ReadonlyMap<string, ReadonlyMap<string, ProjectCandidate>> {
  const byBot = new Map<string, Map<string, ProjectCandidate>>();
  for (const root of roots) {
    let projects = byBot.get(root.botId);
    if (!projects) {
      projects = new Map();
      byBot.set(root.botId, projects);
    }
    const key = root.project.projectViewKey ?? NO_PROJECT_GROUP_ID;
    let project = projects.get(key);
    if (!project) {
      project = { project: root.project, agents: [] };
      projects.set(key, project);
    }
    project.agents.push(root);
  }
  return byBot;
}

const VIDEO_FALLBACK = "video-studio-fallback";

function buildBotNodes(
  configuredBots: readonly AgentProfile[],
  usesFallback: boolean,
): BotSidebarTreeBotNode[] {
  const nodes = configuredBots
    .filter((bot) => bot.id !== "none")
    .map((bot) => createBotNode(bot.id, bot, false));
  if (usesFallback && !nodes.some((node) => node.id === BUILTIN_VIDEO_BOT_ID)) {
    const fallback: AgentProfile = {
      id: BUILTIN_VIDEO_BOT_ID,
      name: "Video Studio",
      provider: "claude",
      isBuiltin: true,
    };
    nodes.push(createBotNode(VIDEO_FALLBACK, fallback, true));
  }
  return nodes;
}

function createBotNode(id: string, bot: AgentProfile, isFallback: boolean): BotSidebarTreeBotNode {
  return {
    id,
    bot,
    name: bot.name,
    isFallback,
    locked: bot.locked === true,
    statusBucket: "idle",
    projects: [],
    allProjects: [],
    sessionCount: 0,
  };
}

function collectSubagentsByParent(
  input: BuildBotSidebarTreeModelInput,
  roots: readonly Agent[],
): ReadonlyMap<string, readonly BotSidebarTreeSubagentNode[]> {
  const children = new Map<string, BotSidebarTreeSubagentNode[]>();
  const pendingArchiveIds = input.pendingArchiveIds ?? new Set();
  for (const parent of roots) {
    const params = { serverId: parent.serverId, parentAgentId: parent.id };
    const sessionState = { sessions: input.sessions } as SessionStoreSnapshot;
    const paseoRows = selectSubagentsForParent(sessionState, params, pendingArchiveIds);
    const providerRows = selectProviderSubagentsForParent(
      input.providerSubagents as ProviderSubagentStoreSnapshot,
      params,
      true,
    );
    const nodes = sortSubagentRows([...paseoRows, ...providerRows]).map((row) =>
      toSubagentNode(row, parent),
    );
    if (nodes.length > 0) children.set(agentKey(parent.serverId, parent.id), nodes);
  }
  return children;
}

function sortSubagentRows(
  rows: readonly (PaseoSubagentRow | ProviderSubagentRow)[],
): readonly (PaseoSubagentRow | ProviderSubagentRow)[] {
  return [...rows].sort((left, right) => {
    const timeDifference = left.createdAt.getTime() - right.createdAt.getTime();
    if (timeDifference !== 0) return timeDifference;
    if (left.kind !== right.kind) return left.kind === "paseo" ? -1 : 1;
    return left.id.localeCompare(right.id);
  });
}

function toSubagentNode(
  row: PaseoSubagentRow | ProviderSubagentRow,
  parent: Agent,
): BotSidebarTreeSubagentNode {
  if (row.kind === "paseo") {
    const status = row.turn.phase === "idle" ? row.status : "running";
    return {
      key: `paseo:${row.address.serverId}:${row.id}`,
      kind: row.kind,
      id: row.id,
      parentAgentId: parent.id,
      serverId: row.address.serverId,
      workspaceId: row.workspaceId ?? parent.workspaceId ?? "",
      title: row.title,
      description: row.description,
      subtitle: row.subtitle,
      provider: row.provider,
      statusBucket: deriveSubagentStatusBucket(status, row),
      requiresAttention: row.requiresAttention === true,
      createdAt: row.createdAt,
    };
  }
  return {
    key: `provider:${parent.serverId}:${parent.id}:${row.id}`,
    kind: row.kind,
    id: row.id,
    parentAgentId: parent.id,
    serverId: parent.serverId,
    workspaceId: parent.workspaceId ?? "",
    title: row.title,
    description: row.description,
    subtitle: row.subtitle,
    provider: row.provider,
    statusBucket: deriveProviderStatusBucket(row.status),
    requiresAttention: row.requiresAttention,
    createdAt: row.createdAt,
  };
}

function deriveProviderStatusBucket(status: ProviderSubagentRow["status"]): BotTreeStatusBucket {
  if (status === "running") return "running";
  if (status === "failed") return "failed";
  return "idle";
}

function deriveSubagentStatusBucket(
  status: AgentLifecycleStatus,
  row: PaseoSubagentRow,
): BotTreeStatusBucket {
  return toBotTreeStatusBucket(
    deriveAgentStateBucket({
      status,
      requiresAttention: row.requiresAttention,
      backgroundWork: row.backgroundWork,
      waitingOn: row.waitingOn,
    }),
  );
}

function buildProjectNode(
  candidate: ProjectCandidate,
  childrenByParent: ReadonlyMap<string, readonly BotSidebarTreeSubagentNode[]>,
): BotSidebarTreeProjectNode {
  const agents = candidate.agents.map(({ agent, statusBucket }) => ({
    key: agentKey(agent.serverId, agent.id),
    agentId: agent.id,
    serverId: agent.serverId,
    workspaceId: agent.workspaceId ?? "",
    title: agent.title,
    statusBucket,
    subagents: [...(childrenByParent.get(agentKey(agent.serverId, agent.id)) ?? [])],
  }));
  return {
    key: candidate.project.projectViewKey ?? NO_PROJECT_GROUP_ID,
    kind: candidate.project.projectViewKey === null ? "no-project" : "project",
    projectId: candidate.project.projectId,
    projectViewKey: candidate.project.projectViewKey,
    name: candidate.project.name,
    project: candidate.project.project,
    agents,
    sessionCount: agents.length,
    statusBucket: aggregateBotTreeStatus(agents),
  };
}

function compareProjectNodes(
  left: BotSidebarTreeProjectNode,
  right: BotSidebarTreeProjectNode,
): number {
  if (left.kind !== right.kind) return left.kind === "no-project" ? 1 : -1;
  return left.name.localeCompare(right.name) || left.key.localeCompare(right.key);
}

function deriveMainAgentStatusBucket(agent: Agent): BotTreeStatusBucket {
  return toBotTreeStatusBucket(deriveSidebarStatusBucket(agent));
}

function deriveSidebarStatusBucket(agent: Agent): SidebarStateBucket {
  const input: AgentStateBucketInput = {
    status: agent.status,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    pendingPermissionCount: agent.pendingPermissions.length,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
  };
  return deriveAgentStateBucket(input);
}

function toBotTreeStatusBucket(status: SidebarStateBucket): BotTreeStatusBucket {
  return status === "done" ? "idle" : status;
}

function aggregateBotTreeStatus(nodes: readonly StatusCandidate[]): BotTreeStatusBucket {
  return toBotTreeStatusBucket(
    aggregateSidebarStateBuckets(nodes.map((node) => toSidebarStatusBucket(node.statusBucket))),
  );
}

function toSidebarStatusBucket(status: BotTreeStatusBucket): SidebarStateBucket {
  return status === "idle" ? "done" : status;
}

function agentKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

function workspaceKey(serverId: string, workspaceId: string): string {
  return `${serverId}:${workspaceId}`;
}
