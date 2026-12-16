import { readdir, rm, rmdir } from "node:fs/promises";
import { resolve } from "node:path";

import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import {
  resolveManagedWorkspaceScopeAsync,
  resolveManagedWorkspacesRoot,
  resolveOwnedManagedWorkspaceRoot,
} from "../../../utils/managed-workspace.js";
import {
  createRealpathAwarePathMatcher,
  getRelativePathInsideRoot,
  isRealpathInsideRoot,
  normalizePathForIdentity,
} from "../../../utils/path.js";
import {
  deletePaseoWorktree,
  isPaseoOwnedWorktreeCwd,
  runWorktreeTeardownCommands,
  WorktreeTeardownError,
} from "../../../utils/worktree.js";
import {
  readPaseoWorktreeMetadata,
  setPaseoWorktreeUntrustedSource,
} from "../../../utils/worktree-metadata.js";
import { commandRunHook } from "../../command-run-hook.js";
import type { ActiveWorkspaceRef, ArchiveDependencies } from "../../workspace-archive-service.js";
import {
  WorkspaceAutomationBlockedError,
  type UntrustedWorkspaceSource,
} from "../../workspace-automation-gate.js";
import { inspectWorktreeUncommittedChanges } from "./worktree-inspection.js";

export type WorkspaceBackingDisposeResult =
  | { status: "disposed" }
  | { status: "retained"; reason: string };

export interface WorkspaceBackingPrepareDisposalOptions {
  teardownTargets: ReadonlyArray<{ workspaceId: string; cwd: string }>;
  checkoutWorkspaceIds: readonly string[];
  requestId: string;
  checkpoint: () => void;
}

export type WorkspaceBackingPrepareDisposalResult =
  | { status: "ready" }
  | { status: "failed"; directoryLeftBehind: { path: string; reason: string } };

export interface WorkspaceBackingDisposeOptions {
  force: boolean;
  signal: AbortSignal;
}

export interface WorkspaceBacking {
  /** Identity used to serialize archive and restore on the same backing. */
  readonly key: string;
  /** Filesystem path of the backing directory. */
  readonly path: string;
  /** Whether Paseo created this and may remove it on last reference. */
  readonly ownedByPaseo: boolean;
  /** What dispose would destroy right now. Empty means safe. Side-effect free. */
  inspectDisposal(options: { signal: AbortSignal }): Promise<WorkspaceArchiveWarning[]>;
  /** Runs after workspace records are archived, before disposal preparation. */
  onRecordsArchived(options: { requestId: string }): Promise<void>;
  /**
   * Prepares the backing for disposal (for example checkout teardown commands and ownership/trust
   * checks). Runs after records are archived and before deciding whether the backing is unreferenced.
   */
  prepareDisposal(
    options: WorkspaceBackingPrepareDisposalOptions,
  ): Promise<WorkspaceBackingPrepareDisposalResult>;
  /** Without force, refuses instead of destroying anything inspectDisposal would report. */
  dispose(options: WorkspaceBackingDisposeOptions): Promise<WorkspaceBackingDisposeResult>;
}

export interface BackingDescriptor {
  path: string;
  isPaseoOwnedWorktree: boolean;
  // True only for the exact `$PASEO_HOME/workspaces/<id>` directory of a Paseo-created
  // projectless workspace. Nested, outside, and symlinked paths never qualify.
  isPaseoOwnedDirectory: boolean;
  // True when the directory backs a worktree workspace (or a worktree-scope
  // archive), so a failed ownership proof means a Paseo worktree directory
  // is being left behind rather than a user's local checkout being ignored.
  expectsPaseoOwnership: boolean;
  // True only when this backing came from a workspace registry record
  // matched to this path (the record is itself an ownership proof, passed
  // through to deletePaseoWorktree). Disk-derived backings stay false:
  // they must prove ownership on disk.
  registryProven: boolean;
  mainRepoRoot: string | null;
  paseoWorktreesRoot: string | null;
  worktreeManagerPluginId: string | null;
  untrustedSource: UntrustedWorkspaceSource | null;
}

