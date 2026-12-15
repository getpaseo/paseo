import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";

import type { ForgeService } from "../services/forge-service.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import { createRealpathAwarePathMatcher } from "../utils/path.js";
import { readWorktreeHeadReference } from "../utils/worktree.js";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent/agent-storage.js";
import type { PluginLifecycle } from "./plugins/lifecycle/index.js";
import type { PluginWorktreeManagerRuntime } from "./plugins/runtime.js";
import type { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import {
  createWorkspaceArchive,
  resolveWorkspaceBackingDirectoryPath,
} from "./workspace-archive/index.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";
import type {
  PersistedWorkspaceRecord,
  WorkspaceArchiveContext,
  WorkspaceRegistry,
} from "./workspace-registry.js";

export type ActiveWorkspaceRef = Pick<
  PersistedWorkspaceRecord,
  "workspaceId" | "cwd" | "kind" | "worktreeRoot" | "isPaseoOwnedWorktree" | "mainRepoRoot"
> & {
  isPaseoOwnedDirectory?: boolean;
  worktreeManagerPluginId?: string | null;
  untrustedSource?: PersistedWorkspaceRecord["untrustedSource"];
};

export interface ArchiveDependencies {
  paseoHome?: string;
  // Base directory that may hold worktrees across repositories.
  paseoWorktreesBaseRoot?: string;
  worktreeManagers?: Pick<PluginWorktreeManagerRuntime, "removeWorktree">;
  workspaceArchiveOperations?: Pick<WorkspaceArchiveOperations, "withCheckout"> &
    Partial<Pick<WorkspaceArchiveOperations, "withBacking">>;
  github: ForgeService;
  workspaceGitService: Pick<WorkspaceGitService, "getSnapshot" | "invalidateWorktrees">;
  agentManager: Pick<AgentManager, "listAgents" | "getAgent" | "archiveAgent" | "archiveSnapshot">;
  agentStorage: Pick<AgentStorage, "listByWorkspace">;
  // Resolves the worktree at a path to its workspaceId for archive-by-path. The
  // path uniquely identifies a worktree workspace; this is a directory lookup for
  // the archive target, not status/ownership.
  findWorkspaceIdForCwd: (cwd: string) => Promise<string | null>;
  getWorkspace?: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  // Active (non-archived) workspaces, used to decide whether the workspace being
  // archived is the last reference to its backing directory, and to break a
  // same-cwd tie in favor of the worktree-kind record when archiving by path.
  listActiveWorkspaces: () => Promise<ActiveWorkspaceRef[]>;
  archiveWorkspaceRecord: (workspaceId: string, archivedAt: string) => Promise<void>;
  emitWorkspaceUpdatesForWorkspaceIds: (workspaceIds: Iterable<string>) => Promise<void>;
  markWorkspaceArchiving: (workspaceIds: Iterable<string>, archivingAt: string) => void;
  clearWorkspaceArchiving: (workspaceIds: Iterable<string>) => void;
  killTerminalsForWorkspace: (workspaceId: string) => Promise<void>;
  stopWorkspaceSetup?: (workspaceId: string) => Promise<void>;
  assertWorkspaceAutomationAllowed: (workspaceId: string) => Promise<void>;
  isCheckoutUntrusted: (checkoutPath: string) => Promise<boolean>;
  sessionLogger?: Logger;
  /** Plugins' lifecycle, for `command.run.before` on teardown commands. */
  lifecycle: Pick<PluginLifecycle, "before"> | null;
}

export interface KillTerminalsForWorkspaceDependencies {
  detachTerminalStream?: (terminalId: string, options: { emitExit: boolean }) => void;
  sessionLogger: Logger;
  terminalManager: TerminalManager | null;
}

export type ArchiveScope =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "worktree"; targetPath: string };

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

export type ArchiveResult = ArchivedWorkspaceResult | BlockedWorkspaceArchiveResult;

export interface ArchiveByScopeRequest {
  scope: ArchiveScope;
  force?: boolean;
  requestId: string;
  actorAgentId?: string;
  // Aborting cancels the archive at its next checkpoint. Removing the backing directory is the
  // point of no return: once it starts the archive completes.
  signal?: AbortSignal;
  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once client floor >= v0.22.0.
  skipBuiltInChecks?: boolean;
}

// Cancellation carries the operation stamp even before the workspace record is archived.
export class WorkspaceArchiveCanceledError extends Error {
  constructor(public readonly archivedAt: string) {
    super("Workspace archive was canceled");
    this.name = "WorkspaceArchiveCanceledError";
  }
}

