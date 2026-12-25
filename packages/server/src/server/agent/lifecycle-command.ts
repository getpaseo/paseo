import type { Logger } from "pino";

import {
  AgentRunCancellationError,
  type AgentRunCancellationResult,
  type ManagedAgent,
} from "./agent-manager.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type { DaemonCaller } from "../authorization/index.js";

export type LifecycleAgentSnapshot = Pick<ManagedAgent, "id" | "cwd" | "lifecycle" | "internal">;

export interface LifecycleAgentManager {
  getAgent(agentId: string): LifecycleAgentSnapshot | null;
  hasInFlightRun(agentId: string): boolean;
  cancelAgentRun(agentId: string): Promise<AgentRunCancellationResult>;
  stopPendingResume(agentId: string): Promise<void>;
  archiveAgentForClient(
    agentId: string,
    options?: { actorAgentId?: string; caller?: DaemonCaller },
  ): Promise<{ archivedAt: string }>;
  closeAgent(agentId: string, options?: { caller?: DaemonCaller }): Promise<void>;
  setLabels(agentId: string, labels: Record<string, string>): Promise<void>;
  detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }>;
  setAgentParent(
    agentId: string,
    input: {
      parentAgentId: string;
      parentServerId?: string;
      localServerId?: string;
    },
  ): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
    parentAgentId: string;
    parentServerId: string | null;
  }>;
  notifyAgentState(agentId: string): void;
  updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void>;
}

export interface LifecycleAgentStorage {
  get(agentId: string): Promise<StoredAgentRecord | null>;
  upsert(record: StoredAgentRecord): Promise<void>;
}

export interface AgentLifecycleCommandDependencies {
  agentManager: LifecycleAgentManager;
  agentStorage: LifecycleAgentStorage;
  logger: Logger;
}

export async function cancelAgentRunCommand(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
): Promise<{ cancelled: boolean }> {
  const { agentManager, agentStorage, logger } = dependencies;
  await agentManager.stopPendingResume(agentId);
  const agent = agentManager.getAgent(agentId);
  if (!agent) {
    const record = await agentStorage.get(agentId);
    if (!record) {
      logger.trace({ agentId }, "cancelAgentRunCommand: agent not found");
      throw new Error(`Agent ${agentId} not found`);
    }
    return { cancelled: false };
  }

  const hasInFlightRun = agentManager.hasInFlightRun(agentId);
  if (!hasInFlightRun) {
    logger.trace(
      { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
      "cancelAgentRunCommand: skipping because agent is not running",
    );
    return { cancelled: false };
  }

  logger.debug(
    { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
    "cancelAgentRunCommand: interrupting",
  );
  const startedAt = Date.now();
  const cancellation = await agentManager.cancelAgentRun(agentId);
  logger.debug(
    { agentId, cancellation: cancellation.status, durationMs: Date.now() - startedAt },
    "cancelAgentRunCommand: cancelAgentRun completed",
  );

  if (cancellation.status === "refused") {
    logger.warn(
      { agentId },
      "cancelAgentRunCommand: reported running but no active run was cancelled",
    );
    throw new AgentRunCancellationError(agentId, "stop");
  }

  return { cancelled: cancellation.status === "settled" };
}

export interface ArchiveAgentResult {
  agentId: string;
  archivedAt: string;
  /** Null for an internal agent, which is closed and leaves no record behind. */
  record: StoredAgentRecord | null;
}

export async function archiveAgentCommand(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
  options?: { actorAgentId?: string; caller?: DaemonCaller },
): Promise<ArchiveAgentResult> {
  const archiveOptions =
    options?.actorAgentId !== undefined || options?.caller !== undefined ? options : undefined;
  const { archivedAt } = archiveOptions
    ? await dependencies.agentManager.archiveAgentForClient(agentId, archiveOptions)
    : await dependencies.agentManager.archiveAgentForClient(agentId);
  const record = await dependencies.agentStorage.get(agentId);
  return { agentId, archivedAt, record };
}

export async function closeAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
  options?: { caller?: DaemonCaller },
): Promise<void> {
  await dependencies.agentManager.stopPendingResume(agentId);
  await dependencies.agentManager.closeAgent(
    agentId,
    options?.caller ? { caller: options.caller } : undefined,
  );
}

export interface UpdateAgentResult {
  accepted: boolean;
  error: string | null;
}

export async function updateAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  input: {
    agentId: string;
    name?: string;
    labels?: Record<string, string>;
  },
): Promise<UpdateAgentResult> {
  const title = input.name?.trim();
  const labels = input.labels && Object.keys(input.labels).length > 0 ? input.labels : undefined;

  if (!title && !labels) {
    return {
      accepted: false,
      error: "Nothing to update (provide name and/or labels)",
    };
  }

  await dependencies.agentManager.updateAgentMetadata(input.agentId, {
    ...(title ? { title } : {}),
    ...(labels ? { labels } : {}),
  });

  return {
    accepted: true,
    error: null,
  };
}

export interface DetachAgentResult {
  agentId: string;
  record: StoredAgentRecord;
  live: boolean;
  previousParentAgentId: string | null;
}

export async function detachAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
): Promise<DetachAgentResult> {
  const result = await dependencies.agentManager.detachAgent(agentId);
  return {
    agentId,
    ...result,
  };
}
export interface SetAgentParentInput {
  agentId: string;
  parentAgentId: string;
  parentServerId?: string;
  localServerId?: string;
}

export interface SetAgentParentResult {
  agentId: string;
  record: StoredAgentRecord;
  live: boolean;
  previousParentAgentId: string | null;
  parentAgentId: string;
  parentServerId: string | null;
}

export async function setAgentParentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  input: SetAgentParentInput,
): Promise<SetAgentParentResult> {
  const result = await dependencies.agentManager.setAgentParent(input.agentId, {
    parentAgentId: input.parentAgentId,
    ...(input.parentServerId !== undefined ? { parentServerId: input.parentServerId } : {}),
    ...(input.localServerId !== undefined ? { localServerId: input.localServerId } : {}),
  });
  return {
    agentId: input.agentId,
    ...result,
  };
}
