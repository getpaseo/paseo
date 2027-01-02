import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import type { Logger } from "pino";

import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { DaemonConfigStore } from "../daemon-config-store.js";
import {
  archiveByScope,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
  killTerminalsForWorkspace,
} from "../workspace-archive-service.js";
import type { WorkspaceArchive } from "../workspace-archive/index.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitServiceImpl,
} from "../workspace-git-service.js";
import type { ForgeService } from "../../services/forge-service.js";
import type { TerminalManager } from "../../terminal/terminal-manager.js";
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
  daemonConfigStore: DaemonConfigStore;
  workspaceGitService: WorkspaceGitServiceImpl;
  projectConfigStore: ArchiveDependencies["projectConfigStore"];
  github: ForgeService;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager: TerminalManager;
  findWorkspaceIdForCwd: (cwd: string) => Promise<string | null>;
  listActiveWorkspaces: () => Promise<ActiveWorkspaceRef[]>;
  isWorkspaceRetained?: (workspaceId: string) => Promise<boolean>;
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
  /** Centralized daemon WorkspaceArchive factory; when provided, skips re-assembling archive deps. */
  createWorkspaceArchive?: (overrides?: Partial<ArchiveDependencies>) => WorkspaceArchive;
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

    if (await options.isWorkspaceRetained?.(workspaceId)) return;

    const archiveRecordForMerge = (workspaceIdToArchive: string, archivedAt: string) =>
      options.archiveWorkspaceRecord(
        workspaceIdToArchive,
        {
          autoArchivedChangeRequestUrl: pullRequest.url,
        },
        archivedAt,
      );
    const result = options.createWorkspaceArchive
      ? await options
          .createWorkspaceArchive({
            archiveWorkspaceRecord: archiveRecordForMerge,
            sessionLogger: log,
          })
          .archive({
            scope: { kind: "workspace", workspaceId },
            requestId: "auto-archive-on-merge",
          })
      : await deps.archiveByScope(
          {
            lifecycle: options.lifecycle,
            paseoHome: options.paseoHome,
            paseoWorktreesBaseRoot: options.paseoWorktreesBaseRoot,
            worktreeManagers: options.worktreeManagers,
            workspaceArchiveOperations: options.workspaceArchiveOperations,
            github: options.github,
            workspaceGitService: options.workspaceGitService,
            projectConfigStore: options.projectConfigStore,
            agentManager: options.agentManager,
            agentStorage: options.agentStorage,
            findWorkspaceIdForCwd: options.findWorkspaceIdForCwd,
            getWorkspace: options.getWorkspace,
            assertWorkspaceAutomationAllowed: options.assertWorkspaceAutomationAllowed,
            isCheckoutUntrusted: options.isCheckoutUntrusted,
            listActiveWorkspaces: options.listActiveWorkspaces,
            archiveWorkspaceRecord: archiveRecordForMerge,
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
    if (result.status === "blocked") {
      log.info(
        {
          workspaceId,
          cwd,
          branch: pullRequest.headRefName,
          pullRequestUrl: pullRequest.url,
          warnings: result.warnings,
        },
        "Skipped auto-archive after PR merge because archive checks returned warnings",
      );
      return;
    }
    log.info(
      { workspaceId, cwd, branch: pullRequest.headRefName, pullRequestUrl: pullRequest.url },
      "Auto-archived worktree after PR merge",
    );
  } catch (error) {
    log.warn({ err: error, cwd }, "Auto-archive after merge failed");
  }
}
