import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import { projectDisplayNameFromProjectId } from "@/utils/project-display-name";
import { compareNames, compareText } from "@/utils/collation";

export interface WorkspaceStructureHostPlacement {
  serverId: string;
  projectId: string;
  iconWorkingDir: string;
  worktreeSupport: "supported" | "unsupported" | "unknown";
  customIconRevision?: string | null;
  iconRevision?: string;
}

export interface WorkspaceStructureProject {
  viewKey: string;
  projectKey: string | null;
  projectName: string;
  projectKind: WorkspaceDescriptor["projectKind"] | "unknown";
  iconWorkingDir: string;
  hosts: WorkspaceStructureHostPlacement[];
  workspaceKeys: string[];
}

export interface WorkspaceStructure {
  projects: WorkspaceStructureProject[];
  /** Workspaces that belong to no project, across every host, in the active sort. */
  unownedWorkspaceKeys: string[];
}

interface WorkspaceStructureSession {
  serverId: string;
  projects: Iterable<ProjectDescriptor>;
  workspaces: Iterable<WorkspaceDescriptor>;
}

export type WorkspaceSort = "manual" | "created" | "lastPrompt";

interface WorkspaceSortItem {
  workspaceName: string;
  workspaceKey: string;
  sortTime: number;
}

interface ProjectDraft {
  viewKey: string;
  projectKey: string | null;
  projectName: string;
  hasCustomName: boolean;
  projectKind: WorkspaceDescriptor["projectKind"];
  iconWorkingDir: string;
  hosts: Map<string, WorkspaceStructureHostPlacement>;
  workspaces: WorkspaceSortItem[];
}

/**
 * The single app boundary that turns host-local projects into grouped display projects, and
 * collects the workspaces that belong to no project into one list across hosts.
 */
export function buildWorkspaceStructure(input: {
  sessions: WorkspaceStructureSession[];
  workspaceSort?: WorkspaceSort;
}): WorkspaceStructure {
  const byProject = new Map<string, ProjectDraft>();
  const projectEntries: Array<{ serverId: string; project: ProjectDescriptor }> = [];
  const keyCountsByServer = new Map<string, Map<string, number>>();
  const viewKeyByServerProjectId = new Map<string, Map<string, string>>();

  for (const session of input.sessions) {
    for (const project of session.projects) {
      projectEntries.push({ serverId: session.serverId, project });
      const sharedKey = project.projectKey ?? null;
      if (sharedKey) {
        const counts = getOrCreate(keyCountsByServer, session.serverId, () => new Map());
        counts.set(sharedKey, (counts.get(sharedKey) ?? 0) + 1);
      }
    }
  }

  const allocatedViewKeys = new Set(
    projectEntries.flatMap(({ project }) => (project.projectKey ? [project.projectKey] : [])),
  );

  for (const { serverId, project } of projectEntries) {
    const viewKey = addProjectToView({
      byProject,
      keyCountsByServer,
      allocatedViewKeys,
      serverId,
      project,
    });
    getOrCreate(viewKeyByServerProjectId, serverId, () => new Map()).set(
      project.projectId,
      viewKey,
    );
  }

  const unownedWorkspaces: WorkspaceSortItem[] = [];
  for (const session of input.sessions) {
    for (const workspace of session.workspaces) {
      const item: WorkspaceSortItem = {
        sortTime: workspaceSortTime(workspace, input.workspaceSort),
        workspaceName: workspace.name,
        workspaceKey: `${session.serverId}:${workspace.id}`,
      };
      if (workspace.projectId === null) {
        unownedWorkspaces.push(item);
        continue;
      }
      const viewKey = viewKeyByServerProjectId.get(session.serverId)?.get(workspace.projectId);
      if (!viewKey) continue;
      byProject.get(viewKey)?.workspaces.push(item);
    }
  }
  const compareWorkspaces = input.workspaceSort
    ? compareWorkspaceTimes
    : compareWorkspaceStructureItems;

  const projects = Array.from(byProject.values())
    .map((draft) => ({
      viewKey: draft.viewKey,
      projectKey: draft.projectKey,
      projectName: draft.projectName,
      projectKind: draft.projectKind,
      iconWorkingDir: draft.iconWorkingDir,
      hosts: Array.from(draft.hosts.values()),
      workspaceKeys: draft.workspaces
        .sort(compareWorkspaces)
        .map((workspace) => workspace.workspaceKey),
    }))
    .sort(
      (left, right) =>
        compareNames(left.projectName, right.projectName) ||
        compareText(left.viewKey, right.viewKey),
    );
  return {
    projects,
    unownedWorkspaceKeys: unownedWorkspaces
      .sort(compareWorkspaces)
      .map((workspace) => workspace.workspaceKey),
  };
}

export function createProjectViewKey(
  identity:
    | { kind: "equivalence"; projectKey: string }
    | { kind: "placement"; serverId: string; projectId: string },
): string {
  return identity.kind === "equivalence"
    ? identity.projectKey
    : JSON.stringify([identity.serverId, identity.projectId]);
}

