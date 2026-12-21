import type {
  AgentSnapshotPayload,
  AgentStreamEventPayload,
  CreateAgentWorktreeTarget,
  HubExecutionControlAction,
} from "@getpaseo/protocol/messages";
import type { ProviderOptions, ToolPolicy } from "@getpaseo/protocol/agent-types";

import type { AgentManager, AgentManagerEvent, ManagedAgent } from "../agent/agent-manager.js";
import type { McpServerConfig } from "../agent/agent-sdk-types.js";
import type { AgentStorage, StoredAgentRecord } from "../agent/agent-storage.js";
import type { BoundCreateAgentCommand } from "../agent/create-agent/create.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../worktree-session.js";
import type { AgentProjector } from "../agent/agent-projections.js";
import { serializeAgentSnapshot, serializeAgentStreamEvent } from "../messages.js";
import { daemonExecutionKey, type DaemonAgentOwner } from "../agent/agent-owner.js";
import { preapprovedMcpTools } from "../agent/tool-policy.js";

export interface HubExecutionAgentCreateInput {
  executionId: string;
  provider: string;
  cwd: string;
  prompt: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  providerOptions?: ProviderOptions;
  toolPolicy?: ToolPolicy;
  env?: Record<string, string>;
  mcpServers?: Record<string, McpServerConfig>;
  worktree?: CreateAgentWorktreeTarget;
}

export interface HubExecutionControlInput {
  requestId: string;
  executionId: string;
  action: HubExecutionControlAction;
}

export interface OwnedAgentSnapshot {
  executionId: string;
  agent: AgentSnapshotPayload;
}

export type OwnedAgentEvent =
  | { type: "update"; executionId: string; agent: AgentSnapshotPayload }
  | {
      type: "stream";
      executionId: string;
      agentId: string;
      event: AgentStreamEventPayload;
    };

interface DaemonExecutionsOptions {
  daemonId: string;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentProjector: AgentProjector;
  createAgent: BoundCreateAgentCommand;
  interruptAgent: (agentId: string) => Promise<unknown>;
  archiveWorkspace: (
    workspaceId: string,
    requestId: string,
    options?: { actorAgentId?: string },
  ) => Promise<unknown>;
  cleanupFailedCreate?: (input: {
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
    createdAgentId: string | null;
  }) => Promise<void>;
}

export interface HubExecutionAgents {
  create(input: HubExecutionAgentCreateInput): Promise<OwnedAgentSnapshot>;
  control(input: HubExecutionControlInput): Promise<void>;
  subscribe(listener: (event: OwnedAgentEvent) => void): () => void;
  invalidateAuthority(): Promise<void>;
}

export class DaemonExecutions implements HubExecutionAgents {
  private readonly daemonId: string;
  private readonly agentManager: AgentManager;
  private readonly agentStorage: AgentStorage;
  private readonly agentProjector: AgentProjector;
  private readonly createAgentCommand: BoundCreateAgentCommand;
  private readonly pendingCreates = new Map<string, Promise<OwnedAgentSnapshot>>();
  private readonly pendingControlActions = new Map<string, Promise<void>>();
  private readonly controlTails = new Map<string, Promise<void>>();
  private authorityGeneration = 0;
  private authorityActive = true;
  private readonly cleanupFailedCreate: NonNullable<DaemonExecutionsOptions["cleanupFailedCreate"]>;

  constructor(private readonly options: DaemonExecutionsOptions) {
    this.daemonId = options.daemonId;
    this.agentManager = options.agentManager;
    this.agentStorage = options.agentStorage;
    this.agentProjector = options.agentProjector;
    this.createAgentCommand = options.createAgent;
    this.cleanupFailedCreate = options.cleanupFailedCreate ?? (async () => undefined);
  }

  create(input: HubExecutionAgentCreateInput): Promise<OwnedAgentSnapshot> {
    if (!this.authorityActive) {
      return Promise.reject(new Error("Hub relationship authority is no longer active"));
    }
    const owner = this.owner(input.executionId);
    const key = daemonExecutionKey(owner);
    const pending = this.pendingCreates.get(key);
    if (pending) {
      return pending;
    }

    const authorityGeneration = this.authorityGeneration;
    const create = this.createOrResolve(owner, input, authorityGeneration).finally(() => {
      if (this.pendingCreates.get(key) === create) {
        this.pendingCreates.delete(key);
      }
    });
    this.pendingCreates.set(key, create);
    return create;
  }

