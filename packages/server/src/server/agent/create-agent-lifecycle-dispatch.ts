import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import type { CreatePaseoWorktreeInput } from "../paseo-worktree-service.js";
import { randomUUID } from "node:crypto";
import type pino from "pino";

import type { ForgeService } from "../../services/forge-service.js";
import { isPaseoOwnedWorktreeCwd } from "../../utils/worktree.js";
import {
  archiveByScope,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
} from "../workspace-archive-service.js";
import type {
  CreatePaseoWorktreeWorkflowFn,
  CreatePaseoWorktreeWorkflowResult,
} from "../worktree-session.js";
import type { WorkspaceGitService } from "../workspace-git-service.js";
import type {
  FirstAgentContext,
  CreateAgentWorktreeTarget,
  SessionOutboundMessage,
} from "../messages.js";
import type { AgentManager, AgentSubscriber, SubscribeOptions } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { PluginWorktreeManagerRuntime } from "../plugins/runtime.js";

interface CreateAgentLifecycleDispatchDependencies {
  paseoHome: string;
  worktreesRoot?: string;
  worktreeManagers?: Pick<PluginWorktreeManagerRuntime, "removeWorktree">;
  workspaceArchiveOperations?: ArchiveDependencies["workspaceArchiveOperations"];
  getWorkspace?: ArchiveDependencies["getWorkspace"];
  assertWorkspaceAutomationAllowed: ArchiveDependencies["assertWorkspaceAutomationAllowed"];
  isCheckoutUntrusted: ArchiveDependencies["isCheckoutUntrusted"];
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  github: ForgeService;
  workspaceGitService: WorkspaceGitService;
  createPaseoWorktreeWorkflow: CreatePaseoWorktreeWorkflowFn;
  archiveAgentForClose: (agentId: string) => Promise<unknown>;
  findWorkspaceIdForCwd: (cwd: string) => Promise<string | null>;
  listActiveWorkspaces: () => Promise<ActiveWorkspaceRef[]>;
  archiveWorkspaceRecord: (workspaceId: string) => Promise<void>;
  emit: (message: SessionOutboundMessage) => void;
  emitAgentRemove: (agentId: string) => Promise<void>;
  emitWorkspaceUpdatesForWorkspaceIds: (workspaceIds: Iterable<string>) => Promise<void>;
  markWorkspaceArchiving: (workspaceIds: Iterable<string>, archivingAt: string) => void;
  clearWorkspaceArchiving: (workspaceIds: Iterable<string>) => void;
  killTerminalsForWorkspace: (workspaceId: string) => Promise<void>;
  logger: pino.Logger;
  lifecycle: Pick<PluginLifecycle, "before"> | null;
}

export interface LifecycleRegistration {
  cancel(): Promise<void>;
}

interface AgentLifecycleEvents {
  subscribe(callback: AgentSubscriber, options?: SubscribeOptions): () => void;
}

const inactiveRegistration: LifecycleRegistration = { cancel: async () => undefined };

type AutoArchiveTarget =
  | { kind: "agent-only" }
  | { kind: "created-worktree"; result: CreatePaseoWorktreeWorkflowResult };

export class CreateAgentLifecycleDispatch {
  private readonly autoArchiveAgentIds = new Set<string>();

  constructor(private readonly dependencies: CreateAgentLifecycleDispatchDependencies) {}

  async createWorktreeForRequest(input: {
    cwd: string;
    target: CreateAgentWorktreeTarget | undefined;
    firstAgentContext: FirstAgentContext;
    background?: boolean;
    callerWorkspaceId?: string;
  }): Promise<CreatePaseoWorktreeWorkflowResult | null> {
    const target = input.target;
    if (!target) return null;
    const placement: CreatePaseoWorktreeInput = { cwd: input.cwd };
    switch (target.mode) {
      case "branch-off":
        placement.action = "branch-off";
        placement.worktreeSlug = target.newBranch;
        placement.refName = target.base;
        break;
      case "checkout-branch":
        placement.action = "checkout";
        placement.refName = target.branch;
        break;
      case "checkout-pr":
        placement.githubPrNumber = target.prNumber;
        break;
    }
    return this.dependencies.createPaseoWorktreeWorkflow({
      ...placement,
      background: input.background,
      callerWorkspaceId: input.callerWorkspaceId,
      firstAgentContext: input.firstAgentContext,
      paseoHome: this.dependencies.paseoHome,
      worktreesRoot: this.dependencies.worktreesRoot,
    });
  }

  registerAutoArchiveIfRequested(input: {
    autoArchive: boolean | undefined;
    agentId: string;
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
  }): LifecycleRegistration {
    if (input.autoArchive !== true) {
      return inactiveRegistration;
    }

    return this.registerAutoArchiveOnTerminalState(
      input.agentId,
      toAutoArchiveTarget(input.createdWorktree),
    );
  }

  async cleanupCreatedWorktreeAfterFailedAgentCreate(input: {
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
    createdAgentId: string | null;
  }): Promise<void> {
    const { createdWorktree, createdAgentId } = input;
    if (!createdWorktree || createdAgentId) {
      return;
    }

    await this.archiveAutoCreatedWorktree({
      agentId: null,
      createdWorktree,
    }).catch((archiveError) => {
      this.dependencies.logger.warn(
        {
          err: archiveError,
          worktreePath: createdWorktree.worktree.worktreePath,
        },
        "Failed to clean up worktree after create_agent_request failed",
      );
    });
  }

