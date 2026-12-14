import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import { NO_PROJECT_GROUP_KEY } from "./sidebar-projection";

export interface MovableSidebarWorkspace {
  serverId: string;
  workspaceId: string;
  workspaceKey: string;
  projectViewKey: string | null;
  name: string;
}

export interface WorkspaceProjectMoveTarget {
  /** Stable UI key: target project's `viewKey`, or `NO_PROJECT_GROUP_KEY` for No project. */
  key: string;
  projectId: string | null;
  projectName: string | null;
  projectViewKey: string | null;
  projectKind: SidebarProjectEntry["projectKind"] | null;
}

/**
 * Resolves a project as a destination for `workspace` when both live on the same host and the
 * workspace is not already in that project.
 */
export function resolveProjectMoveTarget(input: {
  workspace: MovableSidebarWorkspace;
  project: SidebarProjectEntry;
}): WorkspaceProjectMoveTarget | null {
  const { workspace, project } = input;
  if (project.viewKey === workspace.projectViewKey) {
    return null;
  }
  const hostPlacement = project.hosts.find((host) => host.serverId === workspace.serverId);
  if (!hostPlacement) {
    return null;
  }
  return {
    key: project.viewKey,
    projectId: hostPlacement.projectId,
    projectName: project.projectName,
    projectViewKey: project.viewKey,
    projectKind: project.projectKind,
  };
}

/**
 * Resolves the "No project" destination when the workspace currently belongs to a project and its
 * host supports projectless workspaces.
 */
export function resolveNoProjectMoveTarget(input: {
  workspace: MovableSidebarWorkspace;
  supportsProjectless: boolean;
}): WorkspaceProjectMoveTarget | null {
  if (!input.supportsProjectless || input.workspace.projectViewKey === null) {
    return null;
  }
  return {
    key: NO_PROJECT_GROUP_KEY,
    projectId: null,
    projectName: null,
    projectViewKey: null,
    projectKind: null,
  };
}

/**
 * All valid destination targets for moving `workspace` on its host, for both drag-and-drop and the
 * "Move to project" menu.
 */
export function resolveWorkspaceMoveTargets(input: {
  workspace: MovableSidebarWorkspace;
  projects: readonly SidebarProjectEntry[];
  supportsMove: boolean;
  supportsProjectless: boolean;
}): WorkspaceProjectMoveTarget[] {
  if (!input.supportsMove) {
    return [];
  }
  const targets: WorkspaceProjectMoveTarget[] = [];
  for (const project of input.projects) {
    const target = resolveProjectMoveTarget({ workspace: input.workspace, project });
    if (target) {
      targets.push(target);
    }
  }
  const noProject = resolveNoProjectMoveTarget({
    workspace: input.workspace,
    supportsProjectless: input.supportsProjectless,
  });
  if (noProject) {
    targets.push(noProject);
  }
  return targets;
}
