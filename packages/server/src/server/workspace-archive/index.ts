import { resolve } from "node:path";

import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import { type AsyncPathVariantResolver, createAsyncPathVariantResolver } from "../../utils/path.js";
import { runWithGitCommandPriority } from "../../utils/run-git-command.js";
import {
  archiveWorkspaceContents,
  WorkspaceArchiveCanceledError,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
  type ArchiveScope,
} from "../workspace-archive-service.js";
import type { UntrustedWorkspaceSource } from "../workspace-automation-gate.js";
import {
  backingKeyForPath,
  createBackingFromDescriptor,
  isBackingUnreferenced,
  resolveBackingDescriptorByPath,
  resolveKnownWorkspaceBackingPath,
  resolveWorkspaceBackingDescriptor,
  type BackingDescriptor,
  type WorkspaceBacking,
  type WorkspaceBackingDisposeOptions,
  type WorkspaceBackingDisposeResult,
  type WorkspaceBackingPrepareDisposalOptions,
  type WorkspaceBackingPrepareDisposalResult,
} from "./internal/backing.js";
import {
  createBackingDisposalCheck,
  createRunningAgentsCheck,
  formatArchiveWarningsSummary,
  runArchiveChecks,
  type WorkspaceArchiveCheck,
  type WorkspaceArchiveCheckTarget,
} from "./internal/checks.js";

export type {
  WorkspaceArchiveCheck,
  WorkspaceArchiveCheckTarget,
  WorkspaceBacking,
  WorkspaceBackingDisposeOptions,
  WorkspaceBackingDisposeResult,
  WorkspaceBackingPrepareDisposalOptions,
  WorkspaceBackingPrepareDisposalResult,
};
export { formatArchiveWarningsSummary };

export interface WorkspaceArchiveInspectEntry {
  workspaceId: string;
  warnings: WorkspaceArchiveWarning[];
  error: string | null;
}

export interface ArchivedWorkspaceResult {
  status: "archived";
  archivedAt: string;
  archivedAgentIds: string[];
  archivedWorkspaceIds: string[];
  removedDirectory: boolean;
  // The path and reason when post-archive disposal failed.
  directoryLeftBehind?: { path: string; reason: string };
}

export interface BlockedWorkspaceArchiveResult {
  status: "blocked";
  warnings: WorkspaceArchiveWarning[];
}

export type WorkspaceArchiveRunResult = ArchivedWorkspaceResult | BlockedWorkspaceArchiveResult;

export interface WorkspaceArchiveRequest {
  scope: ArchiveScope;
  force?: boolean;
  requestId: string;
  actorAgentId?: string;
  // Aborting cancels the archive at its next checkpoint. Removing the backing directory is the
  // point of no return: once it starts the archive completes.
  signal?: AbortSignal;
  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once client floor >= v0.22.0.
  // Clients without workspace_archive_warnings skip built-in checks and rely on non-forced backing.dispose.
  skipBuiltInChecks?: boolean;
}

export interface WorkspaceArchiveOptions {
  /** Check sources beyond the built-in ones, such as plugin `workspace.archive.before` hooks. */
  extraChecks?: readonly WorkspaceArchiveCheck[];
}

export interface WorkspaceArchiveSetRequest {
  workspaces: ReadonlyArray<{ workspaceId: string; cwd: string }>;
  force?: boolean;
  requestId: string;
}

export interface WorkspaceArchiveLeftBehind {
  workspaceId: string;
  path: string;
  reason: string;
}

export type WorkspaceArchiveSetResult =
  | {
      status: "archived";
      archivedWorkspaceIds: string[];
    }
  | {
      status: "blocked";
      archivedWorkspaceIds: string[];
      blocked: Array<{ workspaceId: string; warnings: WorkspaceArchiveWarning[] }>;
    }
  | {
      status: "directory_left_behind";
      archivedWorkspaceIds: string[];
      leftBehind: WorkspaceArchiveLeftBehind;
    }
  | {
      status: "failed";
      archivedWorkspaceIds: string[];
      error: unknown;
    };

