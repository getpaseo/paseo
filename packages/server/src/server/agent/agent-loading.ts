import type { Logger } from "pino";

import type { AgentProvider, AgentSlashCommand } from "./agent-sdk-types.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import { dedupeSlashCommands } from "./agent-projections.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import type { DaemonCaller } from "../authorization/index.js";
import {
  buildConfigOverrides,
  extractAttention,
  extractTimestamps,
  isStoredAgentProviderAvailable,
  toAgentPersistenceHandle,
} from "../persistence-hooks.js";

export class AgentNotFoundError extends Error {
  constructor(agentId: string) {
    super(`Agent not found: ${agentId}`);
    this.name = "AgentNotFoundError";
  }
}

export type AgentLoaderManager = Pick<
  AgentManager,
  | "createAgentFromRecord"
  | "ensureAgentInitialized"
  | "getAgent"
  | "getRegisteredProviderIds"
  | "resumeAgentFromPersistence"
> &
  Partial<Pick<AgentManager, "reconcilePendingProviderSwitch">>;

export interface EnsureAgentLoadedDeps {
  agentManager: AgentLoaderManager;
  agentStorage: AgentStorage;
  validProviders?: Iterable<AgentProvider>;
  purpose?: "history" | "interactive";
  caller?: DaemonCaller;
  logger: Logger;
}

/** The agent's history to read: from its runtime, or stored, with no provider session opened. */
export type AgentHistorySource =
  | { kind: "live"; agent: ManagedAgent }
  | { kind: "stored"; record: StoredAgentRecord };

export interface LoadAgentHistoryDeps extends EnsureAgentLoadedDeps {
  agentManager: AgentLoaderManager & Pick<AgentManager, "hasStoredHistory">;
}

/**
 * Resolves an agent for reading its history. A loaded agent is read live. A stored agent whose
 * history the timeline holds is read without resuming its provider, so it reads even when its
 * provider is no longer available. Otherwise the provider is resumed, which imports its history
 * and requires the provider.
 */
export async function loadAgentHistory(
  agentId: string,
  deps: LoadAgentHistoryDeps,
): Promise<AgentHistorySource> {
  const live = deps.agentManager.getAgent(agentId);
  if (live) return { kind: "live", agent: live };
  await deps.agentManager.reconcilePendingProviderSwitch?.(agentId);
  const record = await deps.agentStorage.get(agentId);
  if (!record) throw new AgentNotFoundError(agentId);
  if (await deps.agentManager.hasStoredHistory(agentId)) {
    return { kind: "stored", record };
  }
  return { kind: "live", agent: await ensureAgentLoaded(agentId, deps) };
}

async function requireLoadableRecord(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
): Promise<StoredAgentRecord> {
  const record = await deps.agentStorage.get(agentId);
  if (!record) {
    throw new AgentNotFoundError(agentId);
  }
  const validProviders = deps.validProviders ?? deps.agentManager.getRegisteredProviderIds();
  if (!isStoredAgentProviderAvailable(record, validProviders)) {
    throw new Error(`Agent ${agentId} references unavailable provider '${record.provider}'`);
  }
  return record;
}

export async function ensureUnarchivedAgentLoaded(
  agentId: string,
  deps: EnsureAgentLoadedDeps & {
    agentManager: AgentLoaderManager & Pick<AgentManager, "closeAgent">;
  },
): Promise<ManagedAgent> {
  const record = await deps.agentStorage.get(agentId);
  if (record?.archivedAt) {
    throw new Error(`Agent is archived: ${agentId}`);
  }

  const agent = await ensureAgentLoaded(agentId, deps);
  const latestRecord = await deps.agentStorage.get(agentId);
  if (latestRecord?.archivedAt) {
    await deps.agentManager.closeAgent(agentId).catch((error: unknown) => {
      deps.logger.warn({ err: error, agentId }, "Failed to close concurrently archived agent");
    });
    throw new Error(`Agent is archived: ${agentId}`);
  }

  return agent;
}

export type AgentCommandsResult =
  | { kind: "commands"; commands: AgentSlashCommand[] }
  | { kind: "unsupported" }
  | { kind: "not_found" };

