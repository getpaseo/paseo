import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Logger } from "pino";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

import { writeJsonFileAtomic } from "../atomic-file.js";
import {
  AgentFeatureSchema,
  AgentMetricSchema,
  AgentOptionControlSchema,
  AgentStatusSchema,
} from "../messages.js";
import { toStoredAgentRecord } from "./agent-projections.js";
import type { ManagedAgent } from "./agent-manager.js";
import {
  type AgentCapabilityFlags,
  type AgentMode,
  type AgentSessionConfig,
  type AgentSlashCommand,
} from "./agent-sdk-types.js";
import { AGENT_MODE_OBJECT_SCHEMA } from "./provider-catalog-cache.js";
import { AgentOwnerSchema, daemonExecutionKey, type DaemonAgentOwner } from "./agent-owner.js";
import { controlsFromFeatures } from "@getpaseo/protocol/option-controls";
import { foldFeatureValues } from "./option-controls.js";

const SERIALIZABLE_CONFIG_SCHEMA = z
  .object({
    modeId: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    thinkingOptionId: z.string().nullable().optional(),
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Read-only; folded on parse.
    featureValues: z.record(z.string(), z.unknown()).nullable().optional(),
    providerOptions: z.record(z.string(), z.unknown()).nullable().optional(),
    toolPolicy: z
      .object({
        preapproved: z.array(
          z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("mcp"), server: z.string(), tool: z.string() }).strict(),
            z.object({ kind: z.literal("tool"), name: z.string() }).strict(),
          ]),
        ),
        unmatched: z.enum(["ask", "deny"]).optional(),
        denyMessage: z.string().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    systemPrompt: z.string().nullable().optional(),
    mcpServers: z.record(z.string(), z.any()).nullable().optional(),
  })
  .nullable()
  .optional();

const PERSISTENCE_HANDLE_OBJECT_SCHEMA = z.object({
  provider: z.string(),
  sessionId: z.string(),
  nativeHandle: z.any().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
});

const STORED_CAPABILITY_FLAGS_SCHEMA: z.ZodType<AgentCapabilityFlags> = z
  .object({
    supportsStreaming: z.boolean(),
    supportsSessionPersistence: z.boolean(),
    supportsSessionListing: z.boolean().optional(),
    supportsDynamicModes: z.boolean(),
    supportsMcpServers: z.boolean(),
    supportsHttpMcpServers: z.boolean().optional(),
    supportsNativePaseoTools: z.boolean().optional(),
    supportsAppendSystemPrompt: z.boolean().optional(),
    supportsReasoningStream: z.boolean(),
    supportsToolInvocations: z.boolean(),
    supportsRewindConversation: z.boolean().optional(),
    supportsRewindFiles: z.boolean().optional(),
    supportsRewindBoth: z.boolean().optional(),
  })
  .catchall(z.boolean().optional());

const STORED_AGENT_MODE_SCHEMA: z.ZodType<AgentMode> = AGENT_MODE_OBJECT_SCHEMA;

const STORED_AGENT_SLASH_COMMAND_SCHEMA: z.ZodType<AgentSlashCommand> = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string(),
  kind: z.enum(["command", "skill"]).optional().catch("command"),
});

const PERSISTENCE_HANDLE_SCHEMA = PERSISTENCE_HANDLE_OBJECT_SCHEMA.nullable().optional();

const PROJECT_RESOURCE_ACCESS_SCHEMA = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("parent"),
    parent: z.object({ workspaceId: z.string(), cwd: z.string() }),
  }),
  z.object({ kind: z.literal("none") }),
]);

export type ProjectResourceAccess = z.infer<typeof PROJECT_RESOURCE_ACCESS_SCHEMA>;