export interface WorkspaceArchive {
  inspect(
    workspaceIds: readonly string[],
    options?: { actorAgentId?: string; signal?: AbortSignal },
  ): Promise<WorkspaceArchiveInspectEntry[]>;
  archive(request: WorkspaceArchiveRequest): Promise<WorkspaceArchiveRunResult>;
  archiveSet(request: WorkspaceArchiveSetRequest): Promise<WorkspaceArchiveSetResult>;
}

export type WorkspaceArchiveFactory = (dependencies: ArchiveDependencies) => WorkspaceArchive;

interface ResolvedArchiveTarget {
  backing: WorkspaceBacking | null;
  teardownTargets: Array<{ workspaceId: string; cwd: string }>;
  checkoutWorkspaceIds: string[];
  setupWorkspaceIds: string[];
  workspaceIds: string[];
  activeWorkspaces: ActiveWorkspaceRef[];
}

export async function resolveWorkspaceBackingKey(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<string> {
  const knownPath = resolveKnownWorkspaceBackingPath(workspace, dependencies.paseoHome);
  if (knownPath !== null) {
    return backingKeyForPath(knownPath);
  }
  const descriptor = await resolveWorkspaceBackingDescriptor(workspace, dependencies);
  return backingKeyForPath(descriptor.path);
}

export async function resolveWorkspaceBackingDirectoryPath(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<string> {
  const knownPath = resolveKnownWorkspaceBackingPath(workspace, dependencies.paseoHome);
  if (knownPath !== null) {
    return knownPath;
  }
  return (await resolveWorkspaceBackingDescriptor(workspace, dependencies)).path;
}

function pathSegmentDepth(directoryPath: string): number {
  const normalized = resolve(directoryPath).replace(/[\\/]+$/g, "");
  return normalized.split(/[\\/]+/).filter(Boolean).length;
}

/** Archive deeper paths first so nested workspaces archive before any enclosing backing. */
export function orderWorkspacesDeepestPathFirst<T extends { cwd: string }>(
  workspaces: readonly T[],
): T[] {
  return [...workspaces].sort((left, right) => {
    const depthDiff = pathSegmentDepth(right.cwd) - pathSegmentDepth(left.cwd);
    if (depthDiff !== 0) {
      return depthDiff;
    }
    return resolve(right.cwd).length - resolve(left.cwd).length;
  });
}

export function createWorkspaceArchive(
  dependencies: ArchiveDependencies,
  options: WorkspaceArchiveOptions = {},
): WorkspaceArchive {
  const extraChecks = options.extraChecks ?? [];

  async function inspect(
    workspaceIds: readonly string[],
    inspectOptions?: { actorAgentId?: string; signal?: AbortSignal },
  ): Promise<WorkspaceArchiveInspectEntry[]> {
    const signal = inspectOptions?.signal ?? new AbortController().signal;
    const queuedRecoveryIds = new Set<string>();
    const waitForPendingRecovery = dependencies.workspaceArchiveOperations?.waitForPendingRecovery;
    if (waitForPendingRecovery) {
      const states = await Promise.all(
        workspaceIds.map(async (workspaceId) => ({
          workspaceId,
          state: await waitForPendingRecovery.call(
            dependencies.workspaceArchiveOperations,
            workspaceId,
          ),
        })),
      );
      for (const { workspaceId, state } of states) {
        if (state === "queued") {
          queuedRecoveryIds.add(workspaceId);
        }
      }
    }
    const activeWorkspaces = await dependencies.listActiveWorkspaces();
    const activeById = new Map(activeWorkspaces.map((w) => [w.workspaceId, w]));
    const inspectedSet = new Set(workspaceIds);
    const disposalCache = new Map<string, Promise<WorkspaceArchiveWarning[]>>();
    const checks: WorkspaceArchiveCheck[] = [
      createRunningAgentsCheck(dependencies.agentManager),
      createBackingDisposalCheck({ inspectDisposalCache: disposalCache }),
      ...extraChecks,
    ];

    return Promise.all(
      workspaceIds.map(async (workspaceId): Promise<WorkspaceArchiveInspectEntry> => {
        const persisted = await dependencies.getWorkspace?.(workspaceId);
        const activeRecord = activeById.get(workspaceId);
        if (!persisted && !activeRecord) {
          return {
            workspaceId,
            warnings: [],
            error: `Workspace not found: ${workspaceId}`,
          };
        }
        if (persisted?.archivedAt && !activeRecord && !queuedRecoveryIds.has(workspaceId)) {
          return {
            workspaceId,
            warnings: [],
            error: "Workspace is already archived",
          };
        }
        const record = activeRecord ?? persisted!;
        const descriptor = await resolveWorkspaceBackingDescriptor(record, dependencies);
        const { backing } = createBackingFromDescriptor(descriptor, dependencies);
        const willDispose =
          backing.ownedByPaseo &&
          (await isBackingUnreferenced(activeWorkspaces, backing.path, inspectedSet, dependencies));
        const warnings = await runArchiveChecks(
          checks,
          {
            workspaceIds: [workspaceId],
            backing,
            willDispose,
            actorAgentId: inspectOptions?.actorAgentId,
          },
          { signal },
        );
        return { workspaceId, warnings, error: null };
      }),
    );
  }

  async function archive(request: WorkspaceArchiveRequest): Promise<WorkspaceArchiveRunResult> {
    return runWithGitCommandPriority("high", () => archiveWithPriority(request));
  }

  async function archiveWithPriority(
    request: WorkspaceArchiveRequest,
  ): Promise<WorkspaceArchiveRunResult> {
    const archivedAt = new Date().toISOString();
    const signal = request.signal ?? new AbortController().signal;
    const checkpoint = () => {
      if (signal.aborted) {
        throw new WorkspaceArchiveCanceledError(archivedAt);
      }
    };

    checkpoint();

    const runArchive = async (): Promise<WorkspaceArchiveRunResult> => {
      checkpoint();
      const target = await resolveArchiveTarget(dependencies, request.scope);
      const targetWorkspaceIds = target.workspaceIds;

      // Run the safety check phase inside the lane and backing gate before any mutation.
      if (!request.force) {
        const willDispose =
          target.backing !== null &&
          target.backing.ownedByPaseo &&
          (await isBackingUnreferenced(
            target.activeWorkspaces,
            target.backing.path,
            new Set(targetWorkspaceIds),
            dependencies,
          ));
        const checks: WorkspaceArchiveCheck[] = [
          createRunningAgentsCheck(dependencies.agentManager),
          createBackingDisposalCheck(),
          ...extraChecks,
        ];
        const warnings = await runArchiveChecks(
          checks,
          {
            workspaceIds: targetWorkspaceIds,
            backing: target.backing,
            willDispose,
            actorAgentId: request.actorAgentId,
          },
          {
            signal,
            skipBuiltInChecks: request.skipBuiltInChecks,
          },
        );
        checkpoint();
        if (warnings.length > 0) {
          return { status: "blocked", warnings };
        }
      }

      await stopWorkspaceSetups(dependencies, target.setupWorkspaceIds, request.requestId);
      checkpoint();

      if (targetWorkspaceIds.length > 0) {
        dependencies.markWorkspaceArchiving(targetWorkspaceIds, archivedAt);
      }

      let removedDirectory = false;
      let directoryLeftBehind: { path: string; reason: string } | undefined;

      try {
        if (targetWorkspaceIds.length > 0) {
          await dependencies.emitWorkspaceUpdatesForWorkspaceIds(targetWorkspaceIds);
        }
        checkpoint();

        const { archivedAgents, archivedWorkspaceIds } = await archiveTargetRecords(
          dependencies,
          targetWorkspaceIds,
          {
            requestId: request.requestId,
            checkpoint,
            archivedAt,
            ...(request.actorAgentId ? { actorAgentId: request.actorAgentId } : {}),
          },
        );
        checkpoint();

        if (target.backing !== null) {
          const backing = target.backing;
          const removal = await disposeBackingAfterRecordArchive({
            backing,
            dependencies,
            teardownTargets: target.teardownTargets,
            checkoutWorkspaceIds: target.checkoutWorkspaceIds,
            archivedWorkspaceIds,
            requestId: request.requestId,
            force: request.force ?? false,
            signal,
            checkpoint,
          }).catch((error: unknown) => {
            if (archivedWorkspaceIds.length === 0 || error instanceof WorkspaceArchiveCanceledError)
              throw error;
            checkpoint();
            dependencies.sessionLogger?.warn(
              { err: error, requestId: request.requestId },
              "Could not finish checkout disposal after archive",
            );
            return {
              removedDirectory: false,
              directoryLeftBehind: {
                path: backing.path,
                reason: "Could not verify or remove the checkout after archiving.",
              },
            };
          });
          removedDirectory = removal.removedDirectory;
          directoryLeftBehind = removal.directoryLeftBehind;
        }

        return {
          status: "archived",
          archivedAt,
          archivedAgentIds: Array.from(archivedAgents),
          archivedWorkspaceIds,
          removedDirectory,
          ...(directoryLeftBehind ? { directoryLeftBehind } : {}),
        };
      } finally {
        if (targetWorkspaceIds.length > 0) {
          dependencies.clearWorkspaceArchiving(targetWorkspaceIds);
          await dependencies.emitWorkspaceUpdatesForWorkspaceIds(targetWorkspaceIds);
        }
      }
    };

    const backingKey = dependencies.workspaceArchiveOperations
      ? await resolveScopeBackingKey(dependencies, request.scope)
      : null;
    if (dependencies.workspaceArchiveOperations && backingKey) {
      if (dependencies.workspaceArchiveOperations.withBacking) {
        return dependencies.workspaceArchiveOperations.withBacking(backingKey, runArchive);
      }
      return dependencies.workspaceArchiveOperations.withCheckout(backingKey, runArchive);
    }
    return runArchive();
  }

  async function archiveOneInSet(
    workspaceId: string,
    force: boolean,
    requestId: string,
  ): Promise<
    | { kind: "archived"; result: ArchivedWorkspaceResult }
    | { kind: "blocked"; warnings: WorkspaceArchiveWarning[] }
    | { kind: "canceled" }
  > {
    const runArchive = (signal?: AbortSignal) =>
      archive({
        scope: { kind: "workspace", workspaceId },
        force,
        requestId: `${requestId}:${workspaceId}`,
        signal,
      });
    const laneArchive = dependencies.workspaceArchiveOperations?.archive;
    if (laneArchive) {
      return laneArchive.call(
        dependencies.workspaceArchiveOperations,
        workspaceId,
        runArchive,
        force,
      );
    }
    const result = await runArchive();
    if (result.status === "blocked") {
      return { kind: "blocked", warnings: result.warnings };
    }
    return { kind: "archived", result };
  }

  async function archiveSet(
    request: WorkspaceArchiveSetRequest,
  ): Promise<WorkspaceArchiveSetResult> {
    const force = request.force === true;
    const ordered = orderWorkspacesDeepestPathFirst(request.workspaces);
    const workspaceIds = ordered.map((workspace) => workspace.workspaceId);
    if (workspaceIds.length === 0) {
      return { status: "archived", archivedWorkspaceIds: [] };
    }

    if (!force) {
      const inspectEntries = await inspect(workspaceIds);
      // Per-workspace inspect `error` entries (already-archived / not-found races) carry no
      // warnings and are safely skipped by the archive loop below.
      const blocked = inspectEntries
        .filter((entry) => entry.warnings.length > 0)
        .map((entry) => ({ workspaceId: entry.workspaceId, warnings: entry.warnings }));
      if (blocked.length > 0) {
        return { status: "blocked", archivedWorkspaceIds: [], blocked };
      }
    }

    const archivedWorkspaceIds: string[] = [];
    dependencies.markWorkspaceArchiving(workspaceIds, new Date().toISOString());
    try {
      await dependencies.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds);
      for (const workspace of ordered) {
        const outcome = await archiveOneInSet(workspace.workspaceId, force, request.requestId);
        if (outcome.kind === "blocked") {
          return {
            status: "blocked",
            archivedWorkspaceIds,
            blocked: [{ workspaceId: workspace.workspaceId, warnings: outcome.warnings }],
          };
        }
        if (outcome.kind === "canceled") {
          return {
            status: "failed",
            archivedWorkspaceIds,
            error: new Error("Workspace archive was undone"),
          };
        }
        if (outcome.result.archivedWorkspaceIds.includes(workspace.workspaceId)) {
          archivedWorkspaceIds.push(workspace.workspaceId);
        } else {
          const latest = await dependencies.getWorkspace?.(workspace.workspaceId);
          if (latest && !latest.archivedAt) {
            return {
              status: "failed",
              archivedWorkspaceIds,
              error: new Error(`Failed to archive workspace ${workspace.workspaceId}`),
            };
          }
        }
        if (outcome.result.directoryLeftBehind) {
          return {
            status: "directory_left_behind",
            archivedWorkspaceIds,
            leftBehind: {
              workspaceId: workspace.workspaceId,
              path: outcome.result.directoryLeftBehind.path,
              reason: outcome.result.directoryLeftBehind.reason,
            },
          };
        }
      }
      return { status: "archived", archivedWorkspaceIds };
    } catch (error) {
      return { status: "failed", archivedWorkspaceIds, error };
    } finally {
      dependencies.clearWorkspaceArchiving(workspaceIds);
      await dependencies.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds);
    }
  }

  return { inspect, archive, archiveSet };
}

