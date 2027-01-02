import equal from "fast-deep-equal";
import {
  buildWorkspaceStructure,
  type WorkspaceSort,
  type WorkspaceStructure,
  type WorkspaceStructureProject,
} from "@/projects/workspace-structure";
import { reconcileProjectOrder, reconcileWorkspaceOrders } from "@/utils/sidebar-reorder";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import type { ProjectDescriptor, WorkspaceDescriptor } from "../session-store";

export type { WorkspaceStructure, WorkspaceStructureProject } from "@/projects/workspace-structure";

export interface SessionsSnapshot {
  sessions: Record<
    string,
    {
      hasHydratedWorkspaces?: boolean;
      hasWorkspaceDirectorySnapshot?: boolean;
      hasRestoredCachedDirectory?: boolean;
      workspaces: Map<string, WorkspaceDescriptor>;
      projects?: Map<string, ProjectDescriptor>;
    }
  >;
}

export interface SidebarOrderSnapshot {
  projectOrder: string[];
}

const EMPTY_WORKSPACE_KEYS: string[] = [];
const EMPTY_WORKSPACE_STRUCTURE: WorkspaceStructure = { projects: [], unownedWorkspaceKeys: [] };

export const workspaceEqualityFns = {
  identity: Object.is as (a: unknown, b: unknown) => boolean,
  deep: equal as (a: unknown, b: unknown) => boolean,
};

function applyStoredOrdering<T>(input: {
  items: T[];
  storedOrder: readonly string[];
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

export function selectWorkspace(
  state: SessionsSnapshot,
  serverId: string | null,
  workspaceId: string | null,
): WorkspaceDescriptor | null {
  if (!serverId || !workspaceId) {
    return null;
  }
  const workspaces = state.sessions[serverId]?.workspaces;
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId,
  });
  return workspaceKey ? (workspaces?.get(workspaceKey) ?? null) : null;
}

export function selectWorkspaceFields<T>(
  state: SessionsSnapshot,
  serverId: string | null,
  workspaceId: string | null,
  project: (w: WorkspaceDescriptor) => T,
): T | null {
  const workspace = selectWorkspace(state, serverId, workspaceId);
  return workspace ? project(workspace) : null;
}

export function selectWorkspaceDirectory(
  state: SessionsSnapshot,
  serverId: string | null,
  workspaceId: string | null,
): string | null {
  return selectWorkspace(state, serverId, workspaceId)?.workspaceDirectory || null;
}

export function selectWorkspaceExists(
  state: SessionsSnapshot,
  serverId: string | null,
  workspaceId: string | null,
): boolean {
  return selectWorkspace(state, serverId, workspaceId) !== null;
}

export function selectHasHydratedWorkspaces(
  state: SessionsSnapshot,
  serverId: string | null,
): boolean {
  return serverId ? (state.sessions[serverId]?.hasHydratedWorkspaces ?? false) : false;
}

export function selectHydratedWorkspaceServerIds(
  state: SessionsSnapshot,
  serverIds: readonly string[],
): string[] {
  return serverIds.filter((serverId) => state.sessions[serverId]?.hasHydratedWorkspaces === true);
}

export function selectWorkspaceDirectoryServerIds(
  state: SessionsSnapshot,
  serverIds: readonly string[],
): string[] {
  return serverIds.filter((serverId) => {
    const session = state.sessions[serverId];
    return (
      session?.hasHydratedWorkspaces === true || session?.hasWorkspaceDirectorySnapshot === true
    );
  });
}

export function selectSettledCachedDirectoryServerIds(
  state: SessionsSnapshot,
  serverIds: readonly string[],
): string[] {
  return serverIds.filter((serverId) => {
    const session = state.sessions[serverId];
    return (
      session?.hasHydratedWorkspaces === true ||
      session?.hasWorkspaceDirectorySnapshot === true ||
      session?.hasRestoredCachedDirectory === true
    );
  });
}

export function selectWorkspaceStructure(
  state: SessionsSnapshot,
  serverIds: readonly string[],
  workspaceSort?: WorkspaceSort,
): WorkspaceStructure {
  const sessions: Array<{
    serverId: string;
    workspaces: Iterable<WorkspaceDescriptor>;
    projects: Iterable<ProjectDescriptor>;
  }> = [];

  for (const serverId of serverIds) {
    const session = state.sessions[serverId];
    const workspaces = session?.workspaces;
    const projects = session?.projects;
    // A host with no projects can still hold workspaces that belong to no project.
    if ((!projects || projects.size === 0) && (!workspaces || workspaces.size === 0)) {
      continue;
    }
    sessions.push({
      serverId,
      workspaces: workspaces?.values() ?? [],
      projects: projects?.values() ?? [],
    });
  }

  if (sessions.length === 0) {
    return EMPTY_WORKSPACE_STRUCTURE;
  }

  return buildWorkspaceStructure({ sessions, workspaceSort });
}

