import type { WorkspaceArchiveRestoreRequest } from "../../workspace-archive-service.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginLifecycle } from "../../plugins/lifecycle/index.js";
import { describeHookWorkspace } from "../../plugins/lifecycle/index.js";
import { basename, resolve } from "node:path";
import type { ProjectCheckoutLitePayload } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import {
  generateWorkspaceId,
  initialWorkspacePlacement,
  reconcileWorkspacePlacement,
} from "../../workspace-registry-model.js";
import {
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../../worktree-session.js";
import { deriveProjectKey } from "../../project-key.js";
import {
  areEquivalentPaths,
  createRealpathAwarePathMatcher,
  normalizePathForIdentity,
} from "../../../utils/path.js";
import type { UntrustedWorkspaceSource } from "../../workspace-automation-gate.js";
import { readPaseoWorktreeMetadata } from "../../../utils/worktree-metadata.js";

export interface ResolveOrCreateWorkspaceIdInput {
  createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
  requestedWorkspaceId?: string;
  cwd: string;
  initialTitle: string | null;
  background?: boolean;
  callerWorkspaceId?: string;
}

export interface ImportWorkspaceInput {
  cwd: string;
  requestedWorkspaceId?: string;
  /** Place the import in a fresh workspace instead of the one already open at `cwd`. */
  newWorkspace?: boolean;
}

export interface ImportWorkspaceRestoreOptions {
  allowLegacyFallback?: boolean;
}

export interface ImportWorkspaceOperationContext {
  commitWorkspaceRestore(options?: ImportWorkspaceRestoreOptions): Promise<void>;
}

export interface EnsureWorkspaceRecordUnarchivedInput {
  workspace: PersistedWorkspaceRecord;
  archivedAt?: string | null;
  allowLegacyFallback?: boolean;
}

export interface ImportWorkspaceResult<T> {
  value: T;
  createdWorkspace: PersistedWorkspaceRecord | null;
}

interface CreateDirectoryWorkspaceContext {
  expectsInitialAgent?: boolean;
  workspaceId?: string;
  metadata?: Record<string, JsonValue>;
  background?: boolean;
  callerWorkspaceId?: string;
  inheritWorktreeProject?: boolean;
}

export interface CreateWorktreeWorkspaceInput {
  sourceCwd: string;
  projectId?: string;
  workspaceId?: string;
  repoRoot: string;
  cwd: string;
  worktreeRoot: string;
  branch: string | null;
  baseBranch: string | null;
  worktreeManagerPluginId?: string | null;
  title: string | null;
  metadata?: Record<string, JsonValue>;
  expectsInitialAgent?: boolean;
  untrustedSource?: UntrustedWorkspaceSource;
  background?: boolean;
  callerWorkspaceId?: string;
}

export interface WorkspaceProvisioningService {
  runInImportWorkspace<T>(
    input: ImportWorkspaceInput,
    operation: (
      workspace: PersistedWorkspaceRecord,
      context: ImportWorkspaceOperationContext,
    ) => Promise<T>,
  ): Promise<ImportWorkspaceResult<T>>;
  findOrCreateWorkspaceForDirectory(cwd: string): Promise<PersistedWorkspaceRecord>;
  resolveOrCreateWorkspaceIdForCreateAgent(input: ResolveOrCreateWorkspaceIdInput): Promise<string>;
  createWorkspaceForDirectory(
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: CreateDirectoryWorkspaceContext,
  ): Promise<PersistedWorkspaceRecord>;
  createWorkspaceForWorktree(
    input: CreateWorktreeWorkspaceInput,
  ): Promise<PersistedWorkspaceRecord>;
  findOrCreateProjectForDirectory(cwd: string): Promise<PersistedProjectRecord>;
  ensureWorkspaceRecordUnarchived(
    input: EnsureWorkspaceRecordUnarchivedInput,
  ): Promise<PersistedWorkspaceRecord>;
}

export type WorkspaceProvisioningErrorCode = "unknown_project" | "archived_project";

export class WorkspaceProvisioningError extends Error {
  constructor(
    readonly code: WorkspaceProvisioningErrorCode,
    projectId: string,
  ) {
    super(
      code === "unknown_project"
        ? `Unknown project: ${projectId}`
        : `Archived project: ${projectId}`,
    );
    this.name = "WorkspaceProvisioningError";
  }
}

const NOOP_IMPORT_WORKSPACE_CONTEXT: ImportWorkspaceOperationContext = {
  async commitWorkspaceRestore() {},
};

export function createWorkspaceProvisioningService(deps: {
  unarchiveWorkspaceAgents: (request: WorkspaceArchiveRestoreRequest) => Promise<void>;
  serverId?: string;
  workspaceRegistry: WorkspaceRegistry;
  projectRegistry: ProjectRegistry;
  workspaceGitService: Pick<WorkspaceGitService, "getCheckout" | "getSnapshot">;
  isDirectory: (path: string) => Promise<boolean>;
  logger: Logger;
  lifecycle?: PluginLifecycle;
  withCheckoutLock?: <T>(root: string, operation: () => Promise<T>) => Promise<T>;
}): WorkspaceProvisioningService {
  const { serverId, workspaceRegistry, projectRegistry, workspaceGitService, logger } = deps;
  const importWorkspaceMutations = new Map<string, Promise<unknown>>();

  async function serializeImportWorkspace<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = importWorkspaceMutations.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    importWorkspaceMutations.set(key, next);
    try {
      return await next;
    } finally {
      if (importWorkspaceMutations.get(key) === next) {
        importWorkspaceMutations.delete(key);
      }
    }
  }

  /**
   * Placement facts at a workspace directory, or null when there is nothing
   * there to read. A git read answers "not a checkout" for a plain directory
   * and for a directory that is gone, and only the first is evidence that a
   * worktree stopped being one. That answer therefore counts only while the
   * directory is there on both sides of the read, so a worktree removed or
   * unmounted while the read is in flight stays an absence.
   */
  async function observeWorkspaceCheckout(cwd: string): Promise<ProjectCheckoutLitePayload | null> {
    if (!(await deps.isDirectory(cwd))) return null;
    const checkout = await workspaceGitService.getCheckout(cwd);
    if (!checkout.isGit && !(await deps.isDirectory(cwd))) return null;
    return checkout;
  }

  async function runInImportWorkspace<T>(
    input: ImportWorkspaceInput,
    operation: (
      workspace: PersistedWorkspaceRecord,
      context: ImportWorkspaceOperationContext,
    ) => Promise<T>,
  ): Promise<ImportWorkspaceResult<T>> {
    const normalizedCwd = resolve(input.cwd);
    const lockKey = normalizePathForIdentity(normalizedCwd);
    return serializeImportWorkspace(lockKey, () =>
      runInImportWorkspaceSerialized(input, normalizedCwd, operation),
    );
  }

  async function runInImportWorkspaceSerialized<T>(
    input: ImportWorkspaceInput,
    normalizedCwd: string,
    operation: (
      workspace: PersistedWorkspaceRecord,
      context: ImportWorkspaceOperationContext,
    ) => Promise<T>,
  ): Promise<ImportWorkspaceResult<T>> {
    if (input.requestedWorkspaceId) {
      const workspace = await workspaceRegistry.get(input.requestedWorkspaceId);
      if (!workspace || workspace.archivedAt) {
        throw new Error(`Workspace not found: ${input.requestedWorkspaceId}`);
      }
      const project = await projectRegistry.get(workspace.projectId);
      if (!project || project.archivedAt) {
        throw new Error(`Project not found: ${workspace.projectId}`);
      }
      if (!createRealpathAwarePathMatcher(workspace.cwd)(input.cwd)) {
        throw new Error(`Import cwd does not match workspace: ${workspace.workspaceId}`);
      }
      return {
        value: await operation(workspace, NOOP_IMPORT_WORKSPACE_CONTEXT),
        createdWorkspace: null,
      };
    }

    if (!input.newWorkspace) {
      const existing = await findWorkspaceForDirectory(normalizedCwd);
      if (existing && !existing.archivedAt) {
        const workspace = await refreshWorkspaceRecord(existing);
        return {
          value: await operation(workspace, NOOP_IMPORT_WORKSPACE_CONTEXT),
          createdWorkspace: null,
        };
      }
      if (existing?.archivedAt) {
        // Wait for the import to succeed before unarchiving the workspace (and its
        // agents), so a failed import does not resurrect an archived workspace.
        // Callers may commit inside their own rollback boundary so a failed
        // workspace write also rolls back imported agent state.
        let restored = false;
        const commitWorkspaceRestore = async (options?: ImportWorkspaceRestoreOptions) => {
          if (restored) return;
          const latest = (await workspaceRegistry.get(existing.workspaceId)) ?? existing;
          if (latest.archivedAt) {
            // If the import already cleared the only exact archive stamp, falling back
            // to the legacy 60s window would restore separately archived agents.
            const allowLegacyFallback =
              latest.archivedAt === existing.archivedAt
                ? (options?.allowLegacyFallback ?? true)
                : true;
            await ensureWorkspaceRecordUnarchived({
              workspace: latest,
              archivedAt: latest.archivedAt,
              allowLegacyFallback,
            });
          }
          restored = true;
        };
        const value = await operation(existing, { commitWorkspaceRestore });
        await commitWorkspaceRestore();
        return {
          value,
          createdWorkspace: null,
        };
      }
    }

    const projectsBeforeImport = await projectRegistry.list();
    const createdWorkspace = input.newWorkspace
      ? await createWorkspaceBesideDirectory(normalizedCwd)
      : await createWorkspaceForDirectory(normalizedCwd);
    const previousProject =
      projectsBeforeImport.find((project) => project.projectId === createdWorkspace.projectId) ??
      null;

    try {
      return {
        value: await operation(createdWorkspace, NOOP_IMPORT_WORKSPACE_CONTEXT),
        createdWorkspace,
      };
    } catch (error) {
      await rollbackFailedImportWorkspace(createdWorkspace, previousProject);
      throw error;
    }
  }

  async function rollbackFailedImportWorkspace(
    workspace: PersistedWorkspaceRecord,
    previousProject: PersistedProjectRecord | null,
  ): Promise<void> {
    try {
      await workspaceRegistry.remove(workspace.workspaceId);
      const projectHasActiveWorkspace = (await workspaceRegistry.listActive()).some(
        (candidate) => candidate.projectId === workspace.projectId && !candidate.archivedAt,
      );
      if (projectHasActiveWorkspace) {
        return;
      }
      if (previousProject?.archivedAt) {
        await projectRegistry.upsert(previousProject);
      } else if (!previousProject) {
        await projectRegistry.remove(workspace.projectId);
      }
    } catch (error) {
      logger.error(
        { err: error, workspaceId: workspace.workspaceId, projectId: workspace.projectId },
        "Failed to restore workspace state after provider import failure",
      );
    }
  }

  async function findOrCreateProjectForDirectory(cwd: string): Promise<PersistedProjectRecord> {
    const rootPath = resolve(cwd);
    const checkout = await workspaceGitService.getCheckout(rootPath);
    const timestamp = new Date().toISOString();
    return projectRegistry.getOrCreateActiveByRoot({
      rootPath,
      kind: checkout.isGit ? "git" : "non_git",
      displayName: basename(rootPath) || rootPath,
      projectKey: deriveProjectKey({
        rootPath,
        remoteUrl: checkout.remoteUrl,
        worktreeRoot: checkout.worktreeRoot,
        mainRepoRoot: checkout.mainRepoRoot,
        serverId,
      }),
      timestamp,
    });
  }

  async function requireActiveProject(projectId: string): Promise<PersistedProjectRecord> {
    const project = await projectRegistry.get(projectId);
    if (!project) throw new WorkspaceProvisioningError("unknown_project", projectId);
    if (project.archivedAt) throw new WorkspaceProvisioningError("archived_project", projectId);
    return project;
  }

  async function resolveCreationMetadata(input?: {
    workspaceId?: string;
    background?: boolean;
    callerWorkspaceId?: string;
  }): Promise<{ background: boolean; parentWorkspaceId?: string }> {
    if (!input?.callerWorkspaceId) return { background: input?.background ?? false };
    if (input.workspaceId === input.callerWorkspaceId) {
      throw new Error("A workspace cannot be its own parent");
    }
    const callerWorkspace = await workspaceRegistry.get(input.callerWorkspaceId);
    if (!callerWorkspace) throw new Error(`Caller workspace ${input.callerWorkspaceId} not found`);
    return {
      background: input.background ?? callerWorkspace.background,
      parentWorkspaceId: callerWorkspace.workspaceId,
    };
  }

  async function createWorkspaceForDirectory(
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: CreateDirectoryWorkspaceContext,
  ): Promise<PersistedWorkspaceRecord> {
    const normalizedCwd = resolve(cwd);
    const checkout = await workspaceGitService.getCheckout(normalizedCwd);
    let project: PersistedProjectRecord;
    if (projectId) {
      project = await refreshProjectKind(
        await requireActiveProject(projectId),
        normalizedCwd,
        checkout,
      );
    } else if (
      context?.inheritWorktreeProject &&
      checkout.isPaseoOwnedWorktree &&
      checkout.mainRepoRoot
    ) {
      project = await resolveSourceProjectForWorktree({
        sourceCwd: normalizedCwd,
        repoRoot: checkout.mainRepoRoot,
      });
    } else {
      // COMPAT(workspaceCreateMissingProjectId): added in v0.1.107, remove after 2027-01-15.
      project = await findOrCreateProjectForDirectory(normalizedCwd);
    }
    const create = async () => {
      const baseMetadata =
        checkout.isGit && checkout.isPaseoOwnedWorktree
          ? await readPaseoWorktreeMetadata(checkout.worktreeRoot ?? normalizedCwd)
          : null;
      const checkoutRoot = checkout.worktreeRoot ?? normalizedCwd;
      const { untrustedSource: inheritedUntrustedSource } = await resolveCheckoutUntrustedSource(
        checkoutRoot,
        baseMetadata?.untrustedSource,
      );
      const timestamp = new Date().toISOString();
      const workspace = createPersistedWorkspaceRecord({
        workspaceId: context?.workspaceId ?? generateWorkspaceId(),
        projectId: project.projectId,
        ...initialWorkspacePlacement({ source: "checkout", cwd: normalizedCwd, checkout }),
        baseBranch: baseMetadata?.baseRef ?? baseMetadata?.baseRefName ?? null,
        worktreeManagerPluginId: baseMetadata?.worktreeManagerPluginId ?? null,
        title: title?.trim() || null,
        metadata: context?.metadata,
        ...(inheritedUntrustedSource ? { untrustedSource: inheritedUntrustedSource } : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(await resolveCreationMetadata(context)),
      });
      await workspaceRegistry.upsert(workspace, {
        expectsInitialAgent: context?.expectsInitialAgent,
      });
      emitWorkspaceCreated(workspace);
      return workspace;
    };
    return deps.withCheckoutLock && checkout.isGit && checkout.isPaseoOwnedWorktree
      ? deps.withCheckoutLock(checkout.worktreeRoot ?? normalizedCwd, create)
      : create();
  }

  async function createWorkspaceForWorktree(
    input: CreateWorktreeWorkspaceInput,
  ): Promise<PersistedWorkspaceRecord> {
    const sourceCwd = resolve(input.sourceCwd);
    const repoRoot = resolve(input.repoRoot);
    const cwd = resolve(input.cwd);
    const worktreeRoot = resolve(input.worktreeRoot);
    const project = await resolveSourceProjectForWorktree({
      sourceCwd,
      projectId: input.projectId,
      repoRoot,
    });
    const timestamp = new Date().toISOString();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: input.workspaceId ?? generateWorkspaceId(),
      projectId: project.projectId,
      ...initialWorkspacePlacement({
        source: "created_worktree",
        cwd,
        worktreeRoot,
        branch: input.branch,
        baseBranch: input.baseBranch,
        mainRepoRoot: repoRoot,
      }),
      worktreeManagerPluginId: input.worktreeManagerPluginId ?? null,
      title: input.title,
      metadata: input.metadata,
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(input.untrustedSource ? { untrustedSource: input.untrustedSource } : {}),
      ...(await resolveCreationMetadata(input)),
    });
    await workspaceRegistry.upsert(workspace, {
      expectsInitialAgent: input.expectsInitialAgent,
    });
    emitWorkspaceCreated(workspace);
    return workspace;
  }

  function emitWorkspaceCreated(workspace: PersistedWorkspaceRecord): void {
    deps.lifecycle?.emit("workspace.create.after", {
      workspace: describeHookWorkspace(workspace),
    });
  }

  async function resolveSourceProjectForWorktree(input: {
    sourceCwd: string;
    projectId?: string;
    repoRoot: string;
  }): Promise<PersistedProjectRecord> {
    if (input.projectId) {
      return refreshProjectKind(await requireActiveProject(input.projectId));
    }

    const workspaces = await workspaceRegistry.listActive();
    const sourceWorkspace =
      workspaces.find(
        (workspace) => !workspace.archivedAt && areEquivalentPaths(workspace.cwd, input.sourceCwd),
      ) ??
      workspaces.find(
        (workspace) => !workspace.archivedAt && areEquivalentPaths(workspace.cwd, input.repoRoot),
      );
    if (sourceWorkspace) {
      const project = await projectRegistry.get(sourceWorkspace.projectId);
      if (project) return refreshProjectKind(project);
      // COMPAT(worktreeMissingSourceProject): added in v0.1.107, remove after 2027-01-15.
      // Orphaned legacy workspace FKs fall through to exact-root allocation.
    }

    const checkout = await workspaceGitService.getCheckout(input.repoRoot);
    const project = await projectRegistry.getOrCreateActiveByRoot({
      rootPath: input.repoRoot,
      kind: "git",
      displayName: basename(input.repoRoot) || input.repoRoot,
      projectKey: deriveProjectKey({
        rootPath: input.repoRoot,
        remoteUrl: checkout.remoteUrl,
        worktreeRoot: checkout.worktreeRoot,
        mainRepoRoot: checkout.mainRepoRoot,
        serverId,
      }),
      timestamp: new Date().toISOString(),
    });
    return refreshProjectKind(project);
  }

  /**
   * The public workspace that represents a directory: its oldest active one, or else its oldest
   * archived one while that workspace's project is active.
   */
  async function findWorkspaceForDirectory(
    normalizedCwd: string,
  ): Promise<PersistedWorkspaceRecord | null> {
    // Path-based discovery selects public work; explicit-ID recovery bypasses this selector.
    const workspaces = (await workspaceRegistry.listAll())
      .filter(
        (workspace) => !workspace.background && areEquivalentPaths(workspace.cwd, normalizedCwd),
      )
      .sort(
        (left, right) =>
          Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
          left.workspaceId.localeCompare(right.workspaceId),
      );
    const active = workspaces.find((workspace) => !workspace.archivedAt);
    if (active) return active;
    const archived = workspaces.find((workspace) => workspace.archivedAt);
    if (!archived) return null;
    const project = await projectRegistry.get(archived.projectId);
    return project && !project.archivedAt ? archived : null;
  }

  async function findOrCreateWorkspaceForDirectory(cwd: string): Promise<PersistedWorkspaceRecord> {
    const normalizedCwd = resolve(cwd);
    const existing = await findWorkspaceForDirectory(normalizedCwd);
    if (!existing) return createWorkspaceForDirectory(normalizedCwd);
    // Opening a directory explicitly recovers an archived workspace at that path.
    return existing.archivedAt
      ? ensureWorkspaceRecordUnarchived({ workspace: existing })
      : refreshWorkspaceRecord(existing);
  }

  /** A fresh workspace at `cwd`, in the project of the workspace already there when one exists. */
  async function createWorkspaceBesideDirectory(cwd: string): Promise<PersistedWorkspaceRecord> {
    const normalizedCwd = resolve(cwd);
    const existing = await findWorkspaceForDirectory(normalizedCwd);
    return createWorkspaceForDirectory(normalizedCwd, null, existing?.projectId, {
      inheritWorktreeProject: true,
    });
  }

  async function resolveOrCreateWorkspaceIdForCreateAgent(
    input: ResolveOrCreateWorkspaceIdInput,
  ): Promise<string> {
    if (input.createdWorktree) return input.createdWorktree.workspace.workspaceId;
    if (input.requestedWorkspaceId) return input.requestedWorkspaceId;
    return (
      await createWorkspaceForDirectory(input.cwd, input.initialTitle, undefined, {
        expectsInitialAgent: true,
        background: input.background,
        callerWorkspaceId: input.callerWorkspaceId,
      })
    ).workspaceId;
  }

  async function resolveCheckoutUntrustedSource(
    checkoutRoot: string,
    knownMetadataUntrustedSource?: UntrustedWorkspaceSource,
  ): Promise<{ hasEvidence: boolean; untrustedSource: UntrustedWorkspaceSource | undefined }> {
    const metadataUntrustedSource =
      knownMetadataUntrustedSource ??
      (await readPaseoWorktreeMetadata(checkoutRoot).catch(() => null))?.untrustedSource;
    if (metadataUntrustedSource) {
      return { hasEvidence: true, untrustedSource: metadataUntrustedSource };
    }
    const matchesCheckout = createRealpathAwarePathMatcher(checkoutRoot);
    const active = (await workspaceRegistry.listActive()).filter((candidate) =>
      matchesCheckout(candidate.worktreeRoot ?? candidate.cwd),
    );
    if (active.length === 0) {
      return { hasEvidence: false, untrustedSource: undefined };
    }
    return {
      hasEvidence: true,
      untrustedSource: active.find((candidate) => Boolean(candidate.untrustedSource))
        ?.untrustedSource,
    };
  }

  async function syncUnarchivedCheckoutUntrustedSource(
    workspace: PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord> {
    const resolved = await resolveCheckoutUntrustedSource(workspace.worktreeRoot ?? workspace.cwd);
    if (!resolved.hasEvidence) {
      return workspace;
    }
    if (resolved.untrustedSource) {
      return workspace.untrustedSource
        ? workspace
        : { ...workspace, untrustedSource: resolved.untrustedSource };
    }
    if (!workspace.untrustedSource) {
      return workspace;
    }
    const { untrustedSource: _stale, ...approved } = workspace;
    return approved;
  }

  async function resolveRestoredAutoArchiveChangeRequestUrl(
    workspace: PersistedWorkspaceRecord,
  ): Promise<string | null> {
    if (!workspace.archivedAt) {
      return workspace.autoArchivedChangeRequestUrl;
    }
    const snapshot = await workspaceGitService.getSnapshot(workspace.cwd, {
      force: true,
      includeForge: true,
      reason: "workspace-restore-auto-archive-latch",
    });
    return snapshot.forge.pullRequest?.isMerged
      ? snapshot.forge.pullRequest.url
      : workspace.autoArchivedChangeRequestUrl;
  }

  async function restoreArchivedProjectAfterUnarchiveFailure(input: {
    project: PersistedProjectRecord;
    workspaceId: string;
  }): Promise<void> {
    try {
      const projectHasActiveWorkspace = (await workspaceRegistry.listActive()).some(
        (candidate) => candidate.projectId === input.project.projectId && !candidate.archivedAt,
      );
      if (!projectHasActiveWorkspace) {
        await projectRegistry.upsert(input.project);
      }
    } catch (rollbackError) {
      logger.error(
        {
          err: rollbackError,
          projectId: input.project.projectId,
          workspaceId: input.workspaceId,
        },
        "Failed to restore archived project after workspace unarchive failure",
      );
    }
  }

  async function unarchiveOrRefreshProjectForWorkspace(input: {
    project: PersistedProjectRecord;
    workspace: PersistedWorkspaceRecord;
    checkout: ProjectCheckoutLitePayload | null;
    timestamp: string;
  }): Promise<PersistedProjectRecord | null> {
    const { project, workspace, checkout, timestamp } = input;
    if (!project.archivedAt && !workspace.archivedAt) return null;
    const projectCheckout =
      checkout && areEquivalentPaths(project.rootPath, workspace.cwd)
        ? checkout
        : await workspaceGitService.getCheckout(project.rootPath);
    const kind = projectCheckout.isGit ? "git" : "non_git";
    const projectKey = deriveProjectKey({
      rootPath: project.rootPath,
      remoteUrl: projectCheckout.remoteUrl,
      worktreeRoot: projectCheckout.worktreeRoot,
      mainRepoRoot: projectCheckout.mainRepoRoot,
      serverId,
    });
    if (!project.archivedAt && project.kind === kind && project.projectKey === projectKey) {
      return null;
    }
    await projectRegistry.upsert({
      ...project,
      kind,
      projectKey,
      archivedAt: null,
      updatedAt: timestamp,
    });
    return project.archivedAt ? project : null;
  }

  async function commitUnarchivedWorkspaceAndAgents(input: {
    workspace: PersistedWorkspaceRecord;
    next: PersistedWorkspaceRecord | null;
    archivedAt: string | null;
    allowLegacyFallback: boolean;
    previousArchivedProject: PersistedProjectRecord | null;
  }): Promise<PersistedWorkspaceRecord> {
    const { workspace, next, archivedAt, allowLegacyFallback, previousArchivedProject } = input;
    const deferPublish = Boolean(
      archivedAt && workspaceRegistry.publishUpsert && (next || workspaceRegistry.deferBroadcast),
    );
    const deferToken = deferPublish ? Symbol("workspace-unarchive") : undefined;
    if (next) {
      // Persist the recovered workspace before unarchiving agents so a failed write leaves
      // agents archived for retry, while deferring broadcast until agents finish unarchiving.
      try {
        await workspaceRegistry.upsert(
          next,
          deferPublish ? { publish: false, deferToken } : undefined,
        );
      } catch (error) {
        if (previousArchivedProject) {
          await restoreArchivedProjectAfterUnarchiveFailure({
            project: previousArchivedProject,
            workspaceId: workspace.workspaceId,
          });
        }
        throw error;
      }
    } else if (deferPublish && deferToken) {
      // Canceled mid-teardown undo: the workspace record is still active, so keep it visible
      // in WorkspaceDirectory reads for other clients while holding `workspace_update`
      // broadcast until all workspace-archived agents finish unarchiving.
      workspaceRegistry.deferBroadcast?.(workspace.workspaceId, deferToken);
    }
    // A canceled archive supplies a modern stamp before the record itself is archived.
    if (archivedAt) {
      try {
        await deps.unarchiveWorkspaceAgents({
          workspaceId: workspace.workspaceId,
          archivedAt,
          allowLegacyFallback,
        });
      } finally {
        if (deferPublish) {
          await workspaceRegistry.publishUpsert?.(next ?? workspace, { deferToken });
        }
      }
    }
    return next ?? workspace;
  }

  async function ensureWorkspaceRecordUnarchived(
    input: EnsureWorkspaceRecordUnarchivedInput,
  ): Promise<PersistedWorkspaceRecord> {
    const {
      workspace,
      archivedAt = workspace.archivedAt,
      allowLegacyFallback = Boolean(workspace.archivedAt),
    } = input;
    const project = await projectRegistry.get(workspace.projectId);
    if (!project) throw new Error(`Unknown project: ${workspace.projectId}`);
    const timestamp = new Date().toISOString();
    const checkout =
      workspace.archivedAt || project.archivedAt
        ? await observeWorkspaceCheckout(workspace.cwd)
        : null;
    const autoArchivedChangeRequestUrl =
      await resolveRestoredAutoArchiveChangeRequestUrl(workspace);
    let next: PersistedWorkspaceRecord | null = null;
    if (workspace.archivedAt) {
      const placementUpdate = reconcileWorkspacePlacement({
        workspace,
        checkout,
        updatedAt: timestamp,
      });
      next = {
        ...(await syncUnarchivedCheckoutUntrustedSource(placementUpdate?.workspace ?? workspace)),
        archivedAt: null,
        autoArchivedChangeRequestUrl,
        updatedAt: timestamp,
      };
    }
    const previousArchivedProject = await unarchiveOrRefreshProjectForWorkspace({
      project,
      workspace,
      checkout,
      timestamp,
    });
    return commitUnarchivedWorkspaceAndAgents({
      workspace,
      next,
      archivedAt,
      allowLegacyFallback,
      previousArchivedProject,
    });
  }

  async function refreshWorkspaceRecord(
    workspace: PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord> {
    const checkout = await observeWorkspaceCheckout(workspace.cwd);
    const project = await projectRegistry.get(workspace.projectId);
    if (project && !project.archivedAt) {
      await refreshProjectKind(project, workspace.cwd, checkout ?? undefined);
    }
    const update = reconcileWorkspacePlacement({
      workspace,
      checkout,
      updatedAt: new Date().toISOString(),
    });
    if (!update) return workspace;
    await workspaceRegistry.upsert(update.workspace);
    return update.workspace;
  }

  async function refreshProjectKind(
    project: PersistedProjectRecord,
    workspaceCwd?: string,
    workspaceCheckout?: Awaited<ReturnType<WorkspaceGitService["getCheckout"]>>,
  ): Promise<PersistedProjectRecord> {
    const projectCheckout =
      workspaceCwd && workspaceCheckout && areEquivalentPaths(project.rootPath, workspaceCwd)
        ? workspaceCheckout
        : await workspaceGitService.getCheckout(project.rootPath);
    const kind: PersistedProjectRecord["kind"] = projectCheckout.isGit ? "git" : "non_git";
    const projectKey = deriveProjectKey({
      rootPath: project.rootPath,
      remoteUrl: projectCheckout.remoteUrl,
      worktreeRoot: projectCheckout.worktreeRoot,
      mainRepoRoot: projectCheckout.mainRepoRoot,
      serverId,
    });
    if (project.kind === kind && project.projectKey === projectKey) return project;
    const refreshed = {
      ...project,
      kind,
      projectKey,
      updatedAt: new Date().toISOString(),
    };
    await projectRegistry.upsert(refreshed);
    return refreshed;
  }

  return {
    runInImportWorkspace,
    findOrCreateWorkspaceForDirectory,
    resolveOrCreateWorkspaceIdForCreateAgent,
    createWorkspaceForDirectory,
    createWorkspaceForWorktree,
    findOrCreateProjectForDirectory,
    ensureWorkspaceRecordUnarchived,
  };
}
