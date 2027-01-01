import { deriveEffectiveWorkspaceStatus } from "@/workspace-status";
import equal from "fast-deep-equal";
import type { PrHint } from "@/git/pr-hint";
import { selectPrHintFromStatus } from "@/git/pr-hint";
import { type HostProjectListItem } from "@/projects/host-project-model";
import type { PendingCreateAttempt } from "@/stores/create-flow-store";
import { resolveWorkspaceBranch, type WorkspaceDescriptor } from "@/stores/session-store";
import type {
  WorkspaceStructureHostPlacement,
  WorkspaceStructureProject,
} from "@/projects/workspace-structure";
import { projectNameForWorkspace } from "@/components/sidebar/workspace-meta-row/workspace-meta-facts";
import { aggregateSidebarStateBuckets } from "@/utils/sidebar-agent-state";
import { shortenPath } from "@/utils/shorten-path";
import type { WorkspaceAgentActivity } from "@/utils/workspace-agent-activity";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";

const EMPTY_PROJECTS: SidebarProjectEntry[] = [];

export type SidebarStateBucket = WorkspaceDescriptor["status"];

export interface SidebarWorkspacePlacement {
  workspaceKey: string;
  serverId: string;
  workspaceId: string;
  /** Null, with the other project fields, when the workspace belongs to no project. */
  projectViewKey: string | null;
  projectName: string | null;
  projectRootPath?: string;
  workspaceDirectory?: string;
  projectKind: WorkspaceStructureProject["projectKind"] | null;
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  background?: boolean;
  name: string;
}

export interface SidebarStatusWorkspacePlacement extends SidebarWorkspacePlacement {
  statusBucket: SidebarStateBucket;
  statusEnteredAt: Date | null;
  /** Everything the workspace's agents wait on, from the descriptor. 0 from an older daemon. */
  waitingOn: number;
  /** The workspace's active heartbeats, from the descriptor. 0 from an older daemon. */
  heartbeatCount: number;
}

export interface SidebarWorkspaceEntry extends SidebarStatusWorkspacePlacement {
  // The times the Created and Last prompt sorts order by. Null from a host that predates them.
  createdAt: Date | null;
  lastUserMessageAt: Date | null;
  workspaceDirectory: string;
  workspaceDirectoryLabel: string;
  // Raw user-set title (null when the name is derived from branch/directory).
  // Prefills the rename input and signals whether a reset is available.
  title: string | null;
  pinnedAt?: string | null;
  labels?: string[];
  // Checkout branch (null when not a git checkout or detached HEAD).
  currentBranch: string | null;
  archivingAt: string | null;
  diffStat: { additions: number; deletions: number } | null;
  prHint: PrHint | null;
  archiveHasUncommittedChanges: boolean | null;
  archiveUnpushedCommitCount: number | null;
  scripts: WorkspaceDescriptor["scripts"];
  hasRunningScripts: boolean;
}

export interface SidebarProjectEntry {
  viewKey: string;
  projectName: string;
  projectKind: WorkspaceStructureProject["projectKind"];
  iconWorkingDir: string;
  hosts: WorkspaceStructureHostPlacement[];
  workspaces: SidebarWorkspacePlacement[];
}

export interface SidebarWorkspacePlacementModel {
  /** Every placement: the projects' workspaces, then the ones that belong to no project. */
  workspaces: SidebarWorkspacePlacement[];
  projects: SidebarProjectEntry[];
  /** Workspaces that belong to no project, across every host. */
  unownedWorkspaces: SidebarWorkspacePlacement[];
  projectNamesByViewKey: Map<string, string>;
}

export interface SidebarWorkspaceSession {
  serverId: string;
  workspaces: Map<string, WorkspaceDescriptor>;
  workspaceAgentActivity: Map<string, WorkspaceAgentActivity>;
}

interface SidebarWorkspaceSessionSource {
  workspaces: Map<string, WorkspaceDescriptor>;
  workspaceAgentActivity: Map<string, WorkspaceAgentActivity>;
}

export function selectSidebarWorkspaceSessions(
  sessions: Record<string, SidebarWorkspaceSessionSource | undefined>,
  serverIds: readonly string[],
): SidebarWorkspaceSession[] {
  const selected: SidebarWorkspaceSession[] = [];
  for (const serverId of serverIds) {
    const session = sessions[serverId];
    if (!session) {
      continue;
    }
    selected.push({
      serverId,
      workspaces: session.workspaces,
      workspaceAgentActivity: session.workspaceAgentActivity,
    });
  }
  return selected;
}