export async function requireActiveWorkspaceForArchive(
  dependencies: Pick<ArchiveDependencies, "listActiveWorkspaces">,
  workspaceId: string,
): Promise<ActiveWorkspaceRef> {
  const workspace = (await dependencies.listActiveWorkspaces()).find(
    (candidate) => candidate.workspaceId === workspaceId,
  );
  if (!workspace) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }
  return workspace;
}

export async function resolveWorkspaceIdAtPath(
  dependencies: Pick<ArchiveDependencies, "findWorkspaceIdForCwd" | "listActiveWorkspaces">,
  targetPath: string,
): Promise<string | null> {
  const matchesTarget = createRealpathAwarePathMatcher(targetPath);
  const activeWorkspaces = await dependencies.listActiveWorkspaces();
  const exactMatches = activeWorkspaces.filter((workspace) => matchesTarget(workspace.cwd));
  const worktreeMatch = exactMatches.find((workspace) => workspace.kind === "worktree");
  if (worktreeMatch) {
    return worktreeMatch.workspaceId;
  }
  return dependencies.findWorkspaceIdForCwd(targetPath);
}

export async function resolveWorkspaceBackingPath(
  workspace: ActiveWorkspaceRef,
  dependencies: Pick<ArchiveDependencies, "paseoHome" | "paseoWorktreesBaseRoot">,
): Promise<string> {
  return resolveWorkspaceBackingDirectoryPath(workspace, dependencies);
}

// Resolves the in-scope record set, runs safety checks before mutating anything,
// tears each down (agents + terminals + record), then disposes the backing iff
// it is Paseo-owned AND no active workspace still references it.
export async function archiveByScope(
  dependencies: ArchiveDependencies,
  request: ArchiveByScopeRequest,
): Promise<ArchiveResult> {
  return createWorkspaceArchive(dependencies).archive(request);
}

export type ArchiveWorkspaceContentsDependencies = Pick<
  ArchiveDependencies,
  "agentManager" | "agentStorage" | "killTerminalsForWorkspace" | "sessionLogger"
>;

// Tears down everything OWNED by a single workspace record: its live agents,
// its persisted-but-not-running agent snapshots, and its terminals. Scoped by
// workspaceId so a sibling workspace sharing the same directory is untouched.
// Returns the set of archived agent ids.
export async function archiveWorkspaceContents(
  dependencies: ArchiveWorkspaceContentsDependencies,
  workspaceId: string,
  archivedAt = new Date().toISOString(),
  options?: { actorAgentId?: string },
): Promise<Set<string>> {
  const archivedAgents = new Set<string>();

  const liveAgents = dependencies.agentManager
    .listAgents({ includeInternal: true })
    .filter((agent) => agent.workspaceId === workspaceId);
  for (const agent of liveAgents) {
    archivedAgents.add(agent.id);
  }

  let storedRecords: StoredAgentRecord[] = [];
  try {
    storedRecords = await dependencies.agentStorage.listByWorkspace(workspaceId);
  } catch (error) {
    dependencies.sessionLogger?.warn(
      { err: error, workspaceId },
      "Failed to list stored agents during workspace archive; continuing",
    );
  }
  const matchingStoredRecords = storedRecords;
  for (const record of matchingStoredRecords) {
    archivedAgents.add(record.id);
  }

  const agentIdsToArchive = [
    ...new Set([
      ...liveAgents.map((agent) => agent.id),
      ...matchingStoredRecords.filter((record) => !record.archivedAt).map((record) => record.id),
    ]),
  ];
  const [agentResults, [terminalResult]] = await Promise.all([
    Promise.allSettled(
      agentIdsToArchive.map((agentId) => {
        const archiveOptions = options?.actorAgentId
          ? { actorAgentId: options.actorAgentId }
          : undefined;
        if (dependencies.agentManager.getAgent(agentId)) {
          return archiveOptions
            ? dependencies.agentManager.archiveAgent(agentId, archivedAt, archiveOptions)
            : dependencies.agentManager.archiveAgent(agentId, archivedAt);
        }
        return archiveOptions
          ? dependencies.agentManager.archiveSnapshot(agentId, archivedAt, archiveOptions)
          : dependencies.agentManager.archiveSnapshot(agentId, archivedAt);
      }),
    ),
    Promise.allSettled([dependencies.killTerminalsForWorkspace(workspaceId)]),
  ]);

  for (const [index, result] of agentResults.entries()) {
    const agentId = agentIdsToArchive[index]!;
    if (result.status === "rejected") {
      dependencies.sessionLogger?.warn(
        { err: result.reason, workspaceId, agentId },
        "Workspace archive teardown step failed; continuing",
      );
    }
  }
  if (terminalResult?.status === "rejected") {
    dependencies.sessionLogger?.warn(
      { err: terminalResult.reason, workspaceId },
      "Workspace archive teardown step failed; continuing",
    );
  }

  return archivedAgents;
}