  control(input: HubExecutionControlInput): Promise<void> {
    if (!this.authorityActive) {
      return Promise.reject(new Error("Hub relationship authority is no longer active"));
    }
    const owner = this.owner(input.executionId);
    const executionKey = daemonExecutionKey(owner);
    const actionKey = `${executionKey}\0${input.action}`;
    const pending = this.pendingControlActions.get(actionKey);
    if (pending) return pending;

    const previous =
      this.controlTails.get(executionKey) ??
      this.pendingCreates.get(executionKey)?.then(() => undefined) ??
      Promise.resolve();
    const authorityGeneration = this.authorityGeneration;
    const control = previous
      .catch(() => undefined)
      .then(() => this.controlOwnedExecution(owner, input, authorityGeneration));
    this.pendingControlActions.set(actionKey, control);
    this.controlTails.set(executionKey, control);
    const release = () => {
      if (this.pendingControlActions.get(actionKey) === control) {
        this.pendingControlActions.delete(actionKey);
      }
      if (this.controlTails.get(executionKey) === control) {
        this.controlTails.delete(executionKey);
      }
    };
    void control.then(release, release);
    return control;
  }

  async invalidateAuthority(): Promise<void> {
    this.authorityActive = false;
    this.authorityGeneration++;
    await Promise.allSettled([
      ...this.pendingCreates.values(),
      ...this.pendingControlActions.values(),
    ]);
  }

  subscribe(listener: (event: OwnedAgentEvent) => void): () => void {
    return this.agentManager.subscribe(
      (event) => {
        const owned = this.projectEvent(event);
        if (owned) {
          listener(owned);
        }
      },
      { replayState: true },
    );
  }

  private async createOrResolve(
    owner: DaemonAgentOwner,
    input: HubExecutionAgentCreateInput,
    authorityGeneration: number,
  ): Promise<OwnedAgentSnapshot> {
    const existing = await this.agentStorage.findByDaemonExecution(owner);
    if (existing) {
      requireExecutionWorkspaceId(existing);
      this.requireAuthority(authorityGeneration);
      return this.resolveRecord(existing);
    }
    this.requireAuthority(authorityGeneration);
    requireHubMcpNamespace(input.mcpServers);
    requireToolPolicyServers(input.toolPolicy, input.mcpServers);

    let createdWorktree: CreatePaseoWorktreeWorkflowResult | null = null;
    let createdAgentId: string | null = null;
    let result: Awaited<ReturnType<BoundCreateAgentCommand>>;
    try {
      result = await this.createAgentCommand({
        kind: "mcp",
        provider: input.model ? `${input.provider}/${input.model}` : input.provider,
        title: input.prompt,
        initialPrompt: input.prompt,
        promptFailure: "throw",
        cwd: input.cwd,
        mode: input.modeId,
        thinking: input.thinkingOptionId,
        env: input.env,
        config: {
          ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
          ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
          toolPolicy: unattendedToolPolicy(input.toolPolicy),
        },
        worktree: toCreateAgentWorktree(input.worktree),
        subscribe: false,
        owner,
        onWorktreeCreated: (worktree) => {
          createdWorktree = worktree;
        },
        onCreated: (created) => {
          createdAgentId = created.agentId;
        },
      });
      this.requireAuthority(authorityGeneration);
      requireExecutionWorkspaceId(result.liveSnapshot);
    } catch (error) {
      try {
        if (createdAgentId && this.agentManager.getAgent(createdAgentId)) {
          try {
            await this.agentManager.closeAgent(createdAgentId);
          } finally {
            await this.agentManager.deleteAgentState(createdAgentId);
          }
        }
      } finally {
        try {
          await this.cleanupFailedCreate({
            createdWorktree: ownedCreatedWorktree(createdWorktree),
            createdAgentId: null,
          });
        } finally {
          if (createdAgentId) {
            await this.agentStorage.remove(createdAgentId);
          }
        }
      }
      throw error;
    }

    return {
      executionId: owner.executionId,
      agent: serializeAgentSnapshot(result.liveSnapshot),
    };
  }

  private async controlOwnedExecution(
    owner: DaemonAgentOwner,
    input: HubExecutionControlInput,
    authorityGeneration: number,
  ): Promise<void> {
    this.requireAuthority(authorityGeneration, "execution control");
    const record = await this.agentStorage.findByDaemonExecution(owner);
    this.requireAuthority(authorityGeneration, "execution control");
    if (!record) {
      return;
    }
    this.requireOwner(record);

    if (input.action === "interrupt") {
      if (!record.archivedAt && this.agentManager.getAgent(record.id)) {
        await this.options.interruptAgent(record.id);
      }
      return;
    }

    const workspaceId = requireExecutionWorkspaceId(record);
    this.requireAuthority(authorityGeneration, "execution control");
    await this.options.archiveWorkspace(workspaceId, input.requestId, {
      actorAgentId: record.id,
    });
  }