export function areSidebarWorkspaceSessionsEqual(
  left: readonly SidebarWorkspaceSession[],
  right: readonly SidebarWorkspaceSession[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const leftSession = left[index];
    const rightSession = right[index];
    if (
      !leftSession ||
      !rightSession ||
      leftSession.serverId !== rightSession.serverId ||
      leftSession.workspaces !== rightSession.workspaces ||
      leftSession.workspaceAgentActivity !== rightSession.workspaceAgentActivity
    ) {
      return false;
    }
  }
  return true;
}

export function createSidebarWorkspaceEntry(input: {
  serverId: string;
  workspace: WorkspaceDescriptor;
  projectViewKey?: string | null;
  pendingCreateAttempts?: Record<string, PendingCreateAttempt>;
  workspaceAgentActivity?: ReadonlyMap<string, WorkspaceAgentActivity>;
}): SidebarWorkspaceEntry {
  const projectViewKey =
    input.projectViewKey === undefined ? input.workspace.projectId : input.projectViewKey;
  const effectiveStatus = deriveEffectiveWorkspaceStatus(input);
  return {
    workspaceKey: `${input.serverId}:${input.workspace.id}`,
    serverId: input.serverId,
    workspaceId: input.workspace.id,
    projectViewKey,
    projectName: projectNameForWorkspace(input.workspace),
    projectRootPath: input.workspace.projectRootPath ?? undefined,
    workspaceDirectory: input.workspace.workspaceDirectory,
    workspaceDirectoryLabel:
      input.workspace.worktreeSlug ?? shortenPath(input.workspace.workspaceDirectory),
    projectKind: input.workspace.projectKind,
    workspaceKind: input.workspace.workspaceKind,
    background: input.workspace.background,
    name: input.workspace.name,
    title: input.workspace.title ?? null,
    pinnedAt: input.workspace.pinnedAt,
    labels: input.workspace.labels ?? EMPTY_WORKSPACE_LABELS,
    currentBranch: resolveWorkspaceBranch(input.workspace),
    statusBucket: effectiveStatus.status,
    statusEnteredAt: effectiveStatus.enteredAt,
    waitingOn: input.workspace.waitingOn ?? 0,
    heartbeatCount: input.workspace.heartbeatCount ?? 0,
    createdAt: input.workspace.createdAt,
    lastUserMessageAt: input.workspace.lastUserMessageAt,
    archivingAt: input.workspace.archivingAt,
    diffStat: input.workspace.diffStat,
    prHint: selectPrHintFromStatus(
      input.workspace.githubRuntime?.pullRequest,
      input.workspace.forge,
    ),
    archiveHasUncommittedChanges: input.workspace.gitRuntime?.isDirty ?? null,
    archiveUnpushedCommitCount: input.workspace.gitRuntime?.aheadOfOrigin ?? null,
    scripts: input.workspace.scripts,
    hasRunningScripts: input.workspace.scripts.some((script) => script.lifecycle === "running"),
  };
}

const EMPTY_WORKSPACE_LABELS: string[] = [];

export interface ProjectStatusSession {
  workspaces: Map<string, WorkspaceDescriptor>;
  workspaceAgentActivity: Map<string, WorkspaceAgentActivity>;
}

/**
 * Most urgent status among a project's workspaces. Backs the status dot on a collapsed
 * project row, which otherwise hides every workspace-level signal it contains.
 *
 * Workspaces the session hasn't hydrated yet are skipped rather than counted as done —
 * an unknown workspace shouldn't drag the aggregate anywhere. Reuses the same
 * activity-index + effective-status pipeline as per-workspace rows (one pass over the
 * session's agents per server, not per workspace) rather than re-deriving it.
 */
export function deriveProjectStatusBucket(input: {
  workspaces: readonly SidebarWorkspacePlacement[];
  sessions: Record<string, ProjectStatusSession | undefined>;
  pendingCreateAttempts?: Record<string, PendingCreateAttempt>;
}): SidebarStateBucket {
  const workspaceIdsByServer = new Map<string, string[]>();
  for (const placement of input.workspaces) {
    const existing = workspaceIdsByServer.get(placement.serverId);
    if (existing) {
      existing.push(placement.workspaceId);
    } else {
      workspaceIdsByServer.set(placement.serverId, [placement.workspaceId]);
    }
  }

  const buckets: SidebarStateBucket[] = [];
  for (const [serverId, workspaceIds] of workspaceIdsByServer) {
    const session = input.sessions[serverId];
    if (!session) continue;
    for (const workspaceId of workspaceIds) {
      const workspaceKey = resolveWorkspaceMapKeyByIdentity({
        workspaces: session.workspaces,
        workspaceId,
      });
      const workspace = workspaceKey ? session.workspaces.get(workspaceKey) : undefined;
      if (!workspace) continue;
      buckets.push(
        deriveEffectiveWorkspaceStatus({
          serverId,
          workspace,
          pendingCreateAttempts: input.pendingCreateAttempts,
          workspaceAgentActivity: session.workspaceAgentActivity,
        }).status,
      );
    }
  }

  return aggregateSidebarStateBuckets(buckets);
}