async function disposeBackingAfterRecordArchive(input: {
  backing: WorkspaceBacking;
  dependencies: ArchiveDependencies;
  teardownTargets: ReadonlyArray<{ workspaceId: string; cwd: string }>;
  checkoutWorkspaceIds: readonly string[];
  archivedWorkspaceIds: readonly string[];
  requestId: string;
  force: boolean;
  signal: AbortSignal;
  checkpoint: () => void;
}): Promise<{
  removedDirectory: boolean;
  directoryLeftBehind?: { path: string; reason: string };
}> {
  const { backing, dependencies, requestId, force, signal, checkpoint } = input;

  const archivedWorkspaceIdSet = new Set(input.archivedWorkspaceIds);
  const prepared = await backing.prepareDisposal({
    teardownTargets: input.teardownTargets.filter((item) =>
      archivedWorkspaceIdSet.has(item.workspaceId),
    ),
    checkoutWorkspaceIds: input.checkoutWorkspaceIds,
    requestId,
    checkpoint,
  });
  if (prepared.status === "failed") {
    return { removedDirectory: false, directoryLeftBehind: prepared.directoryLeftBehind };
  }
  if (!backing.ownedByPaseo) {
    return { removedDirectory: false };
  }

  const remainingActive = await dependencies.listActiveWorkspaces();
  const unreferenced = await isBackingUnreferenced(
    remainingActive,
    backing.path,
    archivedWorkspaceIdSet,
    dependencies,
  );
  if (!unreferenced) {
    return { removedDirectory: false };
  }

  // Last chance to keep the directory. Teardown commands already ran, so a cancel here restores
  // a workspace whose teardown hooks fired; that beats deleting what the user asked to keep.
  checkpoint();
  const disposal = await backing.dispose({ force, signal });
  if (disposal.status === "disposed") {
    return { removedDirectory: true };
  }
  return {
    removedDirectory: false,
    directoryLeftBehind: { path: backing.path, reason: disposal.reason },
  };
}