export type AgentCommandsManager = AgentLoaderManager &
  Pick<AgentManager, "isHistorySession" | "ensureInteractiveSession" | "queryLiveAgentCommands"> &
  Partial<Pick<AgentManager, "waitForAgentClose">>;

export interface LoadAgentCommandsDeps extends EnsureAgentLoadedDeps {
  agentManager: AgentCommandsManager;
}

function readStoredCommandsResult(stored: StoredAgentRecord): AgentCommandsResult {
  return {
    kind: "commands",
    commands: stored.lastCommands ? dedupeSlashCommands(stored.lastCommands) : [],
  };
}

/**
 * Resolves slash commands for an agent without waking asleep or history-only sessions
 * when `lastCommands` is already persisted. Waits for in-flight close/reload operations
 * and reconciles any committed provider switch before trusting stored commands.
 */
export async function loadAgentCommands(
  agentId: string,
  deps: LoadAgentCommandsDeps,
): Promise<AgentCommandsResult> {
  await deps.agentManager.waitForAgentClose?.(agentId);
  const existing = deps.agentManager.getAgent(agentId);
  const isAwakeInteractive = Boolean(existing && !deps.agentManager.isHistorySession(existing));
  // Check the record even when loaded: a timeline read loads an archived agent for history,
  // and listing its commands would start the provider process.
  const initialStored = await deps.agentStorage.get(agentId);
  if (initialStored?.archivedAt) {
    return { kind: "not_found" };
  }

  if (isAwakeInteractive) {
    const live = await deps.agentManager.queryLiveAgentCommands(agentId);
    if (live.kind !== "unavailable") {
      return live;
    }
    // A concurrent close, cleanup, or reload started between getAgent() and queryLiveAgentCommands().
    await deps.agentManager.waitForAgentClose?.(agentId);
  }

  let stored = initialStored;
  if (existing || initialStored) {
    await deps.agentManager.reconcilePendingProviderSwitch?.(agentId);
    stored = await deps.agentStorage.get(agentId);
    if (stored?.archivedAt) {
      return { kind: "not_found" };
    }
  }

  if (stored && stored.lastCommands !== undefined) {
    return readStoredCommandsResult(stored);
  }

  if (deps.agentManager.getAgent(agentId) || stored) {
    let agent = await ensureAgentLoaded(agentId, deps);
    if (deps.agentManager.isHistorySession(agent)) {
      agent = await deps.agentManager.ensureInteractiveSession(agentId);
    }
    const live = await deps.agentManager.queryLiveAgentCommands(agent.id);
    return live.kind === "unavailable" ? { kind: "not_found" } : live;
  }

  return { kind: "not_found" };
}

export async function ensureAgentLoaded(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
): Promise<ManagedAgent> {
  return deps.agentManager.ensureAgentInitialized(agentId, async () => {
    await deps.agentManager.reconcilePendingProviderSwitch?.(agentId);
    const record = await requireLoadableRecord(agentId, deps);
    const validProviders = deps.validProviders ?? deps.agentManager.getRegisteredProviderIds();
    const handle = toAgentPersistenceHandle(validProviders, record.persistence);

    let snapshot: ManagedAgent;
    if (handle) {
      snapshot = await deps.agentManager.resumeAgentFromPersistence(
        handle,
        buildConfigOverrides(record),
        agentId,
        {
          ...extractTimestamps(record),
          attention: extractAttention(record),
          approveProjectResources: !record.archivedAt,
          ...(deps.caller ? { caller: deps.caller } : {}),
        },
        deps.purpose ? { purpose: deps.purpose } : undefined,
      );
      deps.logger.info({ agentId, provider: record.provider }, "Agent resumed from persistence");
    } else {
      // No provider handle to resume: this starts the agent's first session rather than
      // bringing one back, so it stamps activity and carries no stored attention. Records
      // without a handle never got far enough to accumulate either. The manager rereads the
      // record inside the agent's lane, so a write that lands after this read is not lost.
      snapshot = await deps.agentManager.createAgentFromRecord(
        agentId,
        deps.purpose,
        deps.caller ? { caller: deps.caller } : undefined,
      );
      deps.logger.info({ agentId, provider: record.provider }, "Agent created from stored config");
    }

    return deps.agentManager.getAgent(agentId) ?? snapshot;
  });
}