export interface ProjectOrderIdentity {
  viewKey: string;
  projectKey?: string | null;
  hosts?: readonly Pick<WorkspaceStructureHostPlacement, "serverId" | "projectId">[];
}

export function getFallbackProjectViewKeys(project: ProjectOrderIdentity): string[] {
  if (!project.projectKey) {
    return [];
  }
  if (project.projectKey !== project.viewKey) {
    return [project.projectKey];
  }
  if (!project.hosts) {
    return [];
  }
  const keys: string[] = [];
  for (const host of project.hosts) {
    const placementKey = createProjectViewKey({
      kind: "placement",
      serverId: host.serverId,
      projectId: host.projectId,
    });
    if (placementKey !== project.viewKey && !keys.includes(placementKey)) {
      keys.push(placementKey);
    }
  }
  return keys;
}

function buildOrderIndex(order: readonly string[]): Map<string, number> {
  const indexByKey = new Map<string, number>();
  for (let index = 0; index < order.length; index += 1) {
    const key = order[index];
    if (key !== undefined && !indexByKey.has(key)) {
      indexByKey.set(key, index);
    }
  }
  return indexByKey;
}

function findFallbackAnchor(input: {
  project: ProjectOrderIdentity;
  indexByKey: ReadonlyMap<string, number>;
  activeProjectByViewKey: ReadonlyMap<string, ProjectOrderIdentity>;
}): { index: number; key: string } | null {
  let best: { index: number; key: string } | null = null;
  for (const fallbackKey of getFallbackProjectViewKeys(input.project)) {
    const activeOwner = input.activeProjectByViewKey.get(fallbackKey);
    if (activeOwner && activeOwner.projectKey !== input.project.projectKey) {
      continue;
    }
    const candidateIndex = input.indexByKey.get(fallbackKey);
    if (candidateIndex !== undefined && (!best || candidateIndex < best.index)) {
      best = { index: candidateIndex, key: fallbackKey };
    }
  }
  return best;
}

function indexActiveProjects(
  projects: readonly ProjectOrderIdentity[],
  indexByKey: ReadonlyMap<string, number>,
): {
  activeProjectByViewKey: Map<string, ProjectOrderIdentity>;
  siblingAnchorIndexByProjectKey: Map<string, number>;
} {
  const activeProjectByViewKey = new Map<string, ProjectOrderIdentity>();
  const siblingAnchorIndexByProjectKey = new Map<string, number>();
  for (const project of projects) {
    if (!activeProjectByViewKey.has(project.viewKey)) {
      activeProjectByViewKey.set(project.viewKey, project);
    }
    const existingIndex = project.projectKey ? indexByKey.get(project.viewKey) : undefined;
    if (project.projectKey && existingIndex !== undefined) {
      const prior = siblingAnchorIndexByProjectKey.get(project.projectKey);
      if (prior === undefined || existingIndex < prior) {
        siblingAnchorIndexByProjectKey.set(project.projectKey, existingIndex);
      }
    }
  }
  return { activeProjectByViewKey, siblingAnchorIndexByProjectKey };
}

/**
 * Merges unseen project view keys into a stored order, keeping a project at its
 * saved position when its view key transitions between a shared `projectKey` and
 * a per-host placement key. Dormant fallback keys replaced by an active view key
 * are substituted in place; active fallback keys (e.g. another host still using
 * the shared key) are preserved. Returns `null` when no keys need to be inserted.
 */
export function mergeMissingProjectOrderKeys(input: {
  currentOrder: readonly string[];
  projects: readonly ProjectOrderIdentity[];
  appendUnanchored?: boolean;
}): string[] | null {
  if (input.projects.length === 0) {
    return null;
  }

  const indexByKey = buildOrderIndex(input.currentOrder);
  const { activeProjectByViewKey, siblingAnchorIndexByProjectKey } = indexActiveProjects(
    input.projects,
    indexByKey,
  );

  const seenMissing = new Set<string>();
  const anchoredByIndex = new Map<number, string[]>();
  const replacedIndices = new Set<number>();
  const unanchoredMissing: string[] = [];

  for (const project of input.projects) {
    const key = project.viewKey;
    if (indexByKey.has(key) || seenMissing.has(key)) {
      continue;
    }
    seenMissing.add(key);

    const fallbackAnchor = findFallbackAnchor({ project, indexByKey, activeProjectByViewKey });
    if (fallbackAnchor) {
      getOrCreate(anchoredByIndex, fallbackAnchor.index, () => []).push(key);
      if (!activeProjectByViewKey.has(fallbackAnchor.key)) {
        replacedIndices.add(fallbackAnchor.index);
      }
      continue;
    }

    const siblingAnchorIndex = project.projectKey
      ? siblingAnchorIndexByProjectKey.get(project.projectKey)
      : undefined;
    if (siblingAnchorIndex !== undefined) {
      getOrCreate(anchoredByIndex, siblingAnchorIndex, () => []).push(key);
    } else if (input.appendUnanchored) {
      unanchoredMissing.push(key);
    }
  }

  if (anchoredByIndex.size === 0 && unanchoredMissing.length === 0) {
    return null;
  }

  const nextOrder: string[] = [];
  for (let index = 0; index < input.currentOrder.length; index += 1) {
    const key = input.currentOrder[index];
    if (key === undefined) continue;
    if (!replacedIndices.has(index)) {
      nextOrder.push(key);
    }
    const anchored = anchoredByIndex.get(index);
    if (anchored) {
      nextOrder.push(...anchored);
    }
  }
  nextOrder.push(...unanchoredMissing);
  return nextOrder;
}