async function resolveScopeBackingKey(
  dependencies: ArchiveDependencies,
  scope: ArchiveScope,
): Promise<string | null> {
  if (scope.kind === "workspace") {
    const record =
      (await dependencies.getWorkspace?.(scope.workspaceId)) ??
      (await dependencies.listActiveWorkspaces()).find(
        (workspace) => workspace.workspaceId === scope.workspaceId,
      );
    if (!record) {
      return null;
    }
    return resolveWorkspaceBackingKey(record, dependencies);
  }
  const descriptor = await resolveBackingDescriptorByPath(scope.targetPath, dependencies);
  return backingKeyForPath(descriptor.path);
}

async function listActiveWorkspacesOnBacking({
  activeWorkspaces,
  backingPath,
  dependencies,
  resolver = createAsyncPathVariantResolver(),
}: {
  activeWorkspaces: readonly ActiveWorkspaceRef[];
  backingPath: string;
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">;
  resolver?: AsyncPathVariantResolver;
}): Promise<ActiveWorkspaceRef[]> {
  return resolver.filterMatching({
    items: activeWorkspaces,
    target: backingPath,
    select: async (workspace) => {
      const descriptor = await resolveWorkspaceBackingDescriptor(workspace, dependencies);
      return descriptor.path;
    },
  });
}