interface HostPrefixEntry {
  serverId: string;
  prefix: string;
}

function buildHostsByLongestPrefix(
  hosts: readonly WorkspaceStructureHostPlacement[],
): HostPrefixEntry[] {
  const entries: HostPrefixEntry[] = [];
  let alreadySorted = true;
  let prevLength = Infinity;
  for (let i = 0; i < hosts.length; i += 1) {
    const serverId = hosts[i]!.serverId;
    if (serverId.length > prevLength) {
      alreadySorted = false;
    }
    prevLength = serverId.length;
    entries.push({ serverId, prefix: `${serverId}:` });
  }
  if (!alreadySorted) {
    entries.sort((left, right) => right.serverId.length - left.serverId.length);
  }
  return entries;
}

function makeStructuralWorkspacePlacement(
  project: HostProjectListItem,
  workspaceKey: string,
  serverId: string,
  workspaceId: string,
): SidebarWorkspacePlacement {
  return {
    workspaceKey,
    serverId,
    workspaceId,
    projectViewKey: project.viewKey,
    projectName: project.projectName,
    projectRootPath: project.iconWorkingDir,
    workspaceDirectory: undefined,
    projectKind: project.projectKind,
    workspaceKind: "checkout",
    name: workspaceId,
  };
}

function buildFallbackWorkspacePlacement(
  project: HostProjectListItem,
  rawKey: string,
  fallbackServerId: string | undefined,
): SidebarWorkspacePlacement {
  const separatorIndex = rawKey.indexOf(":");
  if (separatorIndex > 0) {
    const serverId = rawKey.slice(0, separatorIndex);
    const workspaceId = rawKey.slice(separatorIndex + 1);
    return makeStructuralWorkspacePlacement(project, rawKey, serverId, workspaceId);
  }
  const serverId = fallbackServerId ?? rawKey;
  return makeStructuralWorkspacePlacement(project, `${serverId}:${rawKey}`, serverId, rawKey);
}

function buildSingleHostWorkspaces(
  project: HostProjectListItem,
  singleServerId: string,
): SidebarWorkspacePlacement[] {
  const workspaceKeys = project.workspaceKeys;
  const workspaces: SidebarWorkspacePlacement[] = [];
  const singlePrefix = `${singleServerId}:`;
  const singlePrefixLength = singlePrefix.length;

  for (let i = 0; i < workspaceKeys.length; i += 1) {
    const rawKey = workspaceKeys[i]!;
    if (rawKey.length > singlePrefixLength && rawKey.startsWith(singlePrefix)) {
      const workspaceId = rawKey.slice(singlePrefixLength);
      workspaces.push(
        makeStructuralWorkspacePlacement(project, rawKey, singleServerId, workspaceId),
      );
    } else {
      workspaces.push(buildFallbackWorkspacePlacement(project, rawKey, singleServerId));
    }
  }
  return workspaces;
}

function matchHostPrefix(
  rawKey: string,
  hostsByLongestPrefix: readonly HostPrefixEntry[],
): HostPrefixEntry | undefined {
  for (let h = 0; h < hostsByLongestPrefix.length; h += 1) {
    const entry = hostsByLongestPrefix[h]!;
    if (rawKey.length > entry.prefix.length && rawKey.startsWith(entry.prefix)) {
      return entry;
    }
  }
  return undefined;
}

function buildMultiHostWorkspaces(
  project: HostProjectListItem,
  fallbackServerId: string | undefined,
): SidebarWorkspacePlacement[] {
  const workspaceKeys = project.workspaceKeys;
  const workspaces: SidebarWorkspacePlacement[] = [];
  const hostsByLongestPrefix = buildHostsByLongestPrefix(project.hosts);

  for (let i = 0; i < workspaceKeys.length; i += 1) {
    const rawKey = workspaceKeys[i]!;
    const matched = matchHostPrefix(rawKey, hostsByLongestPrefix);
    if (matched) {
      const workspaceId = rawKey.slice(matched.prefix.length);
      workspaces.push(
        makeStructuralWorkspacePlacement(project, rawKey, matched.serverId, workspaceId),
      );
    } else {
      workspaces.push(buildFallbackWorkspacePlacement(project, rawKey, fallbackServerId));
    }
  }
  return workspaces;
}