  private resolveRecord(record: StoredAgentRecord): OwnedAgentSnapshot {
    requireExecutionWorkspaceId(record);
    return this.projectRecord(record);
  }

  private requireAuthority(authorityGeneration: number, operation = "agent creation"): void {
    if (!this.authorityActive || authorityGeneration !== this.authorityGeneration) {
      throw new Error(`Hub relationship authority ended during ${operation}`);
    }
  }

  private projectRecord(record: StoredAgentRecord): OwnedAgentSnapshot {
    const owner = this.requireOwner(record);
    const live = this.agentManager.getAgent(record.id);
    return {
      executionId: owner.executionId,
      agent: live
        ? serializeAgentSnapshot(live)
        : {
            ...this.agentProjector.projectStored(record),
            status: "closed",
          },
    };
  }

  private projectEvent(event: AgentManagerEvent): OwnedAgentEvent | null {
    if (event.type === "agent_state") {
      return this.projectAgentState(event.agent);
    }
    if (event.type === "stored_agent_updated") {
      if (!this.isOwned(event.record)) {
        return null;
      }
      const snapshot = this.projectRecord(event.record);
      return {
        type: "update",
        executionId: snapshot.executionId,
        agent: snapshot.agent,
      };
    }
    if (event.type !== "agent_stream") {
      return null;
    }
    const agent = this.agentManager.getAgent(event.agentId);
    if (!this.isOwned(agent)) {
      return null;
    }
    const serialized = serializeAgentStreamEvent(event.event);
    if (!serialized) {
      return null;
    }
    return {
      type: "stream",
      executionId: agent.owner.executionId,
      agentId: agent.id,
      event: serialized,
    };
  }

  private projectAgentState(agent: ManagedAgent): OwnedAgentEvent | null {
    if (!this.isOwned(agent)) {
      return null;
    }
    return {
      type: "update",
      executionId: agent.owner.executionId,
      agent: serializeAgentSnapshot(agent),
    };
  }

  private isOwned<T extends Pick<ManagedAgent, "owner"> | Pick<StoredAgentRecord, "owner">>(
    entity: T | null,
  ): entity is T & { owner: DaemonAgentOwner } {
    return entity?.owner?.kind === "daemon" && entity.owner.daemonId === this.daemonId;
  }

  private owner(executionId: string): DaemonAgentOwner {
    return { kind: "daemon", daemonId: this.daemonId, executionId };
  }

  private requireOwner(record: StoredAgentRecord): DaemonAgentOwner {
    const owner = record.owner;
    if (owner?.kind !== "daemon" || owner.daemonId !== this.daemonId) {
      throw new Error(`Agent ${record.id} is not owned by daemon ${this.daemonId}`);
    }
    return owner;
  }
}

function requireHubMcpNamespace(mcpServers: Record<string, McpServerConfig> | undefined): void {
  if (mcpServers && Object.hasOwn(mcpServers, "paseo")) {
    throw new Error('Hub execution MCP server name "paseo" is reserved by the daemon');
  }
}

// Nobody watches an execution, so what was not approved is refused unless the request says to ask.
function unattendedToolPolicy(requested: ToolPolicy | undefined): ToolPolicy {
  return { preapproved: [], unmatched: "deny", ...requested };
}

function requireToolPolicyServers(
  toolPolicy: ToolPolicy | undefined,
  mcpServers: Record<string, McpServerConfig> | undefined,
): void {
  if (!toolPolicy) return;
  const serverNames = new Set(Object.keys(mcpServers ?? {}));
  for (const grant of preapprovedMcpTools(toolPolicy)) {
    if (!serverNames.has(grant.server)) {
      throw new Error(
        `Hub tool preapproval '${grant.server}.${grant.tool}' requires MCP server '${grant.server}' in the same create request`,
      );
    }
  }
}

function ownedCreatedWorktree(
  worktree: CreatePaseoWorktreeWorkflowResult | null,
): CreatePaseoWorktreeWorkflowResult | null {
  return worktree?.created === true ? worktree : null;
}

function requireExecutionWorkspaceId(
  record: Pick<StoredAgentRecord, "id" | "workspaceId">,
): string {
  if (!record.workspaceId) {
    throw new Error(`Hub execution agent ${record.id} has no workspaceId`);
  }
  return record.workspaceId;
}

function toCreateAgentWorktree(target: CreateAgentWorktreeTarget | undefined) {
  if (!target) return undefined;
  if (target.mode === "branch-off") {
    return {
      worktreeName: target.newBranch,
      baseBranch: target.base,
      action: "branch-off" as const,
    };
  }
  if (target.mode === "checkout-branch") {
    return { refName: target.branch, action: "checkout" as const };
  }
  return { githubPrNumber: target.prNumber, action: "checkout" as const };
}