  private registerAutoArchiveOnTerminalState(
    agentId: string,
    target: AutoArchiveTarget,
  ): LifecycleRegistration {
    return registerAgentAutoArchive({
      agentManager: this.dependencies.agentManager,
      agentId,
      archive: () => this.autoArchiveAgentOnce(agentId, target),
    });
  }

  private async autoArchiveAgentOnce(agentId: string, target: AutoArchiveTarget): Promise<void> {
    if (this.autoArchiveAgentIds.has(agentId)) {
      return;
    }
    this.autoArchiveAgentIds.add(agentId);

    try {
      if (target.kind === "created-worktree") {
        await this.archiveAutoCreatedWorktree({
          agentId,
          createdWorktree: target.result,
        });
        return;
      }

      await this.dependencies.archiveAgentForClose(agentId);
    } catch (error) {
      this.dependencies.logger.warn({ err: error, agentId }, "Failed to auto-archive agent");
    }
  }

  private async archiveAutoCreatedWorktree(options: {
    agentId: string | null;
    createdWorktree: CreatePaseoWorktreeWorkflowResult;
  }): Promise<void> {
    const { createdWorktree } = options;
    const worktreePath = createdWorktree.worktree.worktreePath;
    const ownership = await isPaseoOwnedWorktreeCwd(worktreePath, {
      paseoHome: this.dependencies.paseoHome,
      worktreesRoot: this.dependencies.worktreesRoot,
    });
    if (!ownership.allowed) {
      throw new Error("Auto-created worktree is not a Paseo-owned worktree");
    }

    const result = await archiveByScope(
      {
        lifecycle: this.dependencies.lifecycle,
        paseoHome: this.dependencies.paseoHome,
        paseoWorktreesBaseRoot: this.dependencies.worktreesRoot,
        worktreeManagers: this.dependencies.worktreeManagers,
        workspaceArchiveOperations: this.dependencies.workspaceArchiveOperations,
        github: this.dependencies.github,
        workspaceGitService: this.dependencies.workspaceGitService,
        agentManager: this.dependencies.agentManager,
        agentStorage: this.dependencies.agentStorage,
        findWorkspaceIdForCwd: this.dependencies.findWorkspaceIdForCwd,
        getWorkspace: this.dependencies.getWorkspace,
        assertWorkspaceAutomationAllowed: this.dependencies.assertWorkspaceAutomationAllowed,
        isCheckoutUntrusted: this.dependencies.isCheckoutUntrusted,
        listActiveWorkspaces: this.dependencies.listActiveWorkspaces,
        archiveWorkspaceRecord: this.dependencies.archiveWorkspaceRecord,
        emitWorkspaceUpdatesForWorkspaceIds: this.dependencies.emitWorkspaceUpdatesForWorkspaceIds,
        markWorkspaceArchiving: this.dependencies.markWorkspaceArchiving,
        clearWorkspaceArchiving: this.dependencies.clearWorkspaceArchiving,
        killTerminalsForWorkspace: this.dependencies.killTerminalsForWorkspace,
        sessionLogger: this.dependencies.logger,
      },
      {
        scope: { kind: "workspace", workspaceId: createdWorktree.workspace.workspaceId },
        ...(options.agentId ? { actorAgentId: options.agentId } : {}),
        requestId: randomUUID(),
      },
    );
    if (result.status === "blocked") {
      this.dependencies.logger.warn(
        {
          workspaceId: createdWorktree.workspace.workspaceId,
          agentId: options.agentId,
          warnings: result.warnings,
        },
        "Skipped auto-archiving worktree because archive checks returned warnings",
      );
      return;
    }

    if (options.agentId) {
      await this.dependencies.emitAgentRemove(options.agentId);
    }
  }
}

export function registerAgentAutoArchive(input: {
  agentManager: AgentLifecycleEvents;
  agentId: string;
  archive: () => Promise<unknown>;
}): LifecycleRegistration {
  let unsubscribe: (() => void) | null = null;
  let archiveTask: Promise<unknown> | null = null;
  const release = () => {
    if (!unsubscribe) return;
    const subscribed = unsubscribe;
    unsubscribe = null;
    subscribed();
  };
  const registration: LifecycleRegistration = {
    async cancel() {
      release();
      await archiveTask;
    },
  };
  unsubscribe = input.agentManager.subscribe(
    (event) => {
      if (event.type !== "agent_stream") return;
      if (
        event.event.type !== "turn_completed" &&
        event.event.type !== "turn_failed" &&
        event.event.type !== "turn_canceled"
      ) {
        return;
      }
      release();
      archiveTask = input.archive();
    },
    { agentId: input.agentId, replayState: false },
  );
  return registration;
}

function toAutoArchiveTarget(
  createdWorktree: CreatePaseoWorktreeWorkflowResult | null,
): AutoArchiveTarget {
  return createdWorktree
    ? { kind: "created-worktree", result: createdWorktree }
    : { kind: "agent-only" };
}