function firstUntrustedSource(
  primary: UntrustedWorkspaceSource | null,
  workspaces: readonly ActiveWorkspaceRef[],
): UntrustedWorkspaceSource | null {
  return (
    primary ??
    workspaces.find((workspace) => Boolean(workspace.untrustedSource))?.untrustedSource ??
    null
  );
}

function needsSiblingTrust(descriptor: BackingDescriptor) {
  return descriptor.isPaseoOwnedWorktree || descriptor.isPaseoOwnedDirectory;
}

async function resolveArchiveTarget(
  dependencies: ArchiveDependencies,
  scope: ArchiveScope,
): Promise<ResolvedArchiveTarget> {
  const activeWorkspaces = await dependencies.listActiveWorkspaces();

  if (scope.kind === "workspace") {
    const workspaceId = scope.workspaceId;
    const record =
      (await dependencies.getWorkspace?.(workspaceId)) ??
      activeWorkspaces.find((workspace) => workspace.workspaceId === workspaceId);
    if (!record) {
      dependencies.sessionLogger?.warn(
        { workspaceId },
        "Workspace not found for archive-by-scope; skipping",
      );
      return {
        backing: null,
        teardownTargets: [],
        checkoutWorkspaceIds: [],
        setupWorkspaceIds: [],
        workspaceIds: [],
        activeWorkspaces,
      };
    }
    const isArchived = "archivedAt" in record && Boolean(record.archivedAt);
    const descriptor = await resolveWorkspaceBackingDescriptor(record, dependencies);
    // External directories have no teardown or disposal that needs sibling trust.
    const activeOnCheckout = needsSiblingTrust(descriptor)
      ? await listActiveWorkspacesOnBacking({
          activeWorkspaces,
          backingPath: descriptor.path,
          dependencies,
        })
      : [];
    const checkoutWorkspaceIds = Array.from(
      new Set([
        ...(isArchived ? [] : [workspaceId]),
        ...activeOnCheckout.map((workspace) => workspace.workspaceId),
      ]),
    );
    const { backing } = createBackingFromDescriptor(
      {
        ...descriptor,
        untrustedSource: firstUntrustedSource(
          isArchived ? null : descriptor.untrustedSource,
          activeOnCheckout,
        ),
      },
      dependencies,
    );
    return {
      backing,
      teardownTargets: isArchived ? [] : [{ workspaceId, cwd: record.cwd }],
      checkoutWorkspaceIds,
      setupWorkspaceIds: [workspaceId],
      workspaceIds: isArchived ? [] : [workspaceId],
      activeWorkspaces,
    };
  }

  const descriptor = await resolveBackingDescriptorByPath(scope.targetPath, dependencies);
  const resolver = createAsyncPathVariantResolver();
  const targetWorkspaces = await listActiveWorkspacesOnBacking({
    activeWorkspaces,
    backingPath: descriptor.path,
    dependencies,
    resolver,
  });
  const recordedId = await dependencies.findWorkspaceIdForCwd(descriptor.path);
  const recorded = recordedId ? await dependencies.getWorkspace?.(recordedId) : null;
  const record =
    targetWorkspaces.find((workspace) => workspace.kind === "worktree") ??
    (recorded && (await resolver.matches(descriptor.path, recorded.worktreeRoot ?? recorded.cwd))
      ? recorded
      : null) ??
    targetWorkspaces[0];
  const resolvedDescriptor = record
    ? await resolveWorkspaceBackingDescriptor(record, dependencies)
    : descriptor;
  const { backing } = createBackingFromDescriptor(
    {
      ...resolvedDescriptor,
      untrustedSource: firstUntrustedSource(null, targetWorkspaces),
    },
    dependencies,
  );
  return {
    backing,
    teardownTargets: targetWorkspaces.map((workspace) => ({
      workspaceId: workspace.workspaceId,
      cwd: workspace.cwd,
    })),
    checkoutWorkspaceIds: targetWorkspaces.map((workspace) => workspace.workspaceId),
    setupWorkspaceIds: targetWorkspaces.map((workspace) => workspace.workspaceId),
    workspaceIds: targetWorkspaces.map((workspace) => workspace.workspaceId),
    activeWorkspaces,
  };
}