function buildSidebarProjectFromHostProject(project: HostProjectListItem): SidebarProjectEntry {
  const workspaceCount = project.workspaceKeys.length;
  let workspaces: SidebarWorkspacePlacement[];

  if (workspaceCount === 0) {
    workspaces = [];
  } else if (project.hosts.length === 0) {
    workspaces = [];
    for (let i = 0; i < workspaceCount; i += 1) {
      workspaces.push(
        buildFallbackWorkspacePlacement(project, project.workspaceKeys[i]!, undefined),
      );
    }
  } else if (project.hosts.length === 1) {
    workspaces = buildSingleHostWorkspaces(project, project.hosts[0]!.serverId);
  } else {
    workspaces = buildMultiHostWorkspaces(project, project.hosts[0]?.serverId);
  }

  return {
    viewKey: project.viewKey,
    projectName: project.projectName,
    projectKind: project.projectKind,
    iconWorkingDir: project.iconWorkingDir,
    hosts: project.hosts,
    workspaces,
  };
}

function areSidebarWorkspacePlacementsEqual(
  left: SidebarWorkspacePlacement,
  right: SidebarWorkspacePlacement,
): boolean {
  return (
    left.workspaceKey === right.workspaceKey &&
    left.serverId === right.serverId &&
    left.workspaceId === right.workspaceId &&
    left.projectViewKey === right.projectViewKey &&
    left.projectName === right.projectName &&
    left.projectRootPath === right.projectRootPath &&
    left.workspaceDirectory === right.workspaceDirectory &&
    left.projectKind === right.projectKind &&
    left.workspaceKind === right.workspaceKind &&
    left.background === right.background &&
    left.name === right.name
  );
}

function indexWorkspacesByKey(
  workspaces: readonly SidebarWorkspacePlacement[],
): Map<string, SidebarWorkspacePlacement> {
  const map = new Map<string, SidebarWorkspacePlacement>();
  for (let i = 0; i < workspaces.length; i += 1) {
    const entry = workspaces[i]!;
    map.set(entry.workspaceKey, entry);
  }
  return map;
}

function reconcileSidebarProjectEntry(
  prior: SidebarProjectEntry,
  built: SidebarProjectEntry,
): SidebarProjectEntry {
  const priorWorkspaces = prior.workspaces;
  const builtWorkspaces = built.workspaces;
  const builtLength = builtWorkspaces.length;
  let allWorkspacesSameOrderAndRef = priorWorkspaces.length === builtLength;
  let priorWorkspaceByKey: Map<string, SidebarWorkspacePlacement> | null = null;

  for (let i = 0; i < builtLength; i += 1) {
    const workspace = builtWorkspaces[i]!;
    const sameIndexPrior = priorWorkspaces[i];
    if (sameIndexPrior && areSidebarWorkspacePlacementsEqual(sameIndexPrior, workspace)) {
      builtWorkspaces[i] = sameIndexPrior;
      continue;
    }

    allWorkspacesSameOrderAndRef = false;
    priorWorkspaceByKey ??= indexWorkspacesByKey(priorWorkspaces);
    const keyedPrior = priorWorkspaceByKey.get(workspace.workspaceKey);
    if (keyedPrior && areSidebarWorkspacePlacementsEqual(keyedPrior, workspace)) {
      builtWorkspaces[i] = keyedPrior;
    }
  }

  if (
    allWorkspacesSameOrderAndRef &&
    prior.viewKey === built.viewKey &&
    prior.projectName === built.projectName &&
    prior.projectKind === built.projectKind &&
    prior.iconWorkingDir === built.iconWorkingDir &&
    (prior.hosts === built.hosts || equal(prior.hosts, built.hosts))
  ) {
    return prior;
  }

  return built;
}

function indexProjectsByViewKey(
  projects: readonly SidebarProjectEntry[],
): Map<string, SidebarProjectEntry> {
  const map = new Map<string, SidebarProjectEntry>();
  for (let i = 0; i < projects.length; i += 1) {
    const project = projects[i]!;
    map.set(project.viewKey, project);
  }
  return map;
}

function flattenProjectWorkspaces(
  projects: readonly SidebarProjectEntry[],
  unownedWorkspaces?: readonly SidebarWorkspacePlacement[],
): SidebarWorkspacePlacement[] {
  const workspaces: SidebarWorkspacePlacement[] = [];
  for (let i = 0; i < projects.length; i += 1) {
    const projectWorkspaces = projects[i]!.workspaces;
    for (let j = 0; j < projectWorkspaces.length; j += 1) {
      workspaces.push(projectWorkspaces[j]!);
    }
  }
  if (unownedWorkspaces) {
    for (let i = 0; i < unownedWorkspaces.length; i += 1) {
      workspaces.push(unownedWorkspaces[i]!);
    }
  }
  return workspaces;
}