export function createWorkspaceStructureSelector(
  serverIds: readonly string[],
  workspaceSort?: WorkspaceSort,
): (state: SessionsSnapshot) => WorkspaceStructure {
  let previousInputs: Array<{
    workspaces: Map<string, WorkspaceDescriptor> | undefined;
    projects: Map<string, ProjectDescriptor> | undefined;
  }> | null = null;
  let previousStructure: WorkspaceStructure | null = null;

  return (state) => {
    const inputs = serverIds.map((serverId) => ({
      workspaces: state.sessions[serverId]?.workspaces,
      projects: state.sessions[serverId]?.projects,
    }));
    const priorInputs = previousInputs;
    const unchanged =
      priorInputs !== null &&
      inputs.every(
        (input, index) =>
          input.workspaces === priorInputs[index]?.workspaces &&
          input.projects === priorInputs[index]?.projects,
      );
    if (unchanged && previousStructure) {
      return previousStructure;
    }

    previousInputs = inputs;
    const next = selectWorkspaceStructure(state, serverIds, workspaceSort);
    const previousByKey = new Map(
      previousStructure?.projects.map((project) => [project.viewKey, project]),
    );
    const projects = next.projects.map((project) => {
      const previous = previousByKey.get(project.viewKey);
      return previous && equal(previous, project) ? previous : project;
    });
    const unownedWorkspaceKeys =
      previousStructure && equal(previousStructure.unownedWorkspaceKeys, next.unownedWorkspaceKeys)
        ? previousStructure.unownedWorkspaceKeys
        : next.unownedWorkspaceKeys;
    previousStructure = { projects, unownedWorkspaceKeys };
    return previousStructure;
  };
}

let lastHostCatalog:
  | {
      serverIds: readonly string[];
      select: ReturnType<typeof createWorkspaceStructureSelector>;
    }
  | undefined;

export function getHostCatalogSelector(serverIds: readonly string[]) {
  const last = lastHostCatalog;
  if (
    last &&
    last.serverIds.length === serverIds.length &&
    serverIds.every((serverId, index) => serverId === last.serverIds[index])
  ) {
    return last.select;
  }

  const ids = [...serverIds];
  const select = createWorkspaceStructureSelector(ids);
  lastHostCatalog = { serverIds: ids, select };
  return select;
}

export function selectProject(
  state: SessionsSnapshot,
  serverId: string | null,
  projectId: string | null,
): ProjectDescriptor | null {
  if (!serverId || !projectId) return null;
  return state.sessions[serverId]?.projects?.get(projectId) ?? null;
}

export function selectProjectIdForServer(
  state: SessionsSnapshot,
  input: {
    sourceServerId: string;
    projectId: string;
    targetServerId: string;
  },
): string | null {
  if (input.sourceServerId === input.targetServerId) return input.projectId;
  const source = selectProject(state, input.sourceServerId, input.projectId);
  if (!source?.projectKey) return null;
  for (const project of state.sessions[input.targetServerId]?.projects?.values() ?? []) {
    if (project.projectKey === source.projectKey) return project.projectId;
  }
  return null;
}

export function selectProjectOrder(state: SidebarOrderSnapshot): string[] {
  return state.projectOrder ?? EMPTY_WORKSPACE_KEYS;
}

export function composeWorkspaceStructure(input: {
  structure: WorkspaceStructure;
  projectOrder: readonly string[];
  workspaceOrderByProject?: Readonly<Record<string, string[]>>;
}): WorkspaceStructure {
  if (input.structure.projects.length === 0) {
    return input.structure;
  }

  const effectiveProjectOrder =
    reconcileProjectOrder({
      currentOrder: input.projectOrder,
      projects: input.structure.projects,
    }) ?? input.projectOrder;
  const orderedProjects = applyStoredOrdering({
    items: input.structure.projects,
    storedOrder: effectiveProjectOrder,
    getKey: (project) => project.viewKey,
  });

  const workspaceOrderByProject = input.workspaceOrderByProject;
  if (!workspaceOrderByProject) {
    return orderedProjects === input.structure.projects
      ? input.structure
      : { projects: orderedProjects, unownedWorkspaceKeys: input.structure.unownedWorkspaceKeys };
  }

  const reconciledWorkspaces = reconcileWorkspaceOrders({
    projects: orderedProjects,
    getWorkspaceOrder: (projectViewKey) => workspaceOrderByProject[projectViewKey] ?? [],
  });

  return {
    // Keep the shared automatic projection immutable when applying a sidebar preference.
    // eslint-disable-next-line oxc/no-map-spread
    projects: orderedProjects.map((project) => {
      const storedOrder = reconciledWorkspaces.orderByProjectViewKey.get(project.viewKey);
      if (!storedOrder || storedOrder.length === 0) return project;
      const orderedProject = { ...project };
      orderedProject.workspaceKeys = applyStoredOrdering({
        items: project.workspaceKeys,
        storedOrder,
        getKey: (key) => key,
      });
      return orderedProject;
    }),
    unownedWorkspaceKeys: input.structure.unownedWorkspaceKeys,
  };
}

export function selectWorkspaceKeys(state: SessionsSnapshot, serverId: string | null): string[] {
  if (!serverId) {
    return EMPTY_WORKSPACE_KEYS;
  }
  const workspaces = state.sessions[serverId]?.workspaces;
  return workspaces ? Array.from(workspaces.keys()) : EMPTY_WORKSPACE_KEYS;
}

export function selectRecommendedProjectPaths(
  state: SessionsSnapshot,
  serverId: string | null,
): string[] {
  if (!serverId) {
    return EMPTY_WORKSPACE_KEYS;
  }
  const workspaces = state.sessions[serverId]?.workspaces;
  if (!workspaces) {
    return EMPTY_WORKSPACE_KEYS;
  }
  return Array.from(workspaces.values()).flatMap((workspace) =>
    workspace.projectRootPath ? [workspace.projectRootPath] : [],
  );
}

export function selectProjectRootPaths(state: SessionsSnapshot, serverId: string | null): string[] {
  const projects = serverId ? state.sessions[serverId]?.projects : undefined;
  if (!projects || projects.size === 0) {
    return EMPTY_WORKSPACE_KEYS;
  }
  return Array.from(projects.values(), (project) => project.projectRootPath);
}

export function selectHasWorkspaces(state: SessionsSnapshot, serverId: string | null): boolean {
  if (!serverId) {
    return false;
  }
  return (state.sessions[serverId]?.workspaces?.size ?? 0) > 0;
}