const RAW_STORED_AGENT_SCHEMA = z.object({
  id: z.string(),
  provider: z.string(),
  cwd: z.string(),
  workspaceId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastActivityAt: z.string().optional(),
  lastUserMessageAt: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  labels: z.record(z.string(), z.string()).default({}),
  metadata: z.record(z.string(), z.custom<JsonValue>()).default({}),
  lastStatus: AgentStatusSchema.default("closed"),
  resumeOnStartup: z.boolean().optional(),
  lastModeId: z.string().nullable().optional(),
  config: SERIALIZABLE_CONFIG_SCHEMA,
  launchEnv: z.record(z.string(), z.string()).optional(),
  runtimeInfo: z
    .object({
      provider: z.string(),
      sessionId: z.string().nullable(),
      model: z.string().nullable().optional(),
      thinkingOptionId: z.string().nullable().optional(),
      modeId: z.string().nullable().optional(),
      extra: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  controls: z.array(AgentOptionControlSchema).optional(),
  // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Read-only; becomes controls.
  features: z.array(AgentFeatureSchema).optional(),
  lastCapabilities: STORED_CAPABILITY_FLAGS_SCHEMA.optional().catch(undefined),
  lastAvailableModes: z.array(STORED_AGENT_MODE_SCHEMA).optional().catch(undefined),
  lastCommands: z.array(STORED_AGENT_SLASH_COMMAND_SCHEMA).nullable().optional().catch(undefined),
  persistence: PERSISTENCE_HANDLE_SCHEMA,
  previousSessions: z.array(PERSISTENCE_HANDLE_OBJECT_SCHEMA).optional(),
  sessionMetrics: z.array(AgentMetricSchema).optional(),
  lastError: z.string().nullable().optional(),
  lastSettledTurnId: z.string().nullable().optional(),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().optional(),
  attentionTimestamp: z.string().nullable().optional(),
  internal: z.boolean().optional(),
  background: z.boolean().optional(),
  projectResourceAccess: PROJECT_RESOURCE_ACCESS_SCHEMA.optional(),
  archivedAt: z.string().nullable().optional(),
  /** Queued message IDs cleared by an archive whose durable store removal is not yet confirmed. */
  archivedQueueIds: z.array(z.string().min(1)).optional(),
  owner: AgentOwnerSchema.optional(),
});

export type SerializableAgentConfig = Pick<
  AgentSessionConfig,
  | "modeId"
  | "model"
  | "thinkingOptionId"
  | "providerOptions"
  | "toolPolicy"
  | "systemPrompt"
  | "mcpServers"
>;

type RawStoredAgentRecord = z.infer<typeof RAW_STORED_AGENT_SCHEMA>;
type RawStoredAgentConfig = NonNullable<RawStoredAgentRecord["config"]>;

/** Records carry `providerOptions` and `controls` only; legacy fields are folded when read. */
export type StoredAgentRecord = Omit<RawStoredAgentRecord, "config" | "features"> & {
  config?: Omit<RawStoredAgentConfig, "featureValues"> | null;
};

// COMPAT(daemonOwnedToolPolicy): added in v0.21.0, remove after 2027-06-08.
// A daemon-owned agent stored without `unmatched` was refused everything it had not been granted.
function foldDaemonOwnedToolPolicy(record: RawStoredAgentRecord): RawStoredAgentRecord["config"] {
  const { config, owner } = record;
  if (owner?.kind !== "daemon" || config?.toolPolicy?.unmatched) return config;
  return {
    ...config,
    toolPolicy: { preapproved: [], ...config?.toolPolicy, unmatched: "deny" },
  };
}

// COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
function foldLegacyRecordFields(record: RawStoredAgentRecord): StoredAgentRecord {
  const { features, config: _config, controls, ...rest } = record;
  const config = foldDaemonOwnedToolPolicy(record);
  return {
    ...rest,
    ...(config ? { config: foldFeatureValues(config) } : { config }),
    ...((controls ?? features) ? { controls: controls ?? controlsFromFeatures(features) } : {}),
  };
}

const STORED_AGENT_SCHEMA = RAW_STORED_AGENT_SCHEMA.transform(foldLegacyRecordFields);

export function parseStoredAgentRecord(value: unknown): StoredAgentRecord {
  return STORED_AGENT_SCHEMA.parse(value);
}

type StoredPersistenceHandle = z.infer<typeof PERSISTENCE_HANDLE_OBJECT_SCHEMA>;

/** Appends a prior persistence handle to `previousSessions`, deduplicating by provider + id. */
export function appendUniquePreviousSession(
  previousSessions: readonly StoredPersistenceHandle[] | undefined,
  handle: StoredPersistenceHandle | null | undefined,
): StoredPersistenceHandle[] | undefined {
  const existing = previousSessions ? [...previousSessions] : [];
  if (!handle) return existing.length > 0 ? existing : undefined;
  const alreadyPresent = existing.some(
    (entry) =>
      entry.provider === handle.provider &&
      entry.sessionId === handle.sessionId &&
      entry.nativeHandle === handle.nativeHandle,
  );
  if (!alreadyPresent) existing.push(handle);
  return existing;
}

function resolveSnapshotFields(
  agent: ManagedAgent,
  existing: StoredAgentRecord | null | undefined,
  overrides: {
    hasTitleOverride: boolean;
    hasInternalOverride: boolean;
    options?: { title?: string | null; internal?: boolean };
  },
) {
  const title = overrides.hasTitleOverride
    ? (overrides.options?.title ?? null)
    : (existing?.title ?? null);
  const internal = overrides.hasInternalOverride
    ? overrides.options?.internal
    : (agent.internal ?? existing?.internal);
  return { title, createdAt: existing?.createdAt, internal };
}

/** Drops persisted session truth (`lastCapabilities`, `lastAvailableModes`, `lastCommands`). */
export function clearPersistedSessionTruth(record: StoredAgentRecord): StoredAgentRecord {
  const {
    lastCapabilities: _lastCapabilities,
    lastAvailableModes: _lastAvailableModes,
    lastCommands: _lastCommands,
    ...rest
  } = record;
  return rest;
}

function preserveSameProviderSessionTruth(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null | undefined,
): void {
  if (!existing || existing.provider !== record.provider) return;
  if (record.lastCapabilities === undefined && existing.lastCapabilities !== undefined) {
    record.lastCapabilities = existing.lastCapabilities;
  }
  if (record.lastAvailableModes === undefined && existing.lastAvailableModes !== undefined) {
    record.lastAvailableModes = existing.lastAvailableModes;
  }
  if (record.lastCommands === undefined && existing.lastCommands !== undefined) {
    record.lastCommands = existing.lastCommands;
  }
}

function preserveExistingProjectResourceAccess(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null | undefined,
): void {
  if (record.projectResourceAccess === undefined && existing?.projectResourceAccess) {
    record.projectResourceAccess = existing.projectResourceAccess;
  }
}

function mergeStoredAgentSnapshot(
  agent: ManagedAgent,
  existing: StoredAgentRecord | null | undefined,
  overrides: {
    hasTitleOverride: boolean;
    hasInternalOverride: boolean;
    hasPreviousSessionsOverride: boolean;
    options?: {
      title?: string | null;
      internal?: boolean;
      previousSessions?: StoredPersistenceHandle[];
    };
  },
): StoredAgentRecord {
  const record = toStoredAgentRecord(agent, resolveSnapshotFields(agent, existing, overrides));
  preserveSameProviderSessionTruth(record, existing);
  if (existing && existing.archivedAt !== undefined) {
    record.archivedAt = existing.archivedAt;
  }
  if (existing?.archivedQueueIds?.length) {
    record.archivedQueueIds = [...existing.archivedQueueIds];
  }
  if (existing?.background) {
    record.background = true;
  }
  preserveExistingProjectResourceAccess(record, existing);
  if (!record.lastSettledTurnId && existing?.lastSettledTurnId) {
    record.lastSettledTurnId = existing.lastSettledTurnId;
  }
  const previousSessions = overrides.hasPreviousSessionsOverride
    ? overrides.options?.previousSessions
    : existing?.previousSessions;
  if (previousSessions && previousSessions.length > 0) {
    record.previousSessions = previousSessions;
  }
  record.resumeOnStartup =
    Boolean(existing?.resumeOnStartup) && agent.lifecycle !== "idle" && agent.lifecycle !== "error";
  return record;
}

export interface AgentRecordChange {
  /** Null when the record is new. */
  previous: StoredAgentRecord | null;
  /** Null when the record was removed. */
  next: StoredAgentRecord | null;
}

export type AgentRecordChangeListener = (change: AgentRecordChange) => void;

export interface AgentStorageOptions {
  /**
   * Persists one record to disk. Defaults to the atomic JSON writer; tests
   * inject a writer that signals when a write starts and can reject on
   * demand, so queue-timing regressions are controlled deterministically
   * instead of through private promise maps.
   */
  writeRecord?: (filePath: string, record: StoredAgentRecord) => Promise<void>;
}

export class AgentStorage {
  private cache: Map<string, StoredAgentRecord> = new Map();
  private readonly recordChangeListeners = new Set<AgentRecordChangeListener>();
  private pathById: Map<string, string> = new Map();
  private pathsById: Map<string, Set<string>> = new Map();
  private pendingWrites: Map<string, Promise<void>> = new Map();
  private deleting: Set<string> = new Set();
  private daemonAgentIdsByExecution: Map<string, string> = new Map();
  private daemonExecutionKeysByAgentId: Map<string, string> = new Map();
  private readonly idsByWorkspace = new Map<string, Set<string>>();
  private readonly workspaceById = new Map<string, string>();
  private readonly activeIds = new Set<string>();
  private readonly promptTimeByAgent = new Map<string, string>();
  private readonly promptTimes = new Map<string, string>();
  private loaded = false;
  private baseDir: string;
  private loadPromise: Promise<void> | null = null;
  private logger: Logger;
  private readonly writeRecordToDisk: (
    filePath: string,
    record: StoredAgentRecord,
  ) => Promise<void>;

  constructor(baseDir: string, logger: Logger, options?: AgentStorageOptions) {
    this.baseDir = baseDir;
    this.logger = logger.child({ module: "agent", component: "agent-storage" });
    this.writeRecordToDisk = options?.writeRecord ?? writeJsonFileAtomic;
  }

  async initialize(): Promise<void> {
    await this.load();
  }

  /**
   * Called after a record is stored or removed, once the cache holds the change. Runs on every
   * write, including each snapshot of a streaming agent, so a listener must stay cheap. A
   * listener that throws is logged and does not fail the write.
   */
  onRecordChange(listener: AgentRecordChangeListener): () => void {
    this.recordChangeListeners.add(listener);
    return () => {
      this.recordChangeListeners.delete(listener);
    };
  }

  private emitRecordChange(change: AgentRecordChange): void {
    for (const listener of Array.from(this.recordChangeListeners)) {
      try {
        listener(change);
      } catch (error) {
        const agentId = change.next?.id ?? change.previous?.id;
        this.logger.error({ err: error, agentId }, "Agent record change listener failed");
      }
    }
  }

  async listAll(): Promise<StoredAgentRecord[]> {
    await this.load();
    return Array.from(this.cache.values());
  }

  async listActive(options?: { includeArchived?: boolean }): Promise<StoredAgentRecord[]> {
    await this.load();
    return Array.from(
      options?.includeArchived ? this.cache.keys() : this.activeIds,
      (id) => this.cache.get(id)!,
    );
  }

  async listByWorkspaces(
    workspaceIds: Iterable<string>,
    options?: { includeArchived?: boolean },
  ): Promise<StoredAgentRecord[]> {
    await this.load();
    const records: StoredAgentRecord[] = [];
    for (const workspaceId of new Set(workspaceIds)) {
      for (const id of this.idsByWorkspace.get(workspaceId) ?? []) {
        const record = this.cache.get(id)!;
        if (options?.includeArchived || !record.archivedAt) records.push(record);
      }
    }
    return records;
  }

  async lastUserMessageAtByWorkspace(
    workspaceIds?: Iterable<string>,
    options?: { excludeAgentIds?: Iterable<string> },
  ): Promise<ReadonlyMap<string, string>> {
    await this.load();
    const times = new Map<string, string>();
    const excluded = new Set(options?.excludeAgentIds);
    const affected = new Set(Array.from(excluded, (id) => this.workspaceById.get(id)));
    for (const id of workspaceIds ?? this.promptTimes.keys()) {
      let at = this.promptTimes.get(id);
      if (affected.has(id)) {
        at = undefined;
        for (const agentId of this.idsByWorkspace.get(id) ?? []) {
          const record = this.cache.get(agentId)!;
          if (
            !excluded.has(agentId) &&
            !record.internal &&
            !record.background &&
            record.lastUserMessageAt &&
            record.lastUserMessageAt > (at ?? "")
          ) {
            at = record.lastUserMessageAt;
          }
        }
      }
      if (at) times.set(id, at);
    }
    return times;
  }

  private indexWorkspace(record: StoredAgentRecord): void {
    const previous = this.workspaceById.get(record.id);
    if (previous) this.unindexWorkspaceMember(previous, record.id);
    this.workspaceById.delete(record.id);
    this.activeIds.delete(record.id);
    if (!record.archivedAt) this.activeIds.add(record.id);
    if (record.workspaceId) {
      const ids = this.idsByWorkspace.get(record.workspaceId) ?? new Set<string>();
      ids.add(record.id);
      this.idsByWorkspace.set(record.workspaceId, ids);
      this.workspaceById.set(record.id, record.workspaceId);
    }
    this.indexPromptTime(record, previous);
  }

  private unindexWorkspaceMember(workspaceId: string, agentId: string): void {
    const ids = this.idsByWorkspace.get(workspaceId);
    if (!ids) return;
    ids.delete(agentId);
    if (ids.size === 0) this.idsByWorkspace.delete(workspaceId);
  }

  private indexPromptTime(record: StoredAgentRecord, previous: string | undefined): void {
    const previousTime = this.promptTimeByAgent.get(record.id);
    const nextTime =
      !record.internal && !record.background ? (record.lastUserMessageAt ?? undefined) : undefined;
    if (nextTime) this.promptTimeByAgent.set(record.id, nextTime);
    else this.promptTimeByAgent.delete(record.id);
    if (previous === record.workspaceId && previousTime === nextTime) return;
    if (
      previous &&
      previousTime &&
      this.promptTimes.get(previous) === previousTime &&
      (previous !== record.workspaceId || !nextTime || nextTime < previousTime)
    ) {
      this.refreshPromptTime(previous);
    }
    if (
      record.workspaceId &&
      nextTime &&
      nextTime > (this.promptTimes.get(record.workspaceId) ?? "")
    ) {
      this.promptTimes.set(record.workspaceId, nextTime);
    }
  }

  private refreshPromptTime(workspaceId: string): void {
    this.promptTimes.delete(workspaceId);
    let latest = "";
    for (const id of this.idsByWorkspace.get(workspaceId) ?? []) {
      const record = this.cache.get(id)!;
      if (
        !record.internal &&
        !record.background &&
        record.lastUserMessageAt &&
        record.lastUserMessageAt > latest
      )
        latest = record.lastUserMessageAt;
    }
    if (latest) this.promptTimes.set(workspaceId, latest);
  }

  async get(agentId: string): Promise<StoredAgentRecord | null> {
    await this.load();
    return this.cache.get(agentId) ?? null;
  }

  async listByProviderSession(
    provider: string | readonly string[],
    providerHandleId: string,
    options?: { includePreviousSessions?: boolean },
  ): Promise<StoredAgentRecord[]> {
    await this.load();
    const includePrevious = options?.includePreviousSessions === true;
    const matchesHandle = (handle: StoredPersistenceHandle | null | undefined) =>
      !!handle &&
      (handle.sessionId === providerHandleId || handle.nativeHandle === providerHandleId) &&
      (typeof provider === "string"
        ? handle.provider === provider
        : provider.includes(handle.provider));
    return Array.from(this.cache.values()).filter(
      (record) =>
        matchesHandle(record.persistence) ||
        (includePrevious && (record.previousSessions?.some(matchesHandle) ?? false)),
    );
  }

  async listByWorkspace(workspaceId: string): Promise<StoredAgentRecord[]> {
    return this.listByWorkspaces([workspaceId], { includeArchived: true });
  }

  async findByDaemonExecution(owner: DaemonAgentOwner): Promise<StoredAgentRecord | null> {
    await this.load();
    const agentId = this.daemonAgentIdsByExecution.get(daemonExecutionKey(owner));
    return agentId ? (this.cache.get(agentId) ?? null) : null;
  }

  async upsert(record: StoredAgentRecord): Promise<void> {
    await this.load();
    await this.queueRecordWrite(record);
  }

  private queueRecordWrite(record: StoredAgentRecord): Promise<void> {
    return this.queueRecordMutation(record.id, () => record);
  }

  private queueRecordMutation(
    agentId: string,
    mutate: (existing: StoredAgentRecord | null) => StoredAgentRecord | null,
  ): Promise<void> {
    const previous = this.waitForPendingWrite(agentId);
    const next = previous.then(async () => {
      if (this.deleting.has(agentId)) {
        return undefined;
      }

      const record = mutate(this.cache.get(agentId) ?? null);
      if (!record) {
        return undefined;
      }
      await this.writeRecord(record);
      return undefined;
    });

    const tracked = next.finally(() => {
      if (this.pendingWrites.get(agentId) === tracked) {
        this.pendingWrites.delete(agentId);
      }
    });

    this.pendingWrites.set(agentId, tracked);
    return tracked;
  }

  private async writeRecord(record: StoredAgentRecord): Promise<void> {
    const agentId = record.id;
    const nextPath = this.buildRecordPath(record);
    const previousPath = this.pathById.get(agentId);

    await this.writeRecordToDisk(nextPath, record);
    this.addIndexedPath(agentId, nextPath);

    if (previousPath && previousPath !== nextPath) {
      try {
        // Compare the entries after the atomic replacement. On a case-insensitive
        // volume both spellings can now address the file we just wrote.
        const [previous, next] = await Promise.all([
          fs.lstat(previousPath, { bigint: true }),
          fs.lstat(nextPath, { bigint: true }),
        ]);
        if (previous.dev !== next.dev || previous.ino !== next.ino) {
          await fs.unlink(previousPath);
        }
      } catch {
        // ignore cleanup errors
      }
      this.removeIndexedPath(agentId, previousPath);
    }

    const previousRecord = this.cache.get(agentId) ?? null;
    this.cache.set(agentId, record);
    this.indexOwner(record);
    this.pathById.set(agentId, nextPath);
    this.emitRecordChange({ previous: previousRecord, next: record });
  }

  beginDelete(agentId: string): void {
    this.deleting.add(agentId);
  }

  /** Ends a delete that did not happen; the agent's record takes writes again. */
  abandonDelete(agentId: string): void {
    this.deleting.delete(agentId);
  }

  async remove(agentId: string): Promise<void> {
    await this.load();
    this.beginDelete(agentId);
    await this.waitForPendingWrite(agentId);
    const paths = Array.from(this.pathsById.get(agentId) ?? []);
    await Promise.all(
      paths.map(async (filePath) => {
        try {
          await fs.unlink(filePath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code && code !== "ENOENT") {
            this.logger.warn(
              { err: error, agentId, filePath },
              "Failed to remove agent record file",
            );
          }
        }
      }),
    );

    const workspaceId = this.workspaceById.get(agentId);
    this.workspaceById.delete(agentId);
    this.promptTimeByAgent.delete(agentId);
    this.activeIds.delete(agentId);
    if (workspaceId) {
      this.unindexWorkspaceMember(workspaceId, agentId);
      this.refreshPromptTime(workspaceId);
    }
    const removed = this.cache.get(agentId) ?? null;
    this.cache.delete(agentId);
    this.removeOwnerIndex(agentId);
    this.pathById.delete(agentId);
    this.pathsById.delete(agentId);
    if (removed) this.emitRecordChange({ previous: removed, next: null });
  }

  async applySnapshot(
    agent: ManagedAgent,
    options?: {
      title?: string | null;
      internal?: boolean;
      previousSessions?: StoredPersistenceHandle[];
    },
  ): Promise<void> {
    await this.load();
    const hasTitleOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "title");
    const hasInternalOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "internal");
    const hasPreviousSessionsOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "previousSessions");
    await this.queueRecordMutation(agent.id, (existing) =>
      mergeStoredAgentSnapshot(agent, existing, {
        hasTitleOverride,
        hasInternalOverride,
        hasPreviousSessionsOverride,
        options,
      }),
    );
  }

  async setArchivedQueueIds(
    agentId: string,
    ids: readonly string[] | undefined,
    options?: { mode?: "replace" | "merge" | "remove" },
  ): Promise<void> {
    await this.load();
    const mode = options?.mode ?? "replace";
    await this.queueRecordMutation(agentId, (existing) => {
      if (!existing) return null;
      const prev = existing.archivedQueueIds ?? [];
      let next: string[];
      if (mode === "merge") {
        next = Array.from(new Set([...prev, ...(ids ?? [])]));
      } else if (mode === "remove") {
        const toRemove = new Set(ids ?? []);
        next = prev.filter((id) => !toRemove.has(id));
      } else {
        next = Array.from(new Set(ids ?? []));
      }
      if (prev.length === next.length && prev.every((id, index) => id === next[index])) {
        return null;
      }
      if (!next.length) {
        const { archivedQueueIds: _removed, ...rest } = existing;
        return rest;
      }
      return { ...existing, archivedQueueIds: next };
    });
  }

  async setTitle(agentId: string, title: string): Promise<void> {
    await this.load();
    await this.waitForPendingWrite(agentId);
    const record = await this.get(agentId);
    if (!record) {
      throw new Error(`Agent ${agentId} not found`);
    }
    await this.upsert({ ...record, title });
  }

  async flush(): Promise<void> {
    await this.load().catch(() => undefined);
    const writes = Array.from(this.pendingWrites.values());
    await Promise.allSettled(writes);
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }

    if (!this.loadPromise) {
      this.loadPromise = this.doLoad();
    }

    return this.loadPromise;
  }

  private async doLoad(): Promise<void> {
    this.cache.clear();
    this.pathById.clear();
    this.pathsById.clear();
    this.daemonAgentIdsByExecution.clear();
    this.daemonExecutionKeysByAgentId.clear();

    try {
      await this.scanDisk();
      this.loaded = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.loaded = true;
        return;
      }
      this.logger.error({ err: error }, "Failed to load agents");
      this.loaded = true;
    }
  }

  private async scanDisk(): Promise<void> {
    let entries: Dirent[] = [];
    try {
      entries = await fs.readdir(this.baseDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }

    const rootRecordPaths = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => path.join(this.baseDir, entry.name));

    const projectDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(this.baseDir, entry.name));

    const projectFileLists = await Promise.all(
      projectDirs.map(async (projectDir) => {
        try {
          const files = await fs.readdir(projectDir, { withFileTypes: true });
          return files
            .filter((file) => file.isFile() && file.name.endsWith(".json"))
            .map((file) => path.join(projectDir, file.name));
        } catch {
          return [];
        }
      }),
    );

    const allFilePaths = [...rootRecordPaths, ...projectFileLists.flat()];
    const loaded = await Promise.all(
      allFilePaths.map(async (filePath) => {
        const record = await this.readRecordFile(filePath);
        return record ? { record, filePath } : null;
      }),
    );

    for (const item of loaded) {
      if (!item) continue;
      const { record, filePath } = item;
      this.cache.set(record.id, record);
      this.indexOwner(record);
      this.pathById.set(record.id, filePath);
      this.addIndexedPath(record.id, filePath);
    }
  }

  private async readRecordFile(filePath: string): Promise<StoredAgentRecord | null> {
    try {
      const content = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(content);
      return parseStoredAgentRecord(parsed);
    } catch (error) {
      this.logger.error({ err: error, filePath }, "Skipping invalid agent record");
      return null;
    }
  }

  private buildRecordPath(record: StoredAgentRecord): string {
    const projectDir = projectDirNameFromCwd(record.cwd);
    return path.join(this.baseDir, projectDir, `${record.id}.json`);
  }

  private addIndexedPath(agentId: string, filePath: string): void {
    const paths = this.pathsById.get(agentId) ?? new Set<string>();
    paths.add(filePath);
    this.pathsById.set(agentId, paths);
  }

  private removeIndexedPath(agentId: string, filePath: string): void {
    const paths = this.pathsById.get(agentId);
    if (!paths) {
      return;
    }
    paths.delete(filePath);
    if (paths.size === 0) {
      this.pathsById.delete(agentId);
    }
  }

  private indexOwner(record: StoredAgentRecord): void {
    this.indexWorkspace(record);
    this.removeOwnerIndex(record.id);
    if (record.owner?.kind === "daemon") {
      const key = daemonExecutionKey(record.owner);
      const previousAgentId = this.daemonAgentIdsByExecution.get(key);
      if (previousAgentId && previousAgentId !== record.id) {
        this.daemonExecutionKeysByAgentId.delete(previousAgentId);
      }
      this.daemonAgentIdsByExecution.set(key, record.id);
      this.daemonExecutionKeysByAgentId.set(record.id, key);
    }
  }

  private removeOwnerIndex(agentId: string): void {
    const key = this.daemonExecutionKeysByAgentId.get(agentId);
    if (!key) return;
    if (this.daemonAgentIdsByExecution.get(key) === agentId) {
      this.daemonAgentIdsByExecution.delete(key);
    }
    this.daemonExecutionKeysByAgentId.delete(agentId);
  }

  /**
   * The caught tail of the agent's write queue: resolves once every write
   * queued so far has settled, absorbing any rejection so waiting never
   * fails just because an earlier write did. Callers that must observe their
   * own write's outcome await the promise queueRecordMutation returns.
   */
  private waitForPendingWrite(agentId: string): Promise<void> {
    return (this.pendingWrites.get(agentId) ?? Promise.resolve()).catch(() => undefined);
  }
}

function projectDirNameFromCwd(cwd: string): string {
  // path.win32.parse handles drive letters, UNC roots, and Unix roots on all platforms
  const { root } = path.win32.parse(cwd);
  const withoutRoot = cwd.slice(root.length).replace(/[\\/]+$/, "");
  // Sanitize root: strip colons and separators, keep letters (e.g. "C:\" → "C", "\\server\share\" → "server-share")
  const sanitizedRoot = root.replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "");
  const prefix = sanitizedRoot ? sanitizedRoot + "-" : "";
  if (!withoutRoot) {
    return sanitizedRoot || "root";
  }
  return prefix + withoutRoot.replace(/[\\/]+/g, "-");
}