function buildProjectNamesByViewKey(projects: readonly SidebarProjectEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (let i = 0; i < projects.length; i += 1) {
    const project = projects[i]!;
    map.set(project.viewKey, project.projectName);
  }
  return map;
}

function hasSameProjectNameEntry(
  resolved: SidebarProjectEntry,
  prevAtIndex: SidebarProjectEntry | undefined,
): boolean {
  return (
    prevAtIndex !== undefined &&
    resolved.viewKey === prevAtIndex.viewKey &&
    resolved.projectName === prevAtIndex.projectName
  );
}

function resolveSidebarProjectsIncremental(input: {
  projects: readonly HostProjectListItem[];
  prevProjects: readonly SidebarProjectEntry[] | null;
  prevInputs: readonly HostProjectListItem[] | null;
  cachedByInputRef: WeakMap<HostProjectListItem, SidebarProjectEntry>;
}): {
  nextProjects: SidebarProjectEntry[];
  allProjectsIdenticalInOrder: boolean;
  sameProjectNamesInOrder: boolean;
} {
  const { projects, prevProjects, prevInputs, cachedByInputRef } = input;
  const projectCount = projects.length;
  const prevCount = prevProjects?.length ?? 0;

  let previousProjectsByViewKey: Map<string, SidebarProjectEntry> | null = null;
  const nextProjects: SidebarProjectEntry[] = [];
  let allProjectsIdenticalInOrder = prevProjects !== null && prevCount === projectCount;
  let sameProjectNamesInOrder = allProjectsIdenticalInOrder;

  const findPriorProject = (index: number, viewKey: string): SidebarProjectEntry | undefined => {
    if (prevProjects === null) return undefined;
    const sameIndexPrev = prevProjects[index];
    if (sameIndexPrev && sameIndexPrev.viewKey === viewKey) {
      return sameIndexPrev;
    }
    previousProjectsByViewKey ??= indexProjectsByViewKey(prevProjects);
    return previousProjectsByViewKey.get(viewKey);
  };

  for (let i = 0; i < projectCount; i += 1) {
    const inputProject = projects[i]!;
    let resolved =
      prevInputs !== null && i < prevCount && inputProject === prevInputs[i]
        ? prevProjects![i]
        : cachedByInputRef.get(inputProject);

    if (resolved === undefined) {
      const built = buildSidebarProjectFromHostProject(inputProject);
      const prior = findPriorProject(i, built.viewKey);
      resolved = prior ? reconcileSidebarProjectEntry(prior, built) : built;
      cachedByInputRef.set(inputProject, resolved);
    }

    nextProjects.push(resolved);
    const prevAtIndex = prevProjects?.[i];
    if (resolved !== prevAtIndex) {
      allProjectsIdenticalInOrder = false;
      if (sameProjectNamesInOrder && !hasSameProjectNameEntry(resolved, prevAtIndex)) {
        sameProjectNamesInOrder = false;
      }
    }
  }

  return { nextProjects, allProjectsIdenticalInOrder, sameProjectNamesInOrder };
}

function resolveUnownedWorkspacesIncremental(input: {
  unownedWorkspaceKeys: readonly string[];
  serverIds: readonly string[];
  prevUnowned: readonly SidebarWorkspacePlacement[] | null;
  sameInputs: boolean;
}): {
  nextUnownedWorkspaces: SidebarWorkspacePlacement[];
  unownedUnchanged: boolean;
} {
  const { unownedWorkspaceKeys, serverIds, prevUnowned, sameInputs } = input;
  if (sameInputs && prevUnowned !== null) {
    return {
      nextUnownedWorkspaces: prevUnowned as SidebarWorkspacePlacement[],
      unownedUnchanged: true,
    };
  }
  const builtUnowned = unownedWorkspaceKeys.map((workspaceKey) =>
    createUnownedWorkspacePlacement({ workspaceKey, serverIds }),
  );
  if (prevUnowned === null || prevUnowned.length !== builtUnowned.length) {
    return { nextUnownedWorkspaces: builtUnowned, unownedUnchanged: false };
  }
  let allEqual = true;
  const reconciled = builtUnowned.map((workspace, index) => {
    const prior = prevUnowned[index];
    if (prior && areSidebarWorkspacePlacementsEqual(prior, workspace)) {
      return prior;
    }
    allEqual = false;
    return workspace;
  });
  return {
    nextUnownedWorkspaces: allEqual ? (prevUnowned as SidebarWorkspacePlacement[]) : reconciled,
    unownedUnchanged: allEqual,
  };
}

