import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import { createRealpathAwarePathMatcher } from "../../utils/path.js";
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
  resolveWorkspaceBackingDescriptor,
  runBackingTeardownAndDisposal,
  type ResolvedWorkspaceBacking,
  type WorkspaceBacking,
  type WorkspaceBackingDisposeOptions,
  type WorkspaceBackingDisposeResult,
  type WorkspaceBackingRestoreInspection,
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
  WorkspaceBackingRestoreInspection,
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
  /** Additional check sources (e.g. plugin workspace.archive.before hooks in Phase 4). */
  extraChecks?: readonly WorkspaceArchiveCheck[];
}

export interface WorkspaceArchive {
  inspect(
    workspaceIds: readonly string[],
    options?: { actorAgentId?: string; signal?: AbortSignal },
  ): Promise<WorkspaceArchiveInspectEntry[]>;
  archive(request: WorkspaceArchiveRequest): Promise<WorkspaceArchiveRunResult>;
}

interface ResolvedArchiveTarget {
  resolvedBacking: ResolvedWorkspaceBacking | null;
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
  const descriptor = await resolveWorkspaceBackingDescriptor(workspace, dependencies);
  return backingKeyForPath(descriptor.path);
}

export async function resolveWorkspaceBackingDirectoryPath(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<string> {
  return (await resolveWorkspaceBackingDescriptor(workspace, dependencies)).path;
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
        if (persisted?.archivedAt && !activeRecord) {
          // An Undo may have queued a restore behind this workspace's archive. The archive runs
          // its checks after that restore, and reports `blocked` if anything would be lost.
          return { workspaceId, warnings: [], error: null };
        }
        const record = activeRecord ?? persisted!;
        const descriptor = await resolveWorkspaceBackingDescriptor(record, dependencies);
        const resolved = createBackingFromDescriptor(descriptor, dependencies);
        const willDispose =
          resolved.backing.ownedByPaseo &&
          (await isBackingUnreferenced(activeWorkspaces, descriptor, inspectedSet, dependencies));
        const warnings = await runArchiveChecks(
          checks,
          {
            workspaceIds: [workspaceId],
            backing: resolved.backing,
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
          target.resolvedBacking !== null &&
          target.resolvedBacking.backing.ownedByPaseo &&
          (await isBackingUnreferenced(
            target.activeWorkspaces,
            target.resolvedBacking.descriptor,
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
            backing: target.resolvedBacking?.backing ?? null,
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

        const mainRepoRoot = target.resolvedBacking?.descriptor.mainRepoRoot ?? null;
        if (mainRepoRoot) {
          try {
            await dependencies.workspaceGitService.getSnapshot(mainRepoRoot, {
              force: true,
              reason: "archive-worktree",
            });
          } catch (error) {
            dependencies.sessionLogger?.warn(
              { err: error, cwd: mainRepoRoot, requestId: request.requestId },
              "Failed to force-refresh workspace git snapshot after archiving",
            );
          }
        }

        if (target.resolvedBacking !== null) {
          const removal = await runBackingTeardownAndDisposal({
            dependencies,
            resolved: target.resolvedBacking,
            teardownTargets: target.teardownTargets,
            checkoutWorkspaceIds: target.checkoutWorkspaceIds,
            archivedWorkspaceIds,
            requestId: request.requestId,
            force: request.force ?? false,
            signal,
            checkpoint,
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

  return { inspect, archive };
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
    const descriptor = await resolveWorkspaceBackingDescriptor(record, dependencies);
    return createBackingFromDescriptor(descriptor, dependencies).backing.key;
  }
  const descriptor = await resolveBackingDescriptorByPath(scope.targetPath, dependencies);
  return createBackingFromDescriptor(descriptor, dependencies).backing.key;
}

async function listActiveWorkspacesOnBacking(
  activeWorkspaces: readonly ActiveWorkspaceRef[],
  backingPath: string,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<ActiveWorkspaceRef[]> {
  const matchesBackingDirectory = createRealpathAwarePathMatcher(backingPath);
  return (
    await Promise.all(
      activeWorkspaces.map(async (workspace) => {
        const descriptor = await resolveWorkspaceBackingDescriptor(workspace, dependencies);
        return matchesBackingDirectory(descriptor.path) ? workspace : null;
      }),
    )
  ).filter((workspace): workspace is ActiveWorkspaceRef => workspace !== null);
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
        resolvedBacking: null,
        teardownTargets: [],
        checkoutWorkspaceIds: [],
        setupWorkspaceIds: [],
        workspaceIds: [],
        activeWorkspaces,
      };
    }
    const isArchived = "archivedAt" in record && Boolean(record.archivedAt);
    const descriptor = await resolveWorkspaceBackingDescriptor(record, dependencies);
    const activeOnCheckout = await listActiveWorkspacesOnBacking(
      activeWorkspaces,
      descriptor.path,
      dependencies,
    );
    const checkoutWorkspaceIds = Array.from(
      new Set([
        ...(isArchived ? [] : [workspaceId]),
        ...activeOnCheckout.map((workspace) => workspace.workspaceId),
      ]),
    );
    const resolvedBacking = createBackingFromDescriptor(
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
      resolvedBacking,
      teardownTargets: isArchived ? [] : [{ workspaceId, cwd: record.cwd }],
      checkoutWorkspaceIds,
      setupWorkspaceIds: [workspaceId],
      workspaceIds: isArchived ? [] : [workspaceId],
      activeWorkspaces,
    };
  }

  const descriptor = await resolveBackingDescriptorByPath(scope.targetPath, dependencies);
  const matchesBackingDirectory = createRealpathAwarePathMatcher(descriptor.path);
  const targetWorkspaces = await listActiveWorkspacesOnBacking(
    activeWorkspaces,
    descriptor.path,
    dependencies,
  );
  const recordedId = await dependencies.findWorkspaceIdForCwd(descriptor.path);
  const recorded = recordedId ? await dependencies.getWorkspace?.(recordedId) : null;
  const record =
    targetWorkspaces.find((workspace) => workspace.kind === "worktree") ??
    (recorded && matchesBackingDirectory(recorded.worktreeRoot ?? recorded.cwd)
      ? recorded
      : null) ??
    targetWorkspaces[0];
  const resolvedDescriptor = record
    ? await resolveWorkspaceBackingDescriptor(record, dependencies)
    : descriptor;
  const resolvedBacking = createBackingFromDescriptor(
    {
      ...resolvedDescriptor,
      untrustedSource: firstUntrustedSource(null, targetWorkspaces),
    },
    dependencies,
  );
  return {
    resolvedBacking,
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
