import type {
  WorkspaceAgentRecoveryResult,
  WorkspaceArchiveRestoreRequest,
} from "../../workspace-archive-service.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginLifecycle } from "../../plugins/lifecycle/index.js";
import type { DaemonCaller } from "../../authorization/index.js";
import { describeHookWorkspace } from "../../plugins/lifecycle/index.js";
import { mkdir, rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { ProjectCheckoutLitePayload } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import {
  resolveManagedWorkspaceDirectory,
  resolveManagedWorkspaceScope,
  validateManagedWorkspaceId,
} from "../../../utils/managed-workspace.js";
import {
  generateWorkspaceId,
  initialWorkspacePlacement,
  reconcileWorkspacePlacement,
} from "../../workspace-registry-model.js";
import {
  compareWorkspaceAge,
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../../worktree-session.js";
import { deriveProjectKey } from "../../project-key.js";
import { areEquivalentPaths, createRealpathAwarePathMatcher } from "../../../utils/path.js";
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
  caller?: DaemonCaller;
}

export interface CreateManagedDirectoryWorkspaceInput {
  workspaceId?: string;
  title?: string | null;
  metadata?: Record<string, JsonValue>;
  expectsInitialAgent?: boolean;
  background?: boolean;
  callerWorkspaceId?: string;
  caller?: DaemonCaller;
}

export { resolveManagedWorkspaceDirectory };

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
  caller?: DaemonCaller;
}

interface UnarchivedWorkspace {
  workspace: PersistedWorkspaceRecord;
  agentRecovery: WorkspaceAgentRecoveryResult;
}

interface PendingAgentRecovery {
  archivedAt: string;
  allowLegacyFallback: boolean;
  result: WorkspaceAgentRecoveryResult;
  done?: Promise<WorkspaceAgentRecoveryResult | void>;
  participants: number;
}

// Sessions have separate provisioning services but share the registry's publication barrier.
const pendingAgentRecoveries = new WeakMap<
  WorkspaceRegistry,
  Map<string, PendingAgentRecovery[]>
>();