export interface ResolvedWorkspaceBacking {
  readonly backing: WorkspaceBacking;
  readonly descriptor: BackingDescriptor;
}

const UNPROVEN_OWNERSHIP_REASON =
  "no ownership proof (not under the Paseo worktrees root, no paseo/worktree.json marker, no registry record)";

async function refreshMainRepoSnapshot(
  mainRepoRoot: string | null,
  dependencies: Pick<ArchiveDependencies, "workspaceGitService" | "sessionLogger">,
  requestId: string,
): Promise<void> {
  if (!mainRepoRoot) {
    return;
  }
  try {
    await dependencies.workspaceGitService.getSnapshot(mainRepoRoot, {
      force: true,
      reason: "archive-worktree",
    });
  } catch (error) {
    dependencies.sessionLogger?.warn(
      { err: error, cwd: mainRepoRoot, requestId },
      "Failed to force-refresh workspace git snapshot after archiving",
    );
  }
}

class ExternalDirectoryBacking implements WorkspaceBacking {
  readonly key: string;
  readonly path: string;
  readonly ownedByPaseo = false;

  constructor(
    private readonly descriptor: BackingDescriptor,
    private readonly dependencies: Pick<
      ArchiveDependencies,
      "workspaceGitService" | "sessionLogger"
    >,
  ) {
    this.path = resolve(descriptor.path);
    this.key = normalizePathForIdentity(this.path);
  }

  async inspectDisposal(): Promise<WorkspaceArchiveWarning[]> {
    return [];
  }

  async onRecordsArchived(options: { requestId: string }): Promise<void> {
    await refreshMainRepoSnapshot(
      this.descriptor.mainRepoRoot,
      this.dependencies,
      options.requestId,
    );
  }

  async prepareDisposal(
    options: WorkspaceBackingPrepareDisposalOptions,
  ): Promise<WorkspaceBackingPrepareDisposalResult> {
    if (this.descriptor.expectsPaseoOwnership) {
      this.dependencies.sessionLogger?.warn(
        { targetPath: this.path, requestId: options.requestId },
        `Worktree directory left in place during archive: ${UNPROVEN_OWNERSHIP_REASON}`,
      );
      return {
        status: "failed",
        directoryLeftBehind: { path: this.path, reason: UNPROVEN_OWNERSHIP_REASON },
      };
    }
    return { status: "ready" };
  }

  async dispose(): Promise<WorkspaceBackingDisposeResult> {
    return { status: "retained", reason: "External directory is not owned by Paseo." };
  }
}

class ManagedDirectoryBacking implements WorkspaceBacking {
  readonly key: string;
  readonly path: string;
  readonly ownedByPaseo = true;

  constructor(
    path: string,
    private readonly dependencies: Pick<ArchiveDependencies, "paseoHome" | "sessionLogger">,
  ) {
    this.path = resolve(path);
    this.key = normalizePathForIdentity(this.path);
  }

  async inspectDisposal(): Promise<WorkspaceArchiveWarning[]> {
    let entries: number;
    try {
      entries = (await readdir(this.path)).length;
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        return [];
      }
      throw error;
    }
    if (entries === 0) {
      return [];
    }
    return [
      {
        code: "directory.not_empty",
        params: { entries },
        message:
          entries === 1
            ? "This workspace's folder contains 1 item that will be permanently deleted."
            : `This workspace's folder contains ${entries} items that will be permanently deleted.`,
      },
    ];
  }

  async onRecordsArchived(): Promise<void> {}

  async prepareDisposal(): Promise<WorkspaceBackingPrepareDisposalResult> {
    // Teardown commands and the untrusted marker belong to checkouts. A managed directory runs
    // nothing and gets no marker file, so an empty one stays empty and rmdir can remove it.
    return { status: "ready" };
  }

  async dispose(options: WorkspaceBackingDisposeOptions): Promise<WorkspaceBackingDisposeResult> {
    try {
      // Checked again here, not only when the backing was resolved: this is the call that deletes.
      if (!(await resolveOwnedManagedWorkspaceRoot(this.path, this.dependencies.paseoHome))) {
        return { status: "retained", reason: "Not a Paseo managed workspace directory." };
      }
      if (options.force) {
        await rm(this.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } else {
        // rmdir is the atomic emptiness check: it refuses if anything was written after inspect.
        await rmdir(this.path);
      }
      return { status: "disposed" };
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        return { status: "disposed" };
      }
      this.dependencies.sessionLogger?.warn(
        { err: error, targetPath: this.path },
        "Managed directory removal failed during archive; workspace already archived",
      );
      return {
        status: "retained",
        reason: describeManagedDisposalFailure(error),
      };
    }
  }
}

