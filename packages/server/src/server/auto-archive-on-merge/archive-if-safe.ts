import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import type { Logger } from "pino";

import {
  archiveByScope,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
  type KillTerminalsForWorkspaceDependencies,
  killTerminalsForWorkspace,
} from "../workspace-archive-service.js";
import {
  assertWorkspaceGitAvailable,
  type WorkspaceGitRuntimeSnapshot,
  type WorkspaceGitService,
} from "../workspace-git-service.js";
import { isPaseoOwnedWorktreeCwd } from "../../utils/worktree.js";
import type { WorkspaceArchiveContext } from "../workspace-registry.js";
import type { PluginWorktreeManagerRuntime } from "../plugins/runtime.js";

export interface AutoArchiveArchiveOptions {
  paseoHome: string;
  paseoWorktreesBaseRoot?: string;
  worktreeManagers?: Pick<PluginWorktreeManagerRuntime, "removeWorktree">;
  workspaceArchiveOperations?: ArchiveDependencies["workspaceArchiveOperations"];
  getWorkspace?: ArchiveDependencies["getWorkspace"];
  assertWorkspaceAutomationAllowed: ArchiveDependencies["assertWorkspaceAutomationAllowed"];
  isCheckoutUntrusted: ArchiveDependencies["isCheckoutUntrusted"];
  daemonConfigStore: { get(): { autoArchiveAfterMerge?: boolean } };
  workspaceGitService: Pick<
    WorkspaceGitService,
    "availability" | "getSnapshot" | "invalidateWorktrees"
  >;
  github: ArchiveDependencies["github"];
  agentManager: ArchiveDependencies["agentManager"];
  agentStorage: ArchiveDependencies["agentStorage"];
  terminalManager: KillTerminalsForWorkspaceDependencies["terminalManager"];
  findWorkspaceIdForCwd: (cwd: string) => Promise<string | null>;
  listActiveWorkspaces: () => Promise<ActiveWorkspaceRef[]>;
  getAutoArchivedChangeRequestUrl: (workspaceId: string) => Promise<string | null>;
  archiveWorkspaceRecord: (
    workspaceId: string,
    context?: WorkspaceArchiveContext,
    archivedAt?: string,
  ) => Promise<void>;
  markWorkspaceArchiving: (workspaceIds: Iterable<string>, archivingAt: string) => void;
  clearWorkspaceArchiving: (workspaceIds: Iterable<string>) => void;
  emitWorkspaceUpdatesForWorkspaceIds: (workspaceIds: Iterable<string>) => Promise<void>;
  lifecycle: Pick<PluginLifecycle, "before"> | null;
}

export interface ArchiveIfSafeDependencies {
  archiveByScope: typeof archiveByScope;
  isPaseoOwnedWorktreeCwd: typeof isPaseoOwnedWorktreeCwd;
  killTerminalsForWorkspace: typeof killTerminalsForWorkspace;
}

const defaultDependencies: ArchiveIfSafeDependencies = {
  archiveByScope,
  isPaseoOwnedWorktreeCwd,
  killTerminalsForWorkspace,
};

export async function archiveIfSafe(input: {
  workspaceId: string;
  snapshot: WorkspaceGitRuntimeSnapshot;
  options: AutoArchiveArchiveOptions;
  log: Logger;
  deps?: ArchiveIfSafeDependencies;
}): Promise<void> {
  const { workspaceId, snapshot, options, log } = input;
  const deps = input.deps ?? defaultDependencies;
  const cwd = snapshot.cwd;
  const pullRequest = snapshot.forge.pullRequest;

  if (
    !pullRequest?.isMerged ||
    !snapshot.git.headSha ||
    snapshot.git.headSha !== pullRequest.headSha ||
    snapshot.forge.error
  ) {
    return;
  }
  if (snapshot.git.isDirty !== false) {
    return;
  }
  if (
    (snapshot.git.aheadOfOrigin !== null && snapshot.git.aheadOfOrigin !== 0) ||
    (snapshot.git.behindOfOrigin !== null && snapshot.git.behindOfOrigin !== 0)
  ) {
    return;
  }

  assertWorkspaceGitAvailable(options.workspaceGitService);
  const ownership = await deps.isPaseoOwnedWorktreeCwd(cwd, {
    paseoHome: options.paseoHome,
    worktreesRoot: options.paseoWorktreesBaseRoot,
  });
  if (!ownership.allowed) {
    return;
  }

  try {
    const autoArchivedChangeRequestUrl = await options.getAutoArchivedChangeRequestUrl(workspaceId);
    if (autoArchivedChangeRequestUrl === pullRequest.url) {
      return;
    }

    await deps.archiveByScope(
      {
        lifecycle: options.lifecycle,
        paseoHome: options.paseoHome,
        paseoWorktreesBaseRoot: options.paseoWorktreesBaseRoot,
        worktreeManagers: options.worktreeManagers,
        workspaceArchiveOperations: options.workspaceArchiveOperations,
        github: options.github,
        workspaceGitService: options.workspaceGitService,
        agentManager: options.agentManager,
        agentStorage: options.agentStorage,
        findWorkspaceIdForCwd: options.findWorkspaceIdForCwd,
        getWorkspace: options.getWorkspace,
        assertWorkspaceAutomationAllowed: options.assertWorkspaceAutomationAllowed,
        isCheckoutUntrusted: options.isCheckoutUntrusted,
        listActiveWorkspaces: options.listActiveWorkspaces,
        archiveWorkspaceRecord: (workspaceIdToArchive, archivedAt) =>
          options.archiveWorkspaceRecord(
            workspaceIdToArchive,
            {
              autoArchivedChangeRequestUrl: pullRequest.url,
            },
            archivedAt,
          ),
        emitWorkspaceUpdatesForWorkspaceIds: options.emitWorkspaceUpdatesForWorkspaceIds,
        markWorkspaceArchiving: options.markWorkspaceArchiving,
        clearWorkspaceArchiving: options.clearWorkspaceArchiving,
        killTerminalsForWorkspace: (workspaceIdToKill) =>
          deps.killTerminalsForWorkspace(
            {
              terminalManager: options.terminalManager,
              sessionLogger: log,
            },
            workspaceIdToKill,
          ),
        sessionLogger: log,
      },
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "auto-archive-on-merge",
      },
    );
    log.info(
      { workspaceId, cwd, branch: pullRequest.headRefName, pullRequestUrl: pullRequest.url },
      "Auto-archived worktree after PR merge",
    );
  } catch (error) {
    log.warn({ err: error, cwd }, "Auto-archive after merge failed");
  }
}