async function stopWorkspaceSetups(
  dependencies: ArchiveDependencies,
  workspaceIds: string[],
  requestId: string,
): Promise<void> {
  if (!dependencies.stopWorkspaceSetup) {
    return;
  }
  const results = await Promise.allSettled(
    workspaceIds.map((workspaceId) => dependencies.stopWorkspaceSetup!(workspaceId)),
  );
  for (const [index, result] of results.entries()) {
    if (result?.status === "rejected") {
      dependencies.sessionLogger?.warn(
        { err: result.reason, workspaceId: workspaceIds[index], requestId },
        "Failed to stop workspace setup during archive; continuing",
      );
    }
  }
}

async function archiveTargetRecords(
  dependencies: ArchiveDependencies,
  targetWorkspaceIds: string[],
  options: {
    requestId: string;
    checkpoint: () => void;
    archivedAt: string;
    actorAgentId?: string;
  },
): Promise<{ archivedAgents: Set<string>; archivedWorkspaceIds: string[] }> {
  const archivedAgents = new Set<string>();
  const archivedWorkspaceIds: string[] = [];

  const results = await Promise.allSettled(
    targetWorkspaceIds.map(async (workspaceId) => {
      const contents = await archiveWorkspaceContents(
        dependencies,
        workspaceId,
        options.archivedAt,
        options.actorAgentId ? { actorAgentId: options.actorAgentId } : undefined,
      );
      // Agents and terminals are down, the record is not: an abort here leaves the workspace
      // listed, and cancellation restores agents carrying this operation stamp.
      options.checkpoint();
      await dependencies.archiveWorkspaceRecord(workspaceId, options.archivedAt);
      return { workspaceId, agents: contents };
    }),
  );

  for (const result of results) {
    if (result.status === "fulfilled") {
      archivedWorkspaceIds.push(result.value.workspaceId);
      for (const agentId of result.value.agents) {
        archivedAgents.add(agentId);
      }
    } else if (result.reason instanceof WorkspaceArchiveCanceledError) {
      throw result.reason;
    } else {
      dependencies.sessionLogger?.warn(
        { err: result.reason, requestId: options.requestId },
        "archiveByScope workspace teardown failed; continuing",
      );
    }
  }

  return { archivedAgents, archivedWorkspaceIds };
}
