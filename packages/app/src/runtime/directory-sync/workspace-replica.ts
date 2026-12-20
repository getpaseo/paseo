import equal from "fast-deep-equal";
import type {
  ScriptStatusUpdateMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  useSessionStore,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
  type WorkspaceRestoreStatus,
} from "@/stores/session-store";
import { useWorkspaceSetupStore } from "@/stores/workspace-setup-store";
import {
  clearWorkspaceArchivePending,
  shouldSuppressWorkspaceForLocalArchive,
  shouldSuppressWorkspaceRemovalForLocalUndo,
} from "@/contexts/session-workspace-upserts";
import { createWorkspaceMapKeyResolver } from "@/utils/workspace-identity";
import type { DirectoryReplicaMutation } from "@/runtime/replica-cache";

export type WorkspaceDirectoryDelta =
  | Extract<SessionOutboundMessage, { type: "workspace_update" | "project.update" }>["payload"]
  | { kind: "script_status"; update: ScriptStatusUpdateMessage["payload"] };

export interface WorkspaceDirectorySnapshot {
  workspaces: Map<string, WorkspaceDescriptor>;
  projects: Map<string, ProjectDescriptor>;
  syncCursors?: Partial<
    Record<"projects" | "workspaces", { generation: string; afterSeq: number }>
  >;
  syncModes?: Partial<Record<"projects" | "workspaces", "snapshot" | "changes">>;
  touchedWorkspaceIds?: Set<string>;
  touchedProjectIds?: Set<string>;
}

interface WorkspaceDeltaBatchState {
  upsertedWorkspaces: Map<string, WorkspaceDescriptor>;
  removedWorkspaceIds: Set<string>;
  upsertedProjects: Map<string, ProjectDescriptor>;
  removedProjectIds: Set<string>;
  mutationsByKey: Map<string, DirectoryReplicaMutation>;
  resolveWorkspaceKey?: (workspaceId: string | null | undefined) => string | null;
}

function createWorkspaceDeltaBatch(): WorkspaceDeltaBatchState {
  return {
    upsertedWorkspaces: new Map(),
    removedWorkspaceIds: new Set(),
    upsertedProjects: new Map(),
    removedProjectIds: new Set(),
    mutationsByKey: new Map(),
  };
}

function applyProjectBatchToMap(
  projects: Map<string, ProjectDescriptor>,
  batch: WorkspaceDeltaBatchState,
): Map<string, ProjectDescriptor> | undefined {
  let nextProjects: Map<string, ProjectDescriptor> | undefined;
  for (const projectId of batch.removedProjectIds) {
    const current = nextProjects ?? projects;
    if (!current.has(projectId)) continue;
    nextProjects ??= new Map(projects);
    nextProjects.delete(projectId);
  }
  for (const project of batch.upsertedProjects.values()) {
    const current = nextProjects ?? projects;
    if (equal(current.get(project.projectId), project)) continue;
    nextProjects ??= new Map(projects);
    nextProjects.set(project.projectId, project);
  }
  return nextProjects;
}

function applyWorkspaceBatchToMaps(
  workspaces: Map<string, WorkspaceDescriptor>,
  restoringWorkspaces: Map<string, WorkspaceRestoreStatus>,
  batch: WorkspaceDeltaBatchState,
): {
  nextWorkspaces: Map<string, WorkspaceDescriptor> | undefined;
  nextRestoring: Map<string, WorkspaceRestoreStatus> | undefined;
} {
  let nextWorkspaces: Map<string, WorkspaceDescriptor> | undefined;
  let resolveStoreWorkspaceKey:
    | ((workspaceId: string | null | undefined) => string | null)
    | undefined;
  for (const workspaceId of batch.removedWorkspaceIds) {
    const current = nextWorkspaces ?? workspaces;
    let workspaceKey: string | null;
    if (current.has(workspaceId)) {
      workspaceKey = workspaceId;
    } else {
      resolveStoreWorkspaceKey ??= createWorkspaceMapKeyResolver(current);
      workspaceKey = resolveStoreWorkspaceKey(workspaceId);
    }
    if (!workspaceKey || !current.has(workspaceKey)) continue;
    nextWorkspaces ??= new Map(workspaces);
    nextWorkspaces.delete(workspaceKey);
  }

  let nextRestoring: Map<string, WorkspaceRestoreStatus> | undefined;
  for (const workspace of batch.upsertedWorkspaces.values()) {
    if (restoringWorkspaces.has(workspace.id)) {
      nextRestoring ??= new Map(restoringWorkspaces);
      nextRestoring.delete(workspace.id);
    }
    const current = nextWorkspaces ?? workspaces;
    const existing = current.get(workspace.id);
    const nextWorkspace = existing && equal(existing, workspace) ? existing : workspace;
    if (existing === nextWorkspace) continue;
    nextWorkspaces ??= new Map(workspaces);
    nextWorkspaces.set(workspace.id, nextWorkspace);
  }
  return { nextWorkspaces, nextRestoring };
}