/** One bounded projection per sidebar; unchanged placements survive project reordering. */
export function createSidebarWorkspacePlacementSelector(): (
  structure: SidebarPlacementStructure,
) => SidebarWorkspacePlacementModel {
  let previous: SidebarWorkspacePlacementModel | null = null;
  let previousInputProjects: readonly HostProjectListItem[] | null = null;
  let previousUnownedKeys: readonly string[] | null = null;
  let previousServerIds: readonly string[] | null = null;
  const cachedByInputRef = new WeakMap<HostProjectListItem, SidebarProjectEntry>();

  return (structure) => {
    const { projects, unownedWorkspaceKeys, serverIds } = structure;
    const sameUnownedInputs =
      unownedWorkspaceKeys === previousUnownedKeys && serverIds === previousServerIds;
    if (previous !== null && projects === previousInputProjects && sameUnownedInputs) {
      return previous;
    }

    if (projects.length === 0 && unownedWorkspaceKeys.length === 0) {
      previousInputProjects = projects;
      previousUnownedKeys = unownedWorkspaceKeys;
      previousServerIds = serverIds;
      if (
        previous !== null &&
        previous.projects.length === 0 &&
        previous.unownedWorkspaces.length === 0
      ) {
        return previous;
      }
      previous = {
        projects: EMPTY_PROJECTS,
        unownedWorkspaces: [],
        workspaces: [],
        projectNamesByViewKey: new Map(),
      };
      return previous;
    }

    const { nextProjects, allProjectsIdenticalInOrder, sameProjectNamesInOrder } =
      resolveSidebarProjectsIncremental({
        projects,
        prevProjects: previous?.projects ?? null,
        prevInputs: previousInputProjects,
        cachedByInputRef,
      });

    const { nextUnownedWorkspaces, unownedUnchanged } = resolveUnownedWorkspacesIncremental({
      unownedWorkspaceKeys,
      serverIds,
      prevUnowned: previous?.unownedWorkspaces ?? null,
      sameInputs: sameUnownedInputs,
    });

    previousInputProjects = projects;
    previousUnownedKeys = unownedWorkspaceKeys;
    previousServerIds = serverIds;
    if (allProjectsIdenticalInOrder && unownedUnchanged && previous !== null) {
      return previous;
    }

    const next: SidebarWorkspacePlacementModel = {
      projects: nextProjects,
      unownedWorkspaces: nextUnownedWorkspaces,
      workspaces: flattenProjectWorkspaces(nextProjects, nextUnownedWorkspaces),
      projectNamesByViewKey:
        sameProjectNamesInOrder && previous !== null
          ? previous.projectNamesByViewKey
          : buildProjectNamesByViewKey(nextProjects),
    };
    previous = next;
    return next;
  };
}

export interface SidebarPlacementStructure {
  projects: readonly HostProjectListItem[];
  unownedWorkspaceKeys: readonly string[];
  /** The hosts the keys come from, so a key splits into its host and workspace id. */
  serverIds: readonly string[];
}

export function buildSidebarWorkspacePlacementModel(
  input: SidebarPlacementStructure,
): SidebarWorkspacePlacementModel {
  const projects = buildSidebarProjectsFromHostProjects({ projects: input.projects });
  const unownedWorkspaces = input.unownedWorkspaceKeys.map((workspaceKey) =>
    createUnownedWorkspacePlacement({ workspaceKey, serverIds: input.serverIds }),
  );
  return {
    projects,
    unownedWorkspaces,
    workspaces: flattenProjectWorkspaces(projects, unownedWorkspaces),
    projectNamesByViewKey: buildProjectNamesByViewKey(projects),
  };
}

function createUnownedWorkspacePlacement(input: {
  workspaceKey: string;
  serverIds: readonly string[];
}): SidebarWorkspacePlacement {
  const identity = resolveWorkspaceKeyIdentity({
    serverIds: input.serverIds,
    workspaceKey: input.workspaceKey,
  });
  return {
    workspaceKey: identity.workspaceKey,
    serverId: identity.serverId,
    workspaceId: identity.workspaceId,
    projectViewKey: null,
    projectName: null,
    workspaceDirectory: undefined,
    projectKind: null,
    workspaceKind: "directory",
    name: identity.workspaceId,
  };
}

