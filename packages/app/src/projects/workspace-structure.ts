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
  projectKey: string | null;
  hosts: readonly Pick<WorkspaceStructureHostPlacement, "serverId" | "projectId">[];
}

/**
 * Returns the previous view key(s) a project may have persisted sidebar order under
 * before transitioning between its shared `projectKey` and per-host placement keys.
 */
export function getFallbackProjectViewKeys(project: ProjectOrderIdentity): string[] {
  if (!project.projectKey) {
    return [];
  }
  if (project.projectKey !== project.viewKey) {
    return [project.projectKey];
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