export class WorkspaceDirectoryReplica {
  private workspaces = new Map<string, WorkspaceDescriptor>();
  private projects = new Map<string, ProjectDescriptor>();
  private workspaceIdsByProject = new Map<string, Set<string>>();
  private hasHydrated = false;

  constructor(private readonly serverId: string) {}

  applyDelta(delta: WorkspaceDirectoryDelta): DirectoryReplicaMutation[] {
    return this.applyDeltas([delta]);
  }

  applyDeltas(deltas: readonly WorkspaceDirectoryDelta[]): DirectoryReplicaMutation[] {
    if (deltas.length === 0) return [];
    const batch = createWorkspaceDeltaBatch();
    for (const delta of deltas) {
      this.applyDeltaToBatch(delta, batch);
    }
    this.flushBatchToStore(batch);
    return Array.from(batch.mutationsByKey.values());
  }

  private applyDeltaToBatch(delta: WorkspaceDirectoryDelta, batch: WorkspaceDeltaBatchState): void {
    if (delta.kind === "script_status") {
      this.applyScriptStatusToBatch(delta.update, batch);
      return;
    }
    if ("projectId" in delta || "project" in delta) {
      this.applyProjectDeltaToBatch(delta, batch);
      return;
    }
    if (delta.kind === "remove") {
      this.applyWorkspaceRemoveToBatch(delta, batch);
      return;
    }
    const workspace = normalizeWorkspaceDescriptor(delta.workspace);
    if (shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })) {
      if (this.workspaces.has(workspace.id)) this.recordBatchWorkspaceDelete(workspace.id, batch);
      return;
    }
    this.recordBatchWorkspaceUpsert(workspace, batch);
  }

  private applyScriptStatusToBatch(
    update: ScriptStatusUpdateMessage["payload"],
    batch: WorkspaceDeltaBatchState,
  ): void {
    const workspaceId = this.resolveBatchWorkspaceKey(update.workspaceId, batch);
    const workspace = workspaceId ? this.workspaces.get(workspaceId) : undefined;
    if (!workspace || equal(workspace.scripts, update.scripts)) return;
    this.recordBatchWorkspaceUpsert(
      {
        ...workspace,
        scripts: update.scripts.map((script) => ({ ...script })),
      },
      batch,
    );
  }

  private resolveBatchWorkspaceKey(
    workspaceId: string,
    batch: WorkspaceDeltaBatchState,
  ): string | null {
    if (this.workspaces.has(workspaceId)) return workspaceId;
    if (!batch.resolveWorkspaceKey) {
      batch.resolveWorkspaceKey = createWorkspaceMapKeyResolver(this.workspaces);
    }
    const resolved = batch.resolveWorkspaceKey(workspaceId);
    return resolved && this.workspaces.has(resolved) ? resolved : null;
  }

  private applyProjectDeltaToBatch(
    delta: Extract<SessionOutboundMessage, { type: "project.update" }>["payload"],
    batch: WorkspaceDeltaBatchState,
  ): void {
    if (delta.kind === "remove") {
      this.recordBatchProjectDelete(delta.projectId, batch);
      for (const workspaceId of Array.from(this.workspaceIdsByProject.get(delta.projectId) ?? [])) {
        this.recordBatchWorkspaceDelete(workspaceId, batch);
      }
      return;
    }
    const project = normalizeProjectDescriptor(delta.project);
    this.recordBatchProjectUpsert(project, batch);
    for (const workspaceId of this.workspaceIdsByProject.get(project.projectId) ?? []) {
      const workspace = this.workspaces.get(workspaceId);
      if (!workspace) continue;
      this.recordBatchWorkspaceUpsert(
        {
          ...workspace,
          projectDisplayName: project.projectDisplayName,
          projectCustomName: project.projectCustomName,
          projectCustomIconRevision: project.projectCustomIconRevision,
          projectRootPath: project.projectRootPath,
          projectKind: project.projectKind,
        },
        batch,
      );
    }
  }

  private applyWorkspaceRemoveToBatch(
    delta: Extract<SessionOutboundMessage, { type: "workspace_update" }>["payload"] & {
      kind: "remove";
    },
    batch: WorkspaceDeltaBatchState,
  ): void {
    if (
      shouldSuppressWorkspaceRemovalForLocalUndo({
        serverId: this.serverId,
        workspaceId: delta.id,
      })
    ) {
      return;
    }
    this.recordBatchWorkspaceDelete(delta.id, batch);
    if (delta.emptyProject) {
      this.recordBatchProjectUpsert(normalizeProjectDescriptor(delta.emptyProject), batch);
    }
    if (delta.removedProjectId) {
      this.recordBatchProjectDelete(delta.removedProjectId, batch);
    }
    clearWorkspaceArchivePending({ serverId: this.serverId, workspaceId: delta.id });
    useWorkspaceSetupStore
      .getState()
      .removeWorkspace({ serverId: this.serverId, workspaceId: delta.id });
  }

  private recordBatchWorkspaceUpsert(
    workspace: WorkspaceDescriptor,
    batch: WorkspaceDeltaBatchState,
  ): void {
    this.applySetupStatus(workspace);
    this.reindexWorkspace(this.workspaces.get(workspace.id), workspace);
    this.workspaces.set(workspace.id, workspace);
    batch.removedWorkspaceIds.delete(workspace.id);
    batch.upsertedWorkspaces.set(workspace.id, workspace);
    batch.mutationsByKey.set(`workspace:${workspace.id}`, {
      kind: "workspace",
      type: "upsert",
      id: workspace.id,
      value: workspace,
    });
  }

  private recordBatchWorkspaceDelete(workspaceId: string, batch: WorkspaceDeltaBatchState): void {
    const workspace = this.workspaces.get(workspaceId);
    if (workspace) {
      this.unindexWorkspace(workspace);
    }
    this.workspaces.delete(workspaceId);
    batch.upsertedWorkspaces.delete(workspaceId);
    batch.removedWorkspaceIds.add(workspaceId);
    batch.mutationsByKey.set(`workspace:${workspaceId}`, {
      kind: "workspace",
      type: "delete",
      id: workspaceId,
    });
  }

  private recordBatchProjectUpsert(
    project: ProjectDescriptor,
    batch: WorkspaceDeltaBatchState,
  ): void {
    this.projects.set(project.projectId, project);
    batch.removedProjectIds.delete(project.projectId);
    batch.upsertedProjects.set(project.projectId, project);
    batch.mutationsByKey.set(`project:${project.projectId}`, {
      kind: "project",
      type: "upsert",
      id: project.projectId,
      value: project,
    });
  }

  private recordBatchProjectDelete(projectId: string, batch: WorkspaceDeltaBatchState): void {
    this.projects.delete(projectId);
    batch.upsertedProjects.delete(projectId);
    batch.removedProjectIds.add(projectId);
    batch.mutationsByKey.set(`project:${projectId}`, {
      kind: "project",
      type: "delete",
      id: projectId,
    });
  }

  commitCached(input: {
    workspaces: Map<string, WorkspaceDescriptor>;
    projects: Map<string, ProjectDescriptor>;
  }): void {
    const workspaces = new Map<string, WorkspaceDescriptor>();
    for (const [workspaceId, rawWorkspace] of input.workspaces) {
      const workspace = this.workspaces.get(workspaceId) ?? rawWorkspace;
      if (!shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })) {
        workspaces.set(workspaceId, workspace);
      }
    }
    for (const [workspaceId, workspace] of this.workspaces) {
      if (
        !input.workspaces.has(workspaceId) &&
        !shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })
      ) {
        workspaces.set(workspaceId, workspace);
      }
    }
    for (const workspace of workspaces.values()) this.applySetupStatus(workspace);
    this.workspaces = workspaces;

    const projects = new Map<string, ProjectDescriptor>();
    for (const [projectId, project] of input.projects) {
      projects.set(projectId, this.projects.get(projectId) ?? project);
    }
    for (const [projectId, project] of this.projects) {
      if (!input.projects.has(projectId)) {
        projects.set(projectId, project);
      }
    }
    this.projects = projects;
    this.rebuildProjectIndex();

    const store = useSessionStore.getState();
    store.setWorkspaces(this.serverId, this.workspaces);
    store.setProjects(this.serverId, this.projects.values());
    store.setHasWorkspaceDirectorySnapshot(this.serverId, true);
  }

  commitCachedWorkspace(
    workspace: WorkspaceDescriptor,
    project: ProjectDescriptor | undefined,
  ): void {
    if (shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })) return;
    if (project) this.setProject(project);
    this.setWorkspace(workspace);
  }

  commitSnapshot(
    snapshot: WorkspaceDirectorySnapshot,
    deltas: readonly WorkspaceDirectoryDelta[],
  ): DirectoryReplicaMutation[] {
    const session = useSessionStore.getState().sessions[this.serverId];
    if (
      this.hasHydrated &&
      session?.hasHydratedWorkspaces === true &&
      snapshot.syncModes?.workspaces === "changes" &&
      snapshot.touchedWorkspaceIds
    ) {
      return this.commitIncrementalSnapshot(snapshot, deltas);
    }
    this.replace(snapshot);
    const mutations = this.applyDeltas(deltas);
    this.hasHydrated = true;
    useSessionStore.getState().setHasHydratedWorkspaces(this.serverId, true);
    return mutations;
  }

  private commitIncrementalSnapshot(
    snapshot: WorkspaceDirectorySnapshot,
    deltas: readonly WorkspaceDirectoryDelta[],
  ): DirectoryReplicaMutation[] {
    const batch = createWorkspaceDeltaBatch();
    const touchedWorkspaceIds = snapshot.touchedWorkspaceIds!;
    for (const workspaceId of touchedWorkspaceIds) {
      const incoming = snapshot.workspaces.get(workspaceId);
      if (incoming) {
        if (
          shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace: incoming })
        ) {
          if (this.workspaces.has(workspaceId)) {
            this.recordBatchWorkspaceDelete(workspaceId, batch);
          }
        } else {
          this.recordBatchWorkspaceUpsert(incoming, batch);
        }
      } else if (
        this.workspaces.has(workspaceId) &&
        !shouldSuppressWorkspaceRemovalForLocalUndo({ serverId: this.serverId, workspaceId })
      ) {
        this.recordBatchWorkspaceDelete(workspaceId, batch);
      }
    }

    if (snapshot.syncModes?.projects === "changes") {
      if (snapshot.touchedProjectIds) {
        for (const projectId of snapshot.touchedProjectIds) {
          const incoming = snapshot.projects.get(projectId);
          if (incoming) {
            this.recordBatchProjectUpsert(incoming, batch);
          } else if (this.projects.has(projectId)) {
            this.recordBatchProjectDelete(projectId, batch);
          }
        }
      }
    } else {
      this.projects = new Map(snapshot.projects);
      useSessionStore.getState().setProjects(this.serverId, this.projects.values());
    }

    batch.mutationsByKey.clear();
    for (const delta of deltas) {
      this.applyDeltaToBatch(delta, batch);
    }

    this.flushBatchToStore(batch);
    return Array.from(batch.mutationsByKey.values());
  }

  private flushBatchToStore(batch: WorkspaceDeltaBatchState): void {
    if (
      batch.removedProjectIds.size === 0 &&
      batch.upsertedProjects.size === 0 &&
      batch.removedWorkspaceIds.size === 0 &&
      batch.upsertedWorkspaces.size === 0
    ) {
      return;
    }

    useSessionStore.setState((prev) => {
      const session = prev.sessions[this.serverId];
      if (!session) return prev;

      const nextProjects = applyProjectBatchToMap(session.projects, batch);
      const { nextWorkspaces, nextRestoring } = applyWorkspaceBatchToMaps(
        session.workspaces,
        session.restoringWorkspaces,
        batch,
      );

      if (!nextProjects && !nextWorkspaces && !nextRestoring) return prev;
      return {
        ...prev,
        sessions: {
          ...prev.sessions,
          [this.serverId]: {
            ...session,
            projects: nextProjects ?? session.projects,
            workspaces: nextWorkspaces ?? session.workspaces,
            restoringWorkspaces: nextRestoring ?? session.restoringWorkspaces,
          },
        },
      };
    });
  }

  snapshot(): WorkspaceDirectorySnapshot {
    return { workspaces: this.workspaces, projects: this.projects };
  }

  acceptWorkspaces(workspaces: readonly WorkspaceDescriptor[]): DirectoryReplicaMutation[] {
    // Creation responses and progress snapshots can arrive after live updates.
    // They seed missing rows; the directory owns rows it has already received.
    if (workspaces.length === 0) return [];
    const batch = createWorkspaceDeltaBatch();
    for (const workspace of workspaces) {
      if (this.workspaces.has(workspace.id)) continue;
      if (shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })) {
        continue;
      }
      this.recordBatchWorkspaceUpsert(workspace, batch);
    }
    this.flushBatchToStore(batch);
    return batch.mutationsByKey.size > 0 ? Array.from(batch.mutationsByKey.values()) : [];
  }

  acceptProject(project: ProjectDescriptor): DirectoryReplicaMutation[] {
    this.setProject(project);
    return [{ kind: "project", type: "upsert", id: project.projectId, value: project }];
  }

  removeWorkspaceSnapshot(workspaceId: string): DirectoryReplicaMutation[] {
    this.deleteWorkspace(workspaceId);
    return [{ kind: "workspace", type: "delete", id: workspaceId }];
  }

  private replace(snapshot: WorkspaceDirectorySnapshot): void {
    const workspaces = new Map<string, WorkspaceDescriptor>();
    for (const [workspaceId, workspace] of snapshot.workspaces) {
      if (!shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })) {
        workspaces.set(workspaceId, workspace);
      }
    }
    // A snapshot taken while an undo runs can predate the restore; the host publishes the row.
    for (const [workspaceId, workspace] of this.workspaces) {
      if (
        !workspaces.has(workspaceId) &&
        shouldSuppressWorkspaceRemovalForLocalUndo({ serverId: this.serverId, workspaceId })
      ) {
        workspaces.set(workspaceId, workspace);
      }
    }
    for (const workspace of workspaces.values()) this.applySetupStatus(workspace);
    this.workspaces = workspaces;
    this.projects = new Map(snapshot.projects);
    this.rebuildProjectIndex();
    const store = useSessionStore.getState();
    store.setWorkspaces(this.serverId, this.workspaces);
    store.setProjects(this.serverId, this.projects.values());
  }

  private applySetupStatus(workspace: WorkspaceDescriptor): void {
    useWorkspaceSetupStore.getState().applySetupStatus({
      serverId: this.serverId,
      workspaceId: workspace.id,
      status: workspace.setupStatus ?? null,
    });
  }

  private setWorkspace(workspace: WorkspaceDescriptor): void {
    this.applySetupStatus(workspace);
    this.reindexWorkspace(this.workspaces.get(workspace.id), workspace);
    this.workspaces.set(workspace.id, workspace);
    useSessionStore.getState().mergeWorkspaces(this.serverId, [workspace]);
  }

  private deleteWorkspace(workspaceId: string): void {
    const workspace = this.workspaces.get(workspaceId);
    if (workspace) {
      this.unindexWorkspace(workspace);
    }
    this.workspaces.delete(workspaceId);
    useSessionStore.getState().removeWorkspace(this.serverId, workspaceId);
  }

  private setProject(project: ProjectDescriptor): void {
    this.projects.set(project.projectId, project);
    useSessionStore.getState().upsertProject(this.serverId, project);
  }

  private rebuildProjectIndex(): void {
    this.workspaceIdsByProject = new Map();
    for (const workspace of this.workspaces.values()) {
      this.indexWorkspace(workspace);
    }
  }

  // Leaves the index untouched while the project stays the same: callers iterate a project's set
  // while upserting its workspaces, and re-adding an id during that iteration revisits it forever.
  private reindexWorkspace(
    previous: WorkspaceDescriptor | undefined,
    workspace: WorkspaceDescriptor,
  ): void {
    if (previous?.projectId === workspace.projectId) {
      return;
    }
    if (previous) {
      this.unindexWorkspace(previous);
    }
    this.indexWorkspace(workspace);
  }

  // A workspace with no project has no entry in the project index.
  private indexWorkspace(workspace: WorkspaceDescriptor): void {
    if (workspace.projectId === null) {
      return;
    }
    const workspaceIds = this.workspaceIdsByProject.get(workspace.projectId) ?? new Set();
    workspaceIds.add(workspace.id);
    this.workspaceIdsByProject.set(workspace.projectId, workspaceIds);
  }

  private unindexWorkspace(workspace: WorkspaceDescriptor): void {
    if (workspace.projectId === null) {
      return;
    }
    this.workspaceIdsByProject.get(workspace.projectId)?.delete(workspace.id);
  }
}