function resolveWorkspaceKeyIdentity(input: {
  serverIds: readonly string[];
  workspaceKey: string;
}): {
  workspaceKey: string;
  serverId: string;
  workspaceId: string;
} {
  const serverIdsByLongestPrefix = [...input.serverIds].sort(
    (left, right) => right.length - left.length,
  );

  for (const serverId of serverIdsByLongestPrefix) {
    const prefix = `${serverId}:`;
    if (!input.workspaceKey.startsWith(prefix)) continue;
    const workspaceId = input.workspaceKey.slice(prefix.length);
    if (!workspaceId) continue;
    return {
      workspaceKey: input.workspaceKey,
      serverId,
      workspaceId,
    };
  }

  const separatorIndex = input.workspaceKey.indexOf(":");
  if (separatorIndex > 0) {
    return {
      workspaceKey: input.workspaceKey,
      serverId: input.workspaceKey.slice(0, separatorIndex),
      workspaceId: input.workspaceKey.slice(separatorIndex + 1),
    };
  }

  const serverId = input.serverIds[0] ?? input.workspaceKey;
  return {
    workspaceKey: `${serverId}:${input.workspaceKey}`,
    serverId,
    workspaceId: input.workspaceKey,
  };
}

export function buildSidebarWorkspaceEntries(input: {
  placements: readonly SidebarWorkspacePlacement[];
  sessions: SidebarWorkspaceSession[];
  pendingCreateAttempts?: Record<string, PendingCreateAttempt>;
  previousEntries?: ReadonlyMap<string, SidebarWorkspaceEntry>;
}): ReadonlyMap<string, SidebarWorkspaceEntry> {
  if (input.placements.length === 0 || input.sessions.length === 0) {
    return new Map();
  }

  const sessionByServerId = new Map(input.sessions.map((session) => [session.serverId, session]));
  const entries = new Map<string, SidebarWorkspaceEntry>();
  const previousKeys = input.previousEntries?.keys();
  let unchanged = input.previousEntries !== undefined;

  for (const placement of input.placements) {
    const session = sessionByServerId.get(placement.serverId);
    if (!session) continue;
    const workspaceKey = resolveWorkspaceMapKeyByIdentity({
      workspaces: session.workspaces,
      workspaceId: placement.workspaceId,
    });
    const workspace = workspaceKey ? session.workspaces.get(workspaceKey) : null;
    if (!workspace) continue;

    const entry = createSidebarWorkspaceEntry({
      serverId: placement.serverId,
      workspace,
      projectViewKey: placement.projectViewKey,
      pendingCreateAttempts: input.pendingCreateAttempts,
      workspaceAgentActivity: session.workspaceAgentActivity,
    });
    const previousEntry = input.previousEntries?.get(placement.workspaceKey);
    const nextEntry =
      previousEntry && areSidebarWorkspaceEntriesEqual(previousEntry, entry)
        ? previousEntry
        : entry;
    entries.set(placement.workspaceKey, nextEntry);
    unchanged =
      previousKeys?.next().value === placement.workspaceKey &&
      previousEntry === nextEntry &&
      unchanged;
  }

  // Resuming a retained sidebar must not invalidate its project/filter projections
  // when the directory has not changed while it was hidden.
  return unchanged && input.previousEntries?.size === entries.size
    ? input.previousEntries
    : entries;
}

export function areSidebarWorkspaceEntriesEqual(
  left: SidebarWorkspaceEntry,
  right: SidebarWorkspaceEntry,
): boolean {
  return left === right || equal(left, right);
}

export function buildSidebarProjectsFromStructure(input: {
  projects: WorkspaceStructureProject[];
}): SidebarProjectEntry[] {
  return buildSidebarProjectsFromHostProjects({
    projects: input.projects.map((project) => ({
      viewKey: project.viewKey,
      projectKey: project.projectKey,
      projectName: project.projectName,
      projectKind: project.projectKind,
      iconWorkingDir: project.iconWorkingDir,
      hosts: project.hosts,
      workspaceKeys: project.workspaceKeys,
    })),
  });
}

export function buildSidebarProjectsFromHostProjects(input: {
  projects: readonly HostProjectListItem[];
}): SidebarProjectEntry[] {
  const count = input.projects.length;
  if (count === 0) {
    return EMPTY_PROJECTS;
  }

  const result: SidebarProjectEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    result.push(buildSidebarProjectFromHostProject(input.projects[i]!));
  }
  return result;
}

// Host labels disambiguate which machine a workspace lives on; they only earn their
// space once the visible sidebar spans more than one host. Counting distinct hosts
// across the visible projects (not all connected hosts) keeps labels off when a host
// filter pins the view to a single host.
export function shouldShowSidebarHostLabels(input: {
  projects: readonly { hosts: readonly { serverId: string }[] }[];
  unownedWorkspaces: readonly { serverId: string }[];
}): boolean {
  let firstServerId: string | undefined;
  for (const project of input.projects) {
    for (const host of project.hosts) {
      firstServerId ??= host.serverId;
      if (host.serverId !== firstServerId) return true;
    }
  }
  for (const workspace of input.unownedWorkspaces) {
    firstServerId ??= workspace.serverId;
    if (workspace.serverId !== firstServerId) return true;
  }
  return false;
}