function describeManagedDisposalFailure(error: unknown): string {
  if (isErrnoException(error, "ENOTEMPTY") || isErrnoException(error, "EEXIST")) {
    return "The workspace folder is not empty.";
  }
  return error instanceof Error ? error.message : String(error);
}

function isErrnoException(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

class PaseoWorktreeBacking implements WorkspaceBacking {
  readonly key: string;
  readonly path: string;
  readonly ownedByPaseo = true;
  private untrustedBacking = false;

  constructor(
    private readonly descriptor: BackingDescriptor,
    private readonly dependencies: Pick<
      ArchiveDependencies,
      | "paseoHome"
      | "paseoWorktreesBaseRoot"
      | "worktreeManagers"
      | "workspaceGitService"
      | "projectConfigStore"
      | "github"
      | "sessionLogger"
      | "assertWorkspaceAutomationAllowed"
      | "isCheckoutUntrusted"
      | "lifecycle"
    >,
  ) {
    this.path = resolve(descriptor.path);
    this.key = normalizePathForIdentity(this.path);
  }

  async inspectDisposal(options: { signal: AbortSignal }): Promise<WorkspaceArchiveWarning[]> {
    return inspectWorktreeUncommittedChanges(this.path, { signal: options.signal });
  }

  async onRecordsArchived(options: { requestId: string }): Promise<void> {
    await refreshMainRepoSnapshot(
      this.descriptor.mainRepoRoot,
      this.dependencies,
      options.requestId,
    );
  }

  async prepareDisposal(
    options: WorkspaceBackingPrepareDisposalOptions,
  ): Promise<WorkspaceBackingPrepareDisposalResult> {
    const teardownPlan = await resolveCheckoutTeardownPlan(
      this.dependencies,
      this.descriptor,
      options.teardownTargets,
      options.checkoutWorkspaceIds,
    );
    this.untrustedBacking =
      teardownPlan.untrustedBacking ||
      Boolean(await this.dependencies.isCheckoutUntrusted(this.path));

    try {
      for (const teardownTarget of uniqueTeardownTargets(teardownPlan.allowedTargets)) {
        options.checkpoint();
        await runWorktreeTeardownCommands({
          worktreePath: this.path,
          teardownCwd: teardownTarget.cwd,
          projectConfigStore: this.dependencies.projectConfigStore,
          repoRootPath: this.descriptor.mainRepoRoot ?? undefined,
          prepareCommand: commandRunHook(this.dependencies.lifecycle, {
            workspaceId: teardownTarget.workspaceId,
            cwd: teardownTarget.cwd,
            purpose: "teardown",
          }),
        });
      }
    } catch (error) {
      if (error instanceof WorktreeTeardownError) {
        this.dependencies.sessionLogger?.warn(
          { err: error, targetPath: this.path, requestId: options.requestId },
          "Worktree teardown failed during archive; workspace already archived",
        );
        return {
          status: "failed",
          directoryLeftBehind: { path: this.path, reason: error.message },
        };
      }
      throw error;
    }
    return { status: "ready" };
  }

  async dispose(options: WorkspaceBackingDisposeOptions): Promise<WorkspaceBackingDisposeResult> {
    try {
      // Disposal runs past the final Undo checkpoint: do not forward the archive cancellation
      // signal into deletion so an Undo cannot release the backing gate while a plugin worktree
      // manager is still removing files on disk.
      await deletePaseoWorktree({
        cwd: this.descriptor.mainRepoRoot,
        worktreePath: this.path,
        teardownCwds: [],
        worktreesRoot: this.descriptor.paseoWorktreesRoot ?? undefined,
        paseoHome: this.dependencies.paseoHome,
        worktreesBaseRoot: this.dependencies.paseoWorktreesBaseRoot,
        registryProven: this.descriptor.registryProven,
        worktreeManagers: this.dependencies.worktreeManagers,
        worktreeManagerPluginId: this.descriptor.worktreeManagerPluginId,
        removeReason: "archive",
        force: options.force,
        untrusted: this.untrustedBacking,
      });
      this.dependencies.workspaceGitService.invalidateWorktrees();
      this.dependencies.github.invalidate({ cwd: this.path });
      return { status: "disposed" };
    } catch (error) {
      this.dependencies.sessionLogger?.warn(
        { err: error, targetPath: this.path },
        "Worktree disk removal failed during archive; workspace already archived",
      );
      return {
        status: "retained",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export function backingKeyForPath(targetPath: string): string {
  return normalizePathForIdentity(resolve(targetPath));
}

export function createBackingFromDescriptor(
  descriptor: BackingDescriptor,
  dependencies: Pick<
    ArchiveDependencies,
    | "paseoHome"
    | "paseoWorktreesBaseRoot"
    | "worktreeManagers"
    | "workspaceGitService"
    | "projectConfigStore"
    | "github"
    | "sessionLogger"
    | "assertWorkspaceAutomationAllowed"
    | "isCheckoutUntrusted"
    | "lifecycle"
  >,
): ResolvedWorkspaceBacking {
  if (descriptor.isPaseoOwnedWorktree) {
    return {
      backing: new PaseoWorktreeBacking(descriptor, dependencies),
      descriptor,
    };
  }
  if (descriptor.isPaseoOwnedDirectory) {
    return {
      backing: new ManagedDirectoryBacking(descriptor.path, dependencies),
      descriptor,
    };
  }
  return {
    backing: new ExternalDirectoryBacking(descriptor, dependencies),
    descriptor,
  };
}

function isLexicallyInsideManagedWorkspaces(cwd: string, paseoHome: string | undefined): boolean {
  if (!paseoHome) return false;
  const relative = getRelativePathInsideRoot(resolveManagedWorkspacesRoot(paseoHome), resolve(cwd));
  return Boolean(relative);
}

/**
 * Resolves a workspace's backing directory path synchronously from registry fields when
 * placement is already known, avoiding libuv filesystem I/O before entering checkout gates.
 */
export function resolveKnownWorkspaceBackingPath(
  workspace: ActiveWorkspaceRef,
  paseoHome: string | undefined,
): string | null {
  if (
    workspace.isPaseoOwnedDirectory ||
    isLexicallyInsideManagedWorkspaces(workspace.cwd, paseoHome)
  ) {
    return resolve(workspace.cwd);
  }
  if (workspace.isPaseoOwnedWorktree === false) {
    return resolve(workspace.worktreeRoot ?? workspace.cwd);
  }
  if (workspace.isPaseoOwnedWorktree && workspace.worktreeRoot && workspace.mainRepoRoot) {
    return resolve(workspace.worktreeRoot);
  }
  if (workspace.kind !== "worktree") {
    return resolve(workspace.cwd);
  }
  return null;
}

export async function resolveWorkspaceBackingDescriptor(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<BackingDescriptor> {
  const worktreeManagerPluginId = workspace.worktreeManagerPluginId ?? null;
  const untrustedSource = workspace.untrustedSource ?? null;
  if (workspace.isPaseoOwnedDirectory) {
    // Only a record Paseo created, sitting exactly on its managed root, is disposed. A record
    // that claims a managed directory without that proof, or only lives inside one, is kept.
    const managedRoot = await resolveOwnedManagedWorkspaceRoot(
      workspace.cwd,
      dependencies.paseoHome,
    );
    return {
      path: resolve(workspace.cwd),
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: managedRoot !== null,
      expectsPaseoOwnership: false,
      registryProven: false,
      mainRepoRoot: null,
      paseoWorktreesRoot: null,
      worktreeManagerPluginId: null,
      untrustedSource: null,
    };
  }
  if (isLexicallyInsideManagedWorkspaces(workspace.cwd, dependencies.paseoHome)) {
    return {
      path: resolve(workspace.cwd),
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: false,
      expectsPaseoOwnership: false,
      registryProven: false,
      mainRepoRoot: null,
      paseoWorktreesRoot: null,
      worktreeManagerPluginId: null,
      untrustedSource: null,
    };
  }
  if (workspace.isPaseoOwnedWorktree === false) {
    return {
      path: resolve(workspace.worktreeRoot ?? workspace.cwd),
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: false,
      expectsPaseoOwnership: false,
      registryProven: false,
      mainRepoRoot: workspace.mainRepoRoot ?? null,
      paseoWorktreesRoot: null,
      worktreeManagerPluginId,
      untrustedSource,
    };
  }
  if (workspace.isPaseoOwnedWorktree && workspace.worktreeRoot && workspace.mainRepoRoot) {
    return {
      path: resolve(workspace.worktreeRoot),
      isPaseoOwnedWorktree: true,
      isPaseoOwnedDirectory: false,
      expectsPaseoOwnership: true,
      registryProven: true,
      mainRepoRoot: workspace.mainRepoRoot,
      paseoWorktreesRoot: null,
      worktreeManagerPluginId,
      untrustedSource,
    };
  }
  if (workspace.kind !== "worktree") {
    return {
      path: resolve(workspace.cwd),
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: false,
      expectsPaseoOwnership: false,
      registryProven: false,
      mainRepoRoot: workspace.mainRepoRoot ?? null,
      paseoWorktreesRoot: null,
      worktreeManagerPluginId,
      untrustedSource,
    };
  }

  // COMPAT(archiveMissingWorkspacePlacement): worktree records created before v0.1.110
  // lack durable backing ownership; remove filesystem discovery after 2027-01-17.
  const backing = await resolveBackingDescriptorByPath(
    workspace.worktreeRoot ?? workspace.cwd,
    dependencies,
  );
  return {
    ...backing,
    mainRepoRoot: workspace.mainRepoRoot ?? backing.mainRepoRoot,
    worktreeManagerPluginId: worktreeManagerPluginId ?? backing.worktreeManagerPluginId,
    untrustedSource: untrustedSource ?? backing.untrustedSource,
  };
}

export async function resolveBackingDescriptorByPath(
  cwd: string,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<BackingDescriptor> {
  if (await resolveManagedWorkspaceScopeAsync(cwd, dependencies.paseoHome)) {
    // Resolved by path alone there is no record proving who created it: never disposed here.
    return {
      path: resolve(cwd),
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: false,
      expectsPaseoOwnership: false,
      registryProven: false,
      mainRepoRoot: null,
      paseoWorktreesRoot: null,
      worktreeManagerPluginId: null,
      untrustedSource: null,
    };
  }
  const options = {
    paseoHome: dependencies.paseoHome,
    worktreesRoot: dependencies.paseoWorktreesBaseRoot,
  };
  const ownership = await isPaseoOwnedWorktreeCwd(cwd, options);
  return {
    path: resolve(ownership.allowed && ownership.worktreePath ? ownership.worktreePath : cwd),
    isPaseoOwnedWorktree: ownership.allowed,
    isPaseoOwnedDirectory: false,
    expectsPaseoOwnership: true,
    registryProven: false,
    mainRepoRoot: ownership.repoRoot ?? null,
    paseoWorktreesRoot: ownership.worktreeRoot ?? null,
    worktreeManagerPluginId: null,
    untrustedSource: null,
  };
}

// Active workspaces on the same backing or nested inside it keep the backing alive: deleting an
// enclosing Paseo-owned worktree or managed directory would delete that nested workspace's files.
export async function isBackingUnreferenced(
  activeWorkspaces: readonly ActiveWorkspaceRef[],
  targetPath: string,
  excludedWorkspaceIds: ReadonlySet<string>,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<boolean> {
  const matchesTarget = createRealpathAwarePathMatcher(targetPath);
  for (const workspace of activeWorkspaces) {
    if (excludedWorkspaceIds.has(workspace.workspaceId)) {
      continue;
    }
    const descriptor = await resolveWorkspaceBackingDescriptor(workspace, dependencies);
    if (
      matchesTarget(descriptor.path) ||
      isRealpathInsideRoot(targetPath, descriptor.path) ||
      isRealpathInsideRoot(targetPath, workspace.cwd)
    ) {
      return false;
    }
  }
  return true;
}

async function resolveCheckoutTeardownPlan(
  dependencies: Pick<ArchiveDependencies, "assertWorkspaceAutomationAllowed">,
  descriptor: BackingDescriptor,
  teardownTargets: ReadonlyArray<{ workspaceId: string; cwd: string }>,
  checkoutWorkspaceIds: readonly string[],
): Promise<{
  allowedTargets: ReadonlyArray<{ workspaceId: string; cwd: string }>;
  untrustedBacking: boolean;
}> {
  const metadataUntrustedSource =
    (await readPaseoWorktreeMetadata(descriptor.path).catch(() => null))?.untrustedSource ?? null;
  const checkoutUntrusted = Boolean(descriptor.untrustedSource || metadataUntrustedSource);
  const teardownGate = checkoutUntrusted
    ? { allowed: [] as ReadonlyArray<{ workspaceId: string; cwd: string }>, blockedSource: null }
    : await filterAllowedTeardownTargets(dependencies, teardownTargets, checkoutWorkspaceIds);
  const untrustedSourceToPersist =
    teardownTargets.length === 0 || metadataUntrustedSource
      ? null
      : (descriptor.untrustedSource ?? teardownGate.blockedSource);
  if (untrustedSourceToPersist) {
    // Runs inside workspaceArchiveOperations.withBacking alongside Run setup approval,
    // so retained pre-upgrade checkouts keep their block without racing approval clears.
    await setPaseoWorktreeUntrustedSource(descriptor.path, untrustedSourceToPersist).catch(
      () => false,
    );
  }
  return {
    allowedTargets: teardownGate.allowed,
    untrustedBacking: checkoutUntrusted || teardownGate.allowed.length < teardownTargets.length,
  };
}

async function filterAllowedTeardownTargets(
  dependencies: Pick<ArchiveDependencies, "assertWorkspaceAutomationAllowed">,
  targets: ReadonlyArray<{ workspaceId: string; cwd: string }>,
  checkoutWorkspaceIds: readonly string[],
): Promise<{
  allowed: ReadonlyArray<{ workspaceId: string; cwd: string }>;
  blockedSource: UntrustedWorkspaceSource | null;
}> {
  if (targets.length === 0) {
    return { allowed: [], blockedSource: null };
  }
  if (typeof dependencies.assertWorkspaceAutomationAllowed !== "function") {
    return { allowed: [], blockedSource: null };
  }
  const workspaceIdsToCheck = Array.from(
    new Set([...targets.map((target) => target.workspaceId), ...checkoutWorkspaceIds]),
  );
  for (const workspaceId of workspaceIdsToCheck) {
    try {
      await dependencies.assertWorkspaceAutomationAllowed(workspaceId);
    } catch (error) {
      if (!(error instanceof WorkspaceAutomationBlockedError)) {
        throw error;
      }
      return { allowed: [], blockedSource: error.source };
    }
  }
  return { allowed: targets, blockedSource: null };
}

function uniqueTeardownTargets<T extends { cwd: string }>(targets: readonly T[]): T[] {
  const unique: T[] = [];
  for (const candidate of targets) {
    if (!unique.some((existing) => createRealpathAwarePathMatcher(existing.cwd)(candidate.cwd))) {
      unique.push(candidate);
    }
  }
  return unique;
}