export async function killTerminalsForWorkspace(
  dependencies: KillTerminalsForWorkspaceDependencies,
  workspaceId: string,
): Promise<void> {
  const terminalManager = dependencies.terminalManager;
  if (!terminalManager) {
    return;
  }

  const terminalIds: string[] = [];
  const terminalLists = await Promise.all(
    terminalManager.listDirectories().map(async (terminalCwd) => {
      try {
        return await terminalManager.getTerminals(terminalCwd, { workspaceId });
      } catch (error) {
        dependencies.sessionLogger.warn(
          { err: error, cwd: terminalCwd },
          "Failed to enumerate workspace terminals during archive",
        );
        return [];
      }
    }),
  );
  for (const terminals of terminalLists) {
    for (const terminal of terminals) {
      if (terminal.workspaceId === workspaceId) {
        terminalIds.push(terminal.id);
      }
    }
  }

  if (terminalIds.length === 0) {
    return;
  }

  await Promise.allSettled(
    terminalIds.map(async (terminalId) => {
      try {
        dependencies.detachTerminalStream?.(terminalId, { emitExit: true });
        await terminalManager.killTerminalAndWait(terminalId, {
          gracefulTimeoutMs: 2000,
          forceTimeoutMs: 1500,
        });
      } catch (error) {
        dependencies.sessionLogger.warn(
          { err: error, terminalId },
          "Terminal kill escalation failed during archive; proceeding anyway",
        );
      }
    }),
  );
}

// Archiving the last workspace of a project leaves the project record active.
// The user removes the project explicitly, so we never archive the parent here.
export async function archivePersistedWorkspaceRecord(input: {
  workspaceId: string;
  workspaceRegistry: Pick<WorkspaceRegistry, "get" | "archive">;
  archivedAt?: string;
  context?: WorkspaceArchiveContext;
}): Promise<PersistedWorkspaceRecord | null> {
  const existingWorkspace = await input.workspaceRegistry.get(input.workspaceId);
  if (!existingWorkspace) {
    return null;
  }

  if (existingWorkspace.archivedAt) {
    return existingWorkspace;
  }

  const archivedAt = input.archivedAt ?? new Date().toISOString();
  let head: string | null = null;
  if (existingWorkspace.kind === "worktree") {
    const cwd = existingWorkspace.worktreeRoot ?? existingWorkspace.cwd;
    head = await readWorktreeHeadReference(cwd);
  }
  await input.workspaceRegistry.archive(input.workspaceId, archivedAt, {
    ...input.context,
    ...(head ? { head } : {}),
  });

  return existingWorkspace;
}

export interface WorkspaceArchiveRestoreRequest {
  workspaceId: string;
  archivedAt: string;
  allowLegacyFallback?: boolean;
}

interface UnarchiveWorkspaceAgentsInput extends WorkspaceArchiveRestoreRequest {
  agentStorage: Pick<AgentStorage, "listByWorkspace">;
  unarchiveAgent: (agentId: string) => Promise<unknown>;
  sessionLogger?: Logger;
}

export async function unarchiveWorkspaceAgents(
  input: UnarchiveWorkspaceAgentsInput,
): Promise<void> {
  const { workspaceId, archivedAt, allowLegacyFallback = true } = input;
  const records = await input.agentStorage.listByWorkspace(workspaceId);
  const exact = records.filter((record) => record.archivedAt === archivedAt);
  // COMPAT(workspaceArchiveStamp): added in v0.15.3; remove after 2027-05-09 once old workspace archives no longer need restoration.
  const matching =
    exact.length > 0 || !allowLegacyFallback
      ? exact
      : records.filter((record) => {
          if (!record.archivedAt) return false;
          const age = Date.parse(archivedAt) - Date.parse(record.archivedAt);
          return age >= 0 && age <= 60_000;
        });
  const results = await Promise.allSettled(
    matching.map((record) => input.unarchiveAgent(record.id)),
  );
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      input.sessionLogger?.warn(
        { err: result.reason, workspaceId, agentId: matching[index]!.id },
        "Failed to unarchive workspace agent",
      );
    }
  }
}