export function applyStoredOrdering<T>(input: {
  items: T[];
  storedOrder: string[];
  getKey: (item: T) => string;
}): T[] {
  if (input.items.length <= 1 || input.storedOrder.length === 0) {
    return input.items;
  }

  const itemByKey = new Map<string, T>();
  for (const item of input.items) {
    itemByKey.set(input.getKey(item), item);
  }

  const prunedOrder: string[] = [];
  const seen = new Set<string>();
  for (const key of input.storedOrder) {
    if (!itemByKey.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    prunedOrder.push(key);
  }

  if (prunedOrder.length === 0) {
    return input.items;
  }

  const orderedSet = new Set(prunedOrder);
  const ordered: T[] = [];
  let orderedIndex = 0;

  for (const item of input.items) {
    const key = input.getKey(item);
    if (!orderedSet.has(key)) {
      ordered.push(item);
      continue;
    }

    const targetKey = prunedOrder[orderedIndex] ?? key;
    orderedIndex += 1;
    ordered.push(itemByKey.get(targetKey) ?? item);
  }

  return ordered;
}

export function appendMissingOrderKeys(input: {
  currentOrder: string[];
  visibleKeys: string[];
}): string[] {
  if (input.visibleKeys.length === 0) {
    return input.currentOrder;
  }

  const existingKeys = new Set(input.currentOrder);
  const missingKeys = input.visibleKeys.filter((key) => !existingKeys.has(key));
  if (missingKeys.length === 0) {
    return input.currentOrder;
  }

  return [...input.currentOrder, ...missingKeys];
}

export function prependMissingOrderKeys(input: {
  currentOrder: string[];
  visibleKeys: string[];
}): string[] {
  if (input.visibleKeys.length === 0) {
    return input.currentOrder;
  }

  const existingKeys = new Set(input.currentOrder);
  const missingKeys = input.visibleKeys.filter((key) => !existingKeys.has(key));
  if (missingKeys.length === 0) {
    return input.currentOrder;
  }

  return [...missingKeys, ...input.currentOrder];
}

export interface SidebarOrderUpdates {
  projectOrder: string[] | null;
  workspaceOrders: Array<{ projectViewKey: string; order: string[] }>;
}

export function computeSidebarOrderUpdates(input: {
  projects: SidebarProjectEntry[];
  persistedProjectOrder: string[];
  getWorkspaceOrder?: (projectViewKey: string) => string[];
}): SidebarOrderUpdates {
  if (input.projects.length === 0) {
    return { projectOrder: null, workspaceOrders: [] };
  }

  const nextProjectOrder = appendMissingOrderKeys({
    currentOrder: input.persistedProjectOrder,
    visibleKeys: input.projects.map((project) => project.viewKey),
  });
  const projectOrder = nextProjectOrder === input.persistedProjectOrder ? null : nextProjectOrder;

  const workspaceOrders: Array<{ projectViewKey: string; order: string[] }> = [];
  for (const project of input.projects) {
    if (!input.getWorkspaceOrder) break;
    const persistedWorkspaceOrder = input.getWorkspaceOrder(project.viewKey);
    const nextWorkspaceOrder = prependMissingOrderKeys({
      currentOrder: persistedWorkspaceOrder,
      visibleKeys: project.workspaces.map((workspace) => workspace.workspaceKey),
    });
    if (nextWorkspaceOrder !== persistedWorkspaceOrder) {
      workspaceOrders.push({ projectViewKey: project.viewKey, order: nextWorkspaceOrder });
    }
  }

  return { projectOrder, workspaceOrders };
}

export interface SidebarLoadingState {
  isLoading: boolean;
  isInitialLoad: boolean;
  isRevalidating: boolean;
}

export function deriveSidebarLoadingState(input: {
  isActive: boolean;
  hostRegistryLoaded: boolean;
  serverIds: string[];
  hydratedServerIds: string[];
  hasProjects: boolean;
}): SidebarLoadingState {
  const hasRegisteredHosts = input.serverIds.length > 0;
  const awaitingHostRegistry = !hasRegisteredHosts && !input.hostRegistryLoaded;
  const hydratedSet = new Set(input.hydratedServerIds);
  const hasPendingServer = input.serverIds.some((serverId) => !hydratedSet.has(serverId));

  const isLoading = input.isActive && (awaitingHostRegistry || hasPendingServer);
  const isInitialLoad = isLoading && !input.hasProjects;
  return { isLoading, isInitialLoad, isRevalidating: false };
}