export interface WorkspaceProvisioningService {
  getPendingAgentRecovery(workspaceId: string): WorkspaceAgentRecoveryResult | undefined;
  runInImportWorkspace<T>(
    input: ImportWorkspaceInput,
    operation: (
      workspace: PersistedWorkspaceRecord,
      assertActive: () => Promise<void>,
    ) => Promise<T>,
    options?: {
      resolveTitle?: (value: T) => Promise<string | null> | string | null;
    },
  ): Promise<ImportWorkspaceResult<T>>;
  findOrCreateWorkspaceForDirectory(cwd: string): Promise<PersistedWorkspaceRecord>;
  resolveOrCreateWorkspaceIdForCreateAgent(input: ResolveOrCreateWorkspaceIdInput): Promise<string>;
  createWorkspaceForDirectory(
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: CreateDirectoryWorkspaceContext,
  ): Promise<PersistedWorkspaceRecord>;
  createWorkspaceForManagedDirectory(
    input?: CreateManagedDirectoryWorkspaceInput,
  ): Promise<PersistedWorkspaceRecord>;
  createWorkspaceForWorktree(
    input: CreateWorktreeWorkspaceInput,
  ): Promise<PersistedWorkspaceRecord>;
  findOrCreateProjectForDirectory(cwd: string): Promise<PersistedProjectRecord>;
  unarchiveWorkspaceAndAgents(
    workspace: PersistedWorkspaceRecord,
    archivedAt?: string | null,
  ): Promise<UnarchivedWorkspace>;
  ensureWorkspaceRecordUnarchived(
    workspace: PersistedWorkspaceRecord,
    archivedAt?: string | null,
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

export function createWorkspaceProvisioningService(deps: {
  paseoHome?: string;
  unarchiveWorkspaceAgents: (
    request: WorkspaceArchiveRestoreRequest,
  ) => Promise<WorkspaceAgentRecoveryResult | void>;
  serverId?: string;
  getArchivingAt?: (id: string) => string | null;
  workspaceRegistry: WorkspaceRegistry;
  projectRegistry: ProjectRegistry;
  workspaceGitService: Pick<WorkspaceGitService, "getCheckout" | "getSnapshot">;
  isDirectory: (path: string) => Promise<boolean>;
  logger: Logger;
  lifecycle?: PluginLifecycle;
  withCheckoutLock?: <T>(root: string, operation: () => Promise<T>) => Promise<T>;
}): WorkspaceProvisioningService {
  const { serverId, workspaceRegistry, projectRegistry, workspaceGitService, logger } = deps;
  const pending =
    pendingAgentRecoveries.get(workspaceRegistry) ?? new Map<string, PendingAgentRecovery[]>();
  pendingAgentRecoveries.set(workspaceRegistry, pending);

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

  function archiveOwnsWorkspace(workspace: PersistedWorkspaceRecord | null | undefined): boolean {
    return !workspace || !!workspace.archivedAt || !!deps.getArchivingAt?.(workspace.workspaceId);
  }

  async function runInImportWorkspace<T>(
    input: ImportWorkspaceInput,
    operation: (
      workspace: PersistedWorkspaceRecord,
      assertActive: () => Promise<void>,
    ) => Promise<T>,
    options?: {
      resolveTitle?: (value: T) => Promise<string | null> | string | null;
    },
  ): Promise<ImportWorkspaceResult<T>> {
    // Once archive takes ownership, an undo during provider cleanup must survive rollback.
    let archiveObserved = false;
    const assertActive = async (id: string) => {
      const current = await workspaceRegistry.get(id);
      const project = current?.projectId ? await projectRegistry.get(current.projectId) : null;
      if (archiveOwnsWorkspace(current)) {
        archiveObserved = true;
        throw new Error("Import workspace is no longer active");
      }
      if (current?.projectId && (!project || project.archivedAt)) {
        throw new Error("Import workspace is no longer active");
      }
    };
    if (input.requestedWorkspaceId) {
      const workspace = await workspaceRegistry.get(input.requestedWorkspaceId);
      if (!workspace || workspace.archivedAt) {
        throw new Error(`Workspace not found: ${input.requestedWorkspaceId}`);
      }
      const project = workspace.projectId ? await projectRegistry.get(workspace.projectId) : null;
      if (workspace.projectId && (!project || project.archivedAt)) {
        throw new Error(`Project not found: ${workspace.projectId}`);
      }
      if (!createRealpathAwarePathMatcher(workspace.cwd)(input.cwd)) {
        throw new Error(`Import cwd does not match workspace: ${workspace.workspaceId}`);
      }
      return {
        value: await operation(workspace, () => assertActive(workspace.workspaceId)),
        createdWorkspace: null,
      };
    }

    const projectsBeforeImport = await projectRegistry.list();
    const { workspace, created } = input.newWorkspace
      ? { workspace: await createWorkspaceBesideDirectory(input.cwd), created: true }
      : await openWorkspaceForDirectory(input.cwd);
    // Import rollback removes a newly allocated workspace, never a restored one.
    const createdWorkspace = created ? workspace : null;
    const previousProject =
      projectsBeforeImport.find((project) => project.projectId === workspace.projectId) ?? null;

    let value: T;
    try {
      value = await operation(workspace, () => assertActive(workspace.workspaceId));
    } catch (error) {
      if (createdWorkspace && !archiveObserved) {
        await rollbackFailedImportWorkspace(createdWorkspace, previousProject);
      }
      throw error;
    }

    // The imported agent already references this workspace. A missing title is recoverable.
    try {
      return {
        value,
        createdWorkspace: await seedCreatedImportWorkspaceTitle(
          createdWorkspace,
          value,
          options?.resolveTitle,
        ),
      };
    } catch (error) {
      logger.warn(
        { err: error, workspaceId: workspace.workspaceId },
        "Failed to set workspace title after provider import",
      );
      return { value, createdWorkspace };
    }
  }

  async function seedCreatedImportWorkspaceTitle<T>(
    createdWorkspace: PersistedWorkspaceRecord | null,
    value: T,
    resolveTitle?: (value: T) => Promise<string | null> | string | null,
  ): Promise<PersistedWorkspaceRecord | null> {
    if (!createdWorkspace || createdWorkspace.title || !resolveTitle) {
      return createdWorkspace;
    }
    const rawTitle = await resolveTitle(value);
    const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
    if (!title) {
      return createdWorkspace;
    }
    return (
      (await workspaceRegistry.update(createdWorkspace.workspaceId, (current) => {
        if (current.title) return current;
        return {
          ...current,
          title,
          updatedAt: new Date().toISOString(),
        };
      })) ?? createdWorkspace
    );
  }

  async function rollbackFailedImportWorkspace(
    workspace: PersistedWorkspaceRecord,
    previousProject: PersistedProjectRecord | null,
  ): Promise<void> {
    try {
      // A concurrent archive owns the workspace and its recovery state.
      const current = await workspaceRegistry.get(workspace.workspaceId);
      if (archiveOwnsWorkspace(current)) return;
      await workspaceRegistry.remove(workspace.workspaceId);
      if (!workspace.projectId) {
        return;
      }
      const projectHasActiveWorkspace = (await workspaceRegistry.listActive()).some(
        (candidate) => candidate.projectId === workspace.projectId && !candidate.archivedAt,
      );
      if (projectHasActiveWorkspace) {
        return;
      }
      if (previousProject?.archivedAt && (await projectRegistry.get(workspace.projectId))) {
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
    if (resolveManagedWorkspaceScope(rootPath, deps.paseoHome)) {
      throw new Error("Cannot add a Paseo-managed workspace directory as a project");
    }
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

  async function resolveDirectoryWorkspaceDefaults(input: {
    normalizedCwd: string;
    checkout: ProjectCheckoutLitePayload;
    isManagedProjectless: boolean;
  }): Promise<{
    placementCheckout: ProjectCheckoutLitePayload;
    baseBranch: string | null;
    worktreeManagerPluginId: string | null;
    inheritedUntrustedSource: UntrustedWorkspaceSource | undefined;
  }> {
    if (input.isManagedProjectless) {
      return {
        placementCheckout: {
          ...input.checkout,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
        },
        baseBranch: null,
        worktreeManagerPluginId: null,
        inheritedUntrustedSource: undefined,
      };
    }
    const checkoutRoot = input.checkout.worktreeRoot ?? input.normalizedCwd;
    const baseMetadata =
      input.checkout.isGit && input.checkout.isPaseoOwnedWorktree
        ? await readPaseoWorktreeMetadata(checkoutRoot)
        : null;
    const { untrustedSource } = await resolveCheckoutUntrustedSource(
      checkoutRoot,
      baseMetadata?.untrustedSource,
    );
    return {
      placementCheckout: input.checkout,
      baseBranch: baseMetadata?.baseRef ?? baseMetadata?.baseRefName ?? null,
      worktreeManagerPluginId: baseMetadata?.worktreeManagerPluginId ?? null,
      inheritedUntrustedSource: untrustedSource,
    };
  }

  async function buildDirectoryWorkspaceRecord(input: {
    normalizedCwd: string;
    checkout: ProjectCheckoutLitePayload;
    project: PersistedProjectRecord | null;
    managedScope: ReturnType<typeof resolveManagedWorkspaceScope>;
    title?: string | null;
    context?: CreateDirectoryWorkspaceContext;
  }): Promise<PersistedWorkspaceRecord> {
    const { normalizedCwd, checkout, project, managedScope, title, context } = input;
    const isManagedProjectless = project === null && managedScope !== null;
    const isExactManagedRoot = isManagedProjectless && managedScope.isExactManagedRoot;
    const defaults = await resolveDirectoryWorkspaceDefaults({
      normalizedCwd,
      checkout,
      isManagedProjectless,
    });
    const placement = initialWorkspacePlacement({
      source: "checkout",
      cwd: normalizedCwd,
      checkout: defaults.placementCheckout,
    });
    const timestamp = new Date().toISOString();
    return createPersistedWorkspaceRecord({
      workspaceId: context?.workspaceId ?? generateWorkspaceId(),
      projectId: project?.projectId ?? null,
      ...placement,
      displayName:
        isExactManagedRoot && !defaults.placementCheckout.isGit
          ? "New workspace"
          : placement.displayName,
      isPaseoOwnedDirectory: isExactManagedRoot,
      baseBranch: defaults.baseBranch,
      worktreeManagerPluginId: defaults.worktreeManagerPluginId,
      title: title?.trim() || null,
      metadata: context?.metadata,
      ...(defaults.inheritedUntrustedSource
        ? { untrustedSource: defaults.inheritedUntrustedSource }
        : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(await resolveCreationMetadata(context)),
    });
  }

  async function createWorkspaceForDirectory(
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: CreateDirectoryWorkspaceContext,
  ): Promise<PersistedWorkspaceRecord> {
    const normalizedCwd = resolve(cwd);
    const managedScope = resolveManagedWorkspaceScope(normalizedCwd, deps.paseoHome);
    const checkout = await workspaceGitService.getCheckout(normalizedCwd);
    let project: PersistedProjectRecord | null = null;
    if (projectId) {
      project = await refreshProjectKind(
        await requireActiveProject(projectId),
        normalizedCwd,
        checkout,
      );
    } else if (managedScope) {
      project = null;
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
    const isManagedProjectless = project === null && managedScope !== null;
    const create = async () => {
      const workspace = await buildDirectoryWorkspaceRecord({
        normalizedCwd,
        checkout,
        project,
        managedScope,
        title,
        context,
      });
      await workspaceRegistry.upsert(workspace, {
        expectsInitialAgent: context?.expectsInitialAgent,
      });
      emitWorkspaceCreated(workspace, context?.caller);
      return workspace;
    };
    return !isManagedProjectless &&
      deps.withCheckoutLock &&
      checkout.isGit &&
      checkout.isPaseoOwnedWorktree
      ? deps.withCheckoutLock(checkout.worktreeRoot ?? normalizedCwd, create)
      : create();
  }

  async function createWorkspaceForManagedDirectory(
    input?: CreateManagedDirectoryWorkspaceInput,
  ): Promise<PersistedWorkspaceRecord> {
    if (!deps.paseoHome) {
      throw new Error("Managed workspace directory root is not configured");
    }
    const workspaceId = validateManagedWorkspaceId(input?.workspaceId ?? generateWorkspaceId());
    const cwd = resolveManagedWorkspaceDirectory(deps.paseoHome, workspaceId);
    const alreadyExists = await deps.isDirectory(cwd).catch(() => false);
    await mkdir(cwd, { recursive: true });
    const timestamp = new Date().toISOString();
    try {
      const workspace = createPersistedWorkspaceRecord({
        workspaceId,
        projectId: null,
        cwd,
        kind: "directory",
        displayName: "New workspace",
        title: input?.title?.trim() || null,
        branch: null,
        worktreeRoot: null,
        baseBranch: null,
        isPaseoOwnedWorktree: false,
        isPaseoOwnedDirectory: true,
        mainRepoRoot: null,
        metadata: input?.metadata,
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(await resolveCreationMetadata({
          workspaceId,
          background: input?.background,
          callerWorkspaceId: input?.callerWorkspaceId,
        })),
      });
      await workspaceRegistry.upsert(workspace, {
        expectsInitialAgent: input?.expectsInitialAgent,
      });
      emitWorkspaceCreated(workspace, input?.caller);
      return workspace;
    } catch (error) {
      if (!alreadyExists) {
        await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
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
    emitWorkspaceCreated(workspace, input.caller);
    return workspace;
  }

  function emitWorkspaceCreated(workspace: PersistedWorkspaceRecord, caller?: DaemonCaller): void {
    deps.lifecycle?.emit(
      "workspace.create.after",
      {
        workspace: describeHookWorkspace(workspace),
      },
      caller,
    );
  }

  async function resolveSourceProjectForWorktree(input: {
    sourceCwd: string;
    projectId?: string;
    repoRoot: string;
  }): Promise<PersistedProjectRecord> {
    if (input.projectId) {
      return refreshProjectKind(await requireActiveProject(input.projectId));
    }

    if (
      resolveManagedWorkspaceScope(input.sourceCwd, deps.paseoHome) ||
      resolveManagedWorkspaceScope(input.repoRoot, deps.paseoHome)
    ) {
      throw new Error("Cannot create a worktree from a projectless managed workspace directory");
    }

    const workspaces = await workspaceRegistry.listActive();
    const sourceWorkspace =
      workspaces.find(
        (workspace) => !workspace.archivedAt && areEquivalentPaths(workspace.cwd, input.sourceCwd),
      ) ??
      workspaces.find(
        (workspace) => !workspace.archivedAt && areEquivalentPaths(workspace.cwd, input.repoRoot),
      );
    if (sourceWorkspace?.projectId === null) {
      throw new Error(
        "Cannot create a worktree from a projectless workspace without an explicit projectId",
      );
    }
    if (sourceWorkspace?.projectId) {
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
    const workspaces = (await workspaceRegistry.listByDirectories([normalizedCwd]))
      .filter(
        (workspace) => !workspace.background && areEquivalentPaths(workspace.cwd, normalizedCwd),
      )
      .sort(compareWorkspaceAge);
    const active = workspaces.find((workspace) => !workspace.archivedAt);
    if (active) return active;
    const archived = workspaces.find((workspace) => workspace.archivedAt);
    if (!archived) return null;
    if (!archived.projectId) return archived;
    const project = await projectRegistry.get(archived.projectId);
    return project && !project.archivedAt ? archived : null;
  }

  async function openWorkspaceForDirectory(
    cwd: string,
  ): Promise<{ workspace: PersistedWorkspaceRecord; created: boolean }> {
    const normalizedCwd = resolve(cwd);
    const existing = await findWorkspaceForDirectory(normalizedCwd);
    if (!existing) {
      return { workspace: await createWorkspaceForDirectory(normalizedCwd), created: true };
    }
    // Opening a directory explicitly recovers an archived workspace at that path.
    const workspace = existing.archivedAt
      ? await ensureWorkspaceRecordUnarchived(existing)
      : await refreshWorkspaceRecord(existing);
    return { workspace, created: false };
  }

  async function findOrCreateWorkspaceForDirectory(cwd: string): Promise<PersistedWorkspaceRecord> {
    return (await openWorkspaceForDirectory(cwd)).workspace;
  }

  /** A fresh workspace at `cwd`, in the project of the workspace already there when one exists. */
  async function createWorkspaceBesideDirectory(cwd: string): Promise<PersistedWorkspaceRecord> {
    const normalizedCwd = resolve(cwd);
    const existing = await findWorkspaceForDirectory(normalizedCwd);
    return createWorkspaceForDirectory(normalizedCwd, null, existing?.projectId ?? undefined, {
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

  async function commitUnarchivedWorkspaceAndAgents(input: {
    workspace: PersistedWorkspaceRecord;
    next: PersistedWorkspaceRecord | null;
    recovery?: PendingAgentRecovery;
  }): Promise<UnarchivedWorkspace> {
    const { workspace, next, recovery } = input;
    const deferPublish = Boolean(
      recovery && workspaceRegistry.publishUpsert && (next || workspaceRegistry.deferBroadcast),
    );
    const deferToken = deferPublish ? Symbol("workspace-unarchive") : undefined;
    if (next) {
      // Persist the recovered workspace before unarchiving agents so a failed write leaves
      // agents archived for retry, while deferring broadcast until agents finish unarchiving.
      await workspaceRegistry.upsert(
        next,
        deferPublish ? { publish: false, deferToken } : undefined,
      );
    } else if (deferPublish && deferToken) {
      // Canceled mid-teardown undo: the workspace record is still active, so keep it visible
      // in WorkspaceDirectory reads for other clients while holding `workspace_update`
      // broadcast until all workspace-archived agents finish unarchiving.
      workspaceRegistry.deferBroadcast?.(workspace.workspaceId, deferToken);
    }
    // A canceled archive supplies a modern stamp before the record itself is archived.
    if (recovery) {
      try {
        // Keep each writer's record and publication token. Only the agent pass is shared,
        // and it cannot start until at least one workspace write has succeeded.
        recovery.done ??= Promise.resolve().then(() =>
          deps.unarchiveWorkspaceAgents({
            workspaceId: workspace.workspaceId,
            archivedAt: recovery.archivedAt,
            allowLegacyFallback: recovery.allowLegacyFallback,
          }),
        );
        const result = await recovery.done;
        if (result?.failedAgentCount) recovery.result.failedAgentCount = result.failedAgentCount;
      } finally {
        if (deferPublish) {
          await workspaceRegistry.publishUpsert?.(next ?? workspace, { deferToken });
        }
      }
    }
    return { workspace: next ?? workspace, agentRecovery: recovery?.result ?? {} };
  }

  async function ensureWorkspaceRecordUnarchived(
    workspace: PersistedWorkspaceRecord,
    archivedAt = workspace.archivedAt,
  ): Promise<PersistedWorkspaceRecord> {
    return (await unarchiveWorkspaceAndAgents(workspace, archivedAt)).workspace;
  }

  async function unarchiveWorkspaceAndAgents(
    workspace: PersistedWorkspaceRecord,
    archivedAt = workspace.archivedAt,
  ): Promise<UnarchivedWorkspace> {
    const project = workspace.projectId ? await projectRegistry.get(workspace.projectId) : null;
    if (workspace.projectId && !project) throw new Error(`Unknown project: ${workspace.projectId}`);
    const timestamp = new Date().toISOString();
    const checkout =
      workspace.archivedAt || project?.archivedAt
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
    if (project && (project.archivedAt || workspace.archivedAt)) {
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
      if (project.archivedAt || project.kind !== kind || project.projectKey !== projectKey) {
        await projectRegistry.upsert({
          ...project,
          kind,
          projectKey,
          archivedAt: null,
          updatedAt: timestamp,
        });
      }
    }
    return commitWithPendingAgentRecovery(workspace, next, archivedAt);
  }

  async function commitWithPendingAgentRecovery(
    workspace: PersistedWorkspaceRecord,
    next: PersistedWorkspaceRecord | null,
    archivedAt: string | null,
  ): Promise<UnarchivedWorkspace> {
    if (!archivedAt) return commitUnarchivedWorkspaceAndAgents({ workspace, next });
    const { workspaceId } = workspace;
    const allowLegacyFallback = Boolean(workspace.archivedAt);
    const entries = pending.get(workspaceId) ?? [];
    let recovery = entries.find(
      (entry) =>
        entry.archivedAt === archivedAt && entry.allowLegacyFallback === allowLegacyFallback,
    );
    if (!recovery) {
      recovery = { archivedAt, allowLegacyFallback, result: {}, participants: 0 };
      entries.push(recovery);
      pending.set(workspaceId, entries);
    }
    recovery.participants += 1;
    try {
      return await commitUnarchivedWorkspaceAndAgents({ workspace, next, recovery });
    } finally {
      if (--recovery.participants === 0) {
        entries.splice(entries.indexOf(recovery), 1);
        if (entries.length === 0) pending.delete(workspaceId);
      }
    }
  }

  async function refreshWorkspaceRecord(
    workspace: PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord> {
    const checkout = await observeWorkspaceCheckout(workspace.cwd);
    const project = workspace.projectId ? await projectRegistry.get(workspace.projectId) : null;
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
    getPendingAgentRecovery: (workspaceId) => pending.get(workspaceId)?.at(-1)?.result,
    runInImportWorkspace,
    findOrCreateWorkspaceForDirectory,
    resolveOrCreateWorkspaceIdForCreateAgent,
    createWorkspaceForDirectory,
    createWorkspaceForManagedDirectory,
    createWorkspaceForWorktree,
    findOrCreateProjectForDirectory,
    ensureWorkspaceRecordUnarchived,
    unarchiveWorkspaceAndAgents,
  };
}
