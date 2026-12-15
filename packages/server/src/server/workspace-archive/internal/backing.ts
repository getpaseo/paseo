import { access, readdir, rm, rmdir } from "node:fs/promises";
import { resolve } from "node:path";

import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import {
  recreateManagedWorkspaceRoot,
  resolveManagedWorkspaceScopeAsync,
  resolveOwnedManagedWorkspaceRoot,
} from "../../../utils/managed-workspace.js";
import {
  createRealpathAwarePathMatcher,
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

export type WorkspaceBackingRestoreInspection =
  | { status: "present" }
  | { status: "restorable"; action: string }
  | { status: "unavailable"; reason: string; message: string };

export interface WorkspaceBackingDisposeOptions {
  force: boolean;
  signal: AbortSignal;
  untrusted: boolean;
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
  /** Without force, refuses instead of destroying anything inspectDisposal would report. */
  dispose(options: WorkspaceBackingDisposeOptions): Promise<WorkspaceBackingDisposeResult>;
  inspectRestore(): Promise<WorkspaceBackingRestoreInspection>;
  restore(options: { signal: AbortSignal }): Promise<void>;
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

async function isDirectoryPresent(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

class ExternalDirectoryBacking implements WorkspaceBacking {
  readonly key: string;
  readonly path: string;
  readonly ownedByPaseo = false;

  constructor(path: string) {
    this.path = resolve(path);
    this.key = normalizePathForIdentity(this.path);
  }

  async inspectDisposal(): Promise<WorkspaceArchiveWarning[]> {
    return [];
  }

  async dispose(): Promise<WorkspaceBackingDisposeResult> {
    return { status: "retained", reason: "External directory is not owned by Paseo." };
  }

  async inspectRestore(): Promise<WorkspaceBackingRestoreInspection> {
    if (await isDirectoryPresent(this.path)) {
      return { status: "present" };
    }
    return {
      status: "unavailable",
      reason: "workspace_directory_missing",
      message: "The archived workspace directory no longer exists and cannot be recreated.",
    };
  }

  async restore(): Promise<void> {
    throw new Error("External workspace directories cannot be recreated.");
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

  async inspectRestore(): Promise<WorkspaceBackingRestoreInspection> {
    if (await isDirectoryPresent(this.path)) {
      return { status: "present" };
    }
    return { status: "restorable", action: "recreate_directory" };
  }

  async restore(): Promise<void> {
    await recreateManagedWorkspaceRoot(this.path, this.dependencies.paseoHome);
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

  constructor(
    private readonly descriptor: BackingDescriptor,
    private readonly dependencies: Pick<
      ArchiveDependencies,
      | "paseoHome"
      | "paseoWorktreesBaseRoot"
      | "worktreeManagers"
      | "workspaceGitService"
      | "github"
      | "sessionLogger"
    >,
  ) {
    this.path = resolve(descriptor.path);
    this.key = normalizePathForIdentity(this.path);
  }

  async inspectDisposal(options: { signal: AbortSignal }): Promise<WorkspaceArchiveWarning[]> {
    return inspectWorktreeUncommittedChanges(this.path, { signal: options.signal });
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
        untrusted: options.untrusted,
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

  async inspectRestore(): Promise<WorkspaceBackingRestoreInspection> {
    if (await isDirectoryPresent(this.path)) {
      return { status: "present" };
    }
    if (
      !this.descriptor.mainRepoRoot ||
      !(await isDirectoryPresent(this.descriptor.mainRepoRoot))
    ) {
      return {
        status: "unavailable",
        reason: "project_directory_missing",
        message: "The source repository needed to unarchive this workspace no longer exists.",
      };
    }
    return { status: "restorable", action: "restore" };
  }

  async restore(): Promise<void> {
    throw new Error("Worktree restore is coordinated through WorkspaceRecoveryService.");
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
    | "github"
    | "sessionLogger"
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
    backing: new ExternalDirectoryBacking(descriptor.path),
    descriptor,
  };
}

export async function resolveWorkspaceBackingDescriptor(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<BackingDescriptor> {
  const worktreeManagerPluginId = workspace.worktreeManagerPluginId ?? null;
  const untrustedSource = workspace.untrustedSource ?? null;
  const insideManagedWorkspaces = await resolveManagedWorkspaceScopeAsync(
    workspace.cwd,
    dependencies.paseoHome,
  );
  if (workspace.isPaseoOwnedDirectory || insideManagedWorkspaces) {
    // Only a record Paseo created, sitting exactly on its managed root, is disposed. A record
    // that claims a managed directory without that proof, or only lives inside one, is kept.
    const managedRoot = await resolveOwnedManagedWorkspaceRoot(
      workspace.cwd,
      dependencies.paseoHome,
    );
    return {
      path: resolve(workspace.cwd),
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: workspace.isPaseoOwnedDirectory === true && managedRoot !== null,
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

// Active workspaces on the same backing keep it alive. A worktree manager can place
// a checkout anywhere, so also protect nested workspaces when either checkout is manager-owned.
// A Paseo-owned directory also stays while any active workspace lives inside it: deleting it
// would delete that workspace's files.
export async function isBackingUnreferenced(
  activeWorkspaces: readonly ActiveWorkspaceRef[],
  target: BackingDescriptor,
  excludedWorkspaceIds: ReadonlySet<string>,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<boolean> {
  const targetPath = target.path;
  const matchesTarget = createRealpathAwarePathMatcher(targetPath);
  for (const workspace of activeWorkspaces) {
    if (excludedWorkspaceIds.has(workspace.workspaceId)) {
      continue;
    }
    const descriptor = await resolveWorkspaceBackingDescriptor(workspace, dependencies);
    if (matchesTarget(descriptor.path)) {
      return false;
    }
    if (
      (target.isPaseoOwnedDirectory ||
        target.worktreeManagerPluginId ||
        descriptor.worktreeManagerPluginId) &&
      (isRealpathInsideRoot(targetPath, descriptor.path) ||
        isRealpathInsideRoot(targetPath, workspace.cwd))
    ) {
      return false;
    }
  }
  return true;
}

export async function runBackingTeardownAndDisposal(input: {
  dependencies: ArchiveDependencies;
  resolved: ResolvedWorkspaceBacking;
  teardownTargets: Array<{ workspaceId: string; cwd: string }>;
  checkoutWorkspaceIds: string[];
  archivedWorkspaceIds: string[];
  requestId: string;
  force: boolean;
  signal: AbortSignal;
  checkpoint: () => void;
}): Promise<{
  removedDirectory: boolean;
  directoryLeftBehind?: { path: string; reason: string };
}> {
  const { dependencies, resolved, requestId, force, signal, checkpoint } = input;
  const { backing, descriptor } = resolved;

  if (!backing.ownedByPaseo) {
    if (descriptor.expectsPaseoOwnership) {
      dependencies.sessionLogger?.warn(
        { targetPath: backing.path, requestId },
        `Worktree directory left in place during archive: ${UNPROVEN_OWNERSHIP_REASON}`,
      );
      return {
        removedDirectory: false,
        directoryLeftBehind: { path: backing.path, reason: UNPROVEN_OWNERSHIP_REASON },
      };
    }
    return { removedDirectory: false };
  }

  const archivedWorkspaceIdSet = new Set(input.archivedWorkspaceIds);
  let untrustedBacking = false;
  if (descriptor.isPaseoOwnedWorktree) {
    // Teardown commands and the untrusted marker belong to checkouts. A managed directory runs
    // nothing and gets no marker file, so an empty one stays empty and rmdir can remove it.
    const teardown = await runCheckoutTeardown({
      dependencies,
      resolved,
      teardownTargets: input.teardownTargets.filter((target) =>
        archivedWorkspaceIdSet.has(target.workspaceId),
      ),
      checkoutWorkspaceIds: input.checkoutWorkspaceIds,
      requestId,
      checkpoint,
    });
    if (teardown.status === "failed") {
      return { removedDirectory: false, directoryLeftBehind: teardown.directoryLeftBehind };
    }
    untrustedBacking = teardown.untrustedBacking;
  }

  const remainingActive = await dependencies.listActiveWorkspaces();
  const unreferenced = await isBackingUnreferenced(
    remainingActive,
    descriptor,
    archivedWorkspaceIdSet,
    dependencies,
  );
  if (!unreferenced) {
    return { removedDirectory: false };
  }

  // Last chance to keep the directory. Teardown commands already ran, so a cancel here restores
  // a workspace whose teardown hooks fired; that beats deleting what the user asked to keep.
  checkpoint();
  const disposal = await backing.dispose({
    force,
    signal,
    untrusted: untrustedBacking,
  });
  if (disposal.status === "disposed") {
    return { removedDirectory: true };
  }
  return {
    removedDirectory: false,
    directoryLeftBehind: {
      path: backing.path,
      reason: disposal.reason,
    },
  };
}

async function runCheckoutTeardown(input: {
  dependencies: ArchiveDependencies;
  resolved: ResolvedWorkspaceBacking;
  teardownTargets: Array<{ workspaceId: string; cwd: string }>;
  checkoutWorkspaceIds: string[];
  requestId: string;
  checkpoint: () => void;
}): Promise<
  | { status: "completed"; untrustedBacking: boolean }
  | { status: "failed"; directoryLeftBehind: { path: string; reason: string } }
> {
  const { dependencies, resolved, requestId, checkpoint } = input;
  const { backing, descriptor } = resolved;
  const teardownPlan = await resolveCheckoutTeardownPlan(
    dependencies,
    descriptor,
    input.teardownTargets,
    input.checkoutWorkspaceIds,
  );
  const untrustedBacking =
    teardownPlan.untrustedBacking || Boolean(await dependencies.isCheckoutUntrusted(backing.path));

  try {
    for (const teardownTarget of uniqueTeardownTargets(teardownPlan.allowedTargets)) {
      checkpoint();
      await runWorktreeTeardownCommands({
        worktreePath: backing.path,
        teardownCwd: teardownTarget.cwd,
        repoRootPath: descriptor.mainRepoRoot ?? undefined,
        prepareCommand: commandRunHook(dependencies.lifecycle, {
          workspaceId: teardownTarget.workspaceId,
          cwd: teardownTarget.cwd,
          purpose: "teardown",
        }),
      });
    }
  } catch (error) {
    if (error instanceof WorktreeTeardownError) {
      dependencies.sessionLogger?.warn(
        { err: error, targetPath: backing.path, requestId },
        "Worktree teardown failed during archive; workspace already archived",
      );
      return {
        status: "failed",
        directoryLeftBehind: { path: backing.path, reason: error.message },
      };
    }
    throw error;
  }
  return { status: "completed", untrustedBacking };
}

async function resolveCheckoutTeardownPlan(
  dependencies: ArchiveDependencies,
  descriptor: BackingDescriptor,
  teardownTargets: Array<{ workspaceId: string; cwd: string }>,
  checkoutWorkspaceIds: string[],
): Promise<{
  allowedTargets: Array<{ workspaceId: string; cwd: string }>;
  untrustedBacking: boolean;
}> {
  const metadataUntrustedSource =
    (await readPaseoWorktreeMetadata(descriptor.path).catch(() => null))?.untrustedSource ?? null;
  const checkoutUntrusted = Boolean(descriptor.untrustedSource || metadataUntrustedSource);
  const teardownGate = checkoutUntrusted
    ? { allowed: [] as Array<{ workspaceId: string; cwd: string }>, blockedSource: null }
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
  dependencies: ArchiveDependencies,
  targets: Array<{ workspaceId: string; cwd: string }>,
  checkoutWorkspaceIds: string[],
): Promise<{
  allowed: Array<{ workspaceId: string; cwd: string }>;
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

function uniqueTeardownTargets<T extends { cwd: string }>(targets: T[]): T[] {
  const unique: T[] = [];
  for (const candidate of targets) {
    if (!unique.some((existing) => createRealpathAwarePathMatcher(existing.cwd)(candidate.cwd))) {
      unique.push(candidate);
    }
  }
  return unique;
}