/**
 * Carries over saved workspace order for a project whose view key transitioned
 * between its shared `projectKey` and a per-host placement key, keeping only
 * workspaces that belong to this project entry.
 */
export function resolveInheritedProjectWorkspaceOrder(input: {
  project: ProjectOrderIdentity;
  workspaceKeys: readonly string[];
  getWorkspaceOrder: (projectViewKey: string) => readonly string[] | undefined;
  activeProjectByViewKey?: ReadonlyMap<string, ProjectOrderIdentity>;
}): string[] {
  if (input.workspaceKeys.length === 0) {
    return [];
  }
  const ownedKeys = new Set(input.workspaceKeys);
  const inherited: string[] = [];
  const seen = new Set<string>();
  for (const fallbackKey of getFallbackProjectViewKeys(input.project)) {
    const activeOwner = input.activeProjectByViewKey?.get(fallbackKey);
    if (activeOwner && activeOwner.projectKey !== input.project.projectKey) {
      continue;
    }
    const saved = input.getWorkspaceOrder(fallbackKey);
    if (!saved) continue;
    for (const workspaceKey of saved) {
      if (!ownedKeys.has(workspaceKey) || seen.has(workspaceKey)) continue;
      seen.add(workspaceKey);
      inherited.push(workspaceKey);
    }
  }
  return inherited;
}

function allocatePlacementViewKey(
  allocatedViewKeys: Set<string>,
  serverId: string,
  projectId: string,
): string {
  const legacyKey = createProjectViewKey({ kind: "placement", serverId, projectId });
  if (!allocatedViewKeys.has(legacyKey)) {
    allocatedViewKeys.add(legacyKey);
    return legacyKey;
  }

  for (let suffix = 0; ; suffix += 1) {
    const collisionKey = JSON.stringify(["placement", serverId, projectId, suffix]);
    if (allocatedViewKeys.has(collisionKey)) continue;
    allocatedViewKeys.add(collisionKey);
    return collisionKey;
  }
}

function addProjectToView(input: {
  byProject: Map<string, ProjectDraft>;
  keyCountsByServer: Map<string, Map<string, number>>;
  allocatedViewKeys: Set<string>;
  serverId: string;
  project: ProjectDescriptor;
}): string {
  const { byProject, keyCountsByServer, serverId, project } = input;
  const sharedKey = project.projectKey ?? null;
  const canUseSharedKey =
    sharedKey !== null && keyCountsByServer.get(serverId)?.get(sharedKey) === 1;
  const viewKey = canUseSharedKey
    ? createProjectViewKey({ kind: "equivalence", projectKey: sharedKey })
    : allocatePlacementViewKey(input.allocatedViewKeys, serverId, project.projectId);
  const placement: WorkspaceStructureHostPlacement = {
    serverId,
    projectId: project.projectId,
    iconWorkingDir: project.projectRootPath,
    worktreeSupport: project.projectKind === "git" ? "supported" : "unsupported",
    customIconRevision: project.projectCustomIconRevision,
    iconRevision: project.projectIconRevision,
  };
  const draft = byProject.get(viewKey);
  if (!draft) {
    byProject.set(viewKey, {
      viewKey,
      projectKey: sharedKey,
      projectName:
        project.projectCustomName ??
        project.projectDisplayName ??
        projectDisplayNameFromProjectId(project.projectId),
      hasCustomName: Boolean(project.projectCustomName),
      projectKind: project.projectKind,
      iconWorkingDir: project.projectRootPath,
      hosts: new Map([[serverId, placement]]),
      workspaces: [],
    });
  } else {
    if (project.projectCustomName && !draft.hasCustomName) {
      draft.projectName = project.projectCustomName;
      draft.hasCustomName = true;
    }
    draft.hosts.set(serverId, placement);
  }
  return viewKey;
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const value = create();
  map.set(key, value);
  return value;
}

function compareWorkspaceStructureItems(left: WorkspaceSortItem, right: WorkspaceSortItem): number {
  return (
    compareNames(left.workspaceName, right.workspaceName) ||
    compareText(left.workspaceKey, right.workspaceKey)
  );
}

export function workspaceSortTime(
  workspace: Pick<WorkspaceDescriptor, "createdAt" | "lastUserMessageAt">,
  sort: WorkspaceSort | undefined,
): number {
  if (!sort) return 0;
  const time =
    sort === "lastPrompt"
      ? (workspace.lastUserMessageAt ?? workspace.createdAt)
      : workspace.createdAt;
  return time?.getTime() ?? 0;
}

function compareWorkspaceTimes(left: WorkspaceSortItem, right: WorkspaceSortItem): number {
  return right.sortTime - left.sortTime || left.workspaceKey.localeCompare(right.workspaceKey);
}
