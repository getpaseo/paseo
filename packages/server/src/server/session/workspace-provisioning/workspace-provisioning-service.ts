import type { createDirectoryCheckout } from "../workspace-checkout/index.js";
import type { WorkspaceArchiveRestoreRequest } from "../../workspace-archive-service.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginLifecycle } from "../../plugins/lifecycle/index.js";
import { describeHookWorkspace } from "../../plugins/lifecycle/index.js";
import { mkdir, rm, realpath } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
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
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../../worktree-session.js";
import { deriveProjectKey } from "../../project-key.js";
import { areEquivalentPaths, createAsyncPathVariantResolver } from "../../../utils/path.js";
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
}

export interface CreateManagedDirectoryWorkspaceInput {
  workspaceId?: string;
  title?: string | null;
  metadata?: Record<string, JsonValue>;
  expectsInitialAgent?: boolean;
  background?: boolean;
  callerWorkspaceId?: string;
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
}

export interface WorkspaceProvisioningService {
  runInImportWorkspace<T>(
    input: ImportWorkspaceInput,
    operation: (workspace: PersistedWorkspaceRecord) => Promise<T>,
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
  unarchiveWorkspaceAgents: (request: WorkspaceArchiveRestoreRequest) => Promise<void>;
  serverId?: string;
  workspaceRegistry: WorkspaceRegistry;
  projectRegistry: ProjectRegistry;
  workspaceGitService: Pick<WorkspaceGitService, "getCheckout" | "getSnapshot">;
  isDirectory: (path: string) => Promise<boolean>;
  logger: Logger;
  lifecycle?: PluginLifecycle;
  withDirectoryCheckout: ReturnType<typeof createDirectoryCheckout>;
  withCheckoutLock?: <T>(root: string, operation: () => Promise<T>) => Promise<T>;
}): WorkspaceProvisioningService {
  const { serverId, workspaceRegistry, projectRegistry, workspaceGitService, logger } = deps;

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
    operation: (workspace: PersistedWorkspaceRecord) => Promise<T>,
    options?: {
      resolveTitle?: (value: T) => Promise<string | null> | string | null;
    },
  ): Promise<ImportWorkspaceResult<T>> {
    // POSIX traverses a symlink before interpreting a following "..".
    const cwd =
      sep === "/" && input.cwd.split(sep).includes("..")
        ? await realpath(input.cwd)
        : resolve(input.cwd);
    const registration = await deps.withDirectoryCheckout(cwd, async (checkout) => {
      const placement = await registerImport();
      const { workspace, createdWorkspace, previousProject } = placement;
      const runImport = checkout.reserveImport(
        workspace.workspaceId,
        createdWorkspace
          ? () => rollbackFailedImportWorkspace(createdWorkspace, previousProject)
          : undefined,
      );
      return { workspace, createdWorkspace, runImport };
    });
    const value = await registration.runImport(() => operation(registration.workspace));

    // The imported agent already references this workspace. A missing title is recoverable.
    try {
      return {
        value,
        createdWorkspace: await seedCreatedImportWorkspaceTitle(
          registration.createdWorkspace,
          value,
          options?.resolveTitle,
        ),
      };
    } catch (error) {
      logger.warn(
        { err: error, workspaceId: registration.workspace.workspaceId },
        "Failed to set workspace title after provider import",
      );
      return { value, createdWorkspace: registration.createdWorkspace };
    }

    async function registerImport() {
      if (input.requestedWorkspaceId) {
        const workspace = await workspaceRegistry.get(input.requestedWorkspaceId);
        if (!workspace || workspace.archivedAt) {
          throw new Error(`Workspace not found: ${input.requestedWorkspaceId}`);
        }
        const project = workspace.projectId ? await projectRegistry.get(workspace.projectId) : null;
        if (workspace.projectId && (!project || project.archivedAt)) {
          throw new Error(`Project not found: ${workspace.projectId}`);
        }
        if (!(await createAsyncPathVariantResolver().matches(workspace.cwd, cwd))) {
          throw new Error(`Import cwd does not match workspace: ${workspace.workspaceId}`);
        }
        return {
          workspace,
          previousProject: null,
          createdWorkspace: null,
        };
      }

      // Only a workspace allocated by this import belongs to its rollback.
      const existing = await findWorkspaceForDirectory(cwd);
      if (existing && !input.newWorkspace) {
        return {
          workspace: await reopenDirectory(existing),
          createdWorkspace: null,
          previousProject: null,
        };
      }
      const projects = await projectRegistry.list();
      const workspace = input.newWorkspace
        ? await registerDirectory({
            normalizedCwd: cwd,
            projectId: existing?.projectId ?? undefined,
            context: { inheritWorktreeProject: true },
          })
        : await registerDirectory({ normalizedCwd: cwd });
      const previousProject =
        projects.find((project) => project.projectId === workspace.projectId) ?? null;
      return { workspace, createdWorkspace: workspace, previousProject };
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
    const { untrustedSource } = await resolveCheckoutUntrustedSource({
      checkoutRoot,
      knownMetadataUntrustedSource: baseMetadata?.untrustedSource,
      needsApprovalEvidence: false,
    });
    return {
      placementCheckout: input.checkout,
      baseBranch: baseMetadata?.baseRef ?? baseMetadata?.baseRefName ?? null,
      worktreeManagerPluginId: baseMetadata?.worktreeManagerPluginId ?? null,
      inheritedUntrustedSource: untrustedSource,
    };
  }

  async function buildDirectoryWorkspaceRecord(input: {
    normalizedCwd: string;
    defaults: Awaited<ReturnType<typeof resolveDirectoryWorkspaceDefaults>>;
    project: PersistedProjectRecord | null;
    managedScope: ReturnType<typeof resolveManagedWorkspaceScope>;
    title?: string | null;
    context?: CreateDirectoryWorkspaceContext;
  }): Promise<PersistedWorkspaceRecord> {
    const { normalizedCwd, defaults, project, managedScope, title, context } = input;
    const isManagedProjectless = project === null && managedScope !== null;
    const isExactManagedRoot = isManagedProjectless && managedScope.isExactManagedRoot;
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
    return deps.withDirectoryCheckout(normalizedCwd, () =>
      registerDirectory({ normalizedCwd, title, projectId, context }),
    );
  }

  async function registerDirectory({
    normalizedCwd,
    title,
    projectId,
    context,
  }: {
    normalizedCwd: string;
    title?: string | null;
    projectId?: string;
    context?: CreateDirectoryWorkspaceContext;
  }): Promise<PersistedWorkspaceRecord> {
    const managedScope = resolveManagedWorkspaceScope(normalizedCwd, deps.paseoHome);
    const checkout = await workspaceGitService.getCheckout(normalizedCwd);
    const isManagedProjectless = !projectId && managedScope !== null;
    const create = async () => {
      const defaults = await resolveDirectoryWorkspaceDefaults({
        normalizedCwd,
        checkout,
        isManagedProjectless,
      });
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
      const workspace = await buildDirectoryWorkspaceRecord({
        normalizedCwd,
        defaults,
        project,
        managedScope,
        title,
        context,
      });
      await workspaceRegistry.upsert(workspace, {
        expectsInitialAgent: context?.expectsInitialAgent,
      });
      emitWorkspaceCreated(workspace);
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
      emitWorkspaceCreated(workspace);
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
    if (!archived.projectId) return archived;
    const project = await projectRegistry.get(archived.projectId);
    return project && !project.archivedAt ? archived : null;
  }

  async function findOrCreateWorkspaceForDirectory(cwd: string): Promise<PersistedWorkspaceRecord> {
    const normalizedCwd = resolve(cwd);
    return deps.withDirectoryCheckout(normalizedCwd, async (checkout) => {
      const existing = await findWorkspaceForDirectory(normalizedCwd);
      if (!existing) return registerDirectory({ normalizedCwd });
      const opened = await reopenDirectory(existing);
      checkout.keepWorkspace(opened.workspaceId);
      return opened;
    });
  }

  function reopenDirectory(existing: PersistedWorkspaceRecord) {
    return existing.archivedAt
      ? ensureWorkspaceRecordUnarchived(existing)
      : refreshWorkspaceRecord(existing);
  }

  async function resolveOrCreateWorkspaceIdForCreateAgent(
    input: ResolveOrCreateWorkspaceIdInput,
  ): Promise<string> {
    if (input.createdWorktree) return input.createdWorktree.workspace.workspaceId;
    if (input.requestedWorkspaceId) return input.requestedWorkspaceId;
    const workspace = await createWorkspaceForDirectory(input.cwd, input.initialTitle, undefined, {
      expectsInitialAgent: true,
      background: input.background,
      callerWorkspaceId: input.callerWorkspaceId,
    });
    return workspace.workspaceId;
  }

  async function resolveCheckoutUntrustedSource({
    checkoutRoot,
    knownMetadataUntrustedSource,
    needsApprovalEvidence,
  }: {
    checkoutRoot: string;
    knownMetadataUntrustedSource?: UntrustedWorkspaceSource;
    needsApprovalEvidence: boolean;
  }): Promise<{ hasEvidence: boolean; untrustedSource: UntrustedWorkspaceSource | undefined }> {
    const metadataUntrustedSource =
      knownMetadataUntrustedSource ??
      (await readPaseoWorktreeMetadata(checkoutRoot).catch(() => null))?.untrustedSource;
    if (metadataUntrustedSource) {
      return { hasEvidence: true, untrustedSource: metadataUntrustedSource };
    }
    const resolver = createAsyncPathVariantResolver();
    const activeWorkspaces = await workspaceRegistry.listActive();
    // Only a previously blocked workspace needs evidence of approval from an unblocked sibling.
    const active = await resolver.filterMatching({
      items: needsApprovalEvidence
        ? activeWorkspaces
        : activeWorkspaces.filter((record) => record.untrustedSource),
      target: checkoutRoot,
      select: (candidate) => candidate.worktreeRoot ?? candidate.cwd,
    });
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
    const resolved = await resolveCheckoutUntrustedSource({
      checkoutRoot: workspace.worktreeRoot ?? workspace.cwd,
      needsApprovalEvidence: Boolean(workspace.untrustedSource),
    });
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
    archivedAt: string | null;
  }): Promise<PersistedWorkspaceRecord> {
    const { workspace, next, archivedAt } = input;
    const deferPublish = Boolean(
      archivedAt && workspaceRegistry.publishUpsert && (next || workspaceRegistry.deferBroadcast),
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
    if (archivedAt) {
      try {
        await deps.unarchiveWorkspaceAgents({
          workspaceId: workspace.workspaceId,
          archivedAt,
          allowLegacyFallback: Boolean(workspace.archivedAt),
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
    workspace: PersistedWorkspaceRecord,
    archivedAt = workspace.archivedAt,
  ): Promise<PersistedWorkspaceRecord> {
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
    return commitUnarchivedWorkspaceAndAgents({ workspace, next, archivedAt });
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
    runInImportWorkspace,
    findOrCreateWorkspaceForDirectory,
    resolveOrCreateWorkspaceIdForCreateAgent,
    createWorkspaceForDirectory,
    createWorkspaceForManagedDirectory,
    createWorkspaceForWorktree,
    findOrCreateProjectForDirectory,
    ensureWorkspaceRecordUnarchived,
  };
}
