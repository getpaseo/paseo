import type { PersistedSyncState, SyncPersistence } from "@getpaseo/client";
import type {
  AgentAttachment,
  ArchivedAgentHeadItem,
  ArchivedWorkspaceHeadItem,
  ArchiveHeadMeta,
  QueuedAgentMessagePayload,
  QueuedMessageSender,
  QueuedProviderSwitch,
} from "@getpaseo/protocol/messages";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import type {
  SyncCollectionSnapshot,
  SyncCursor,
  VersionedItem,
} from "@getpaseo/protocol/sync/descriptor";
import {
  AgentQueueCollection,
  ArchivedAgentHead,
  ArchivedWorkspaceHead,
  LiveHeartbeatCollection,
} from "@getpaseo/protocol/sync/resources";
import { replicaPayloadBytes } from "./payload-bytes";
import {
  isBoolean,
  isNonEmptyTrimmedString,
  isNonNegativeInt,
  isNullableString,
  isOptionalBoolean,
  isOptionalNullableString,
  isOptionalString,
  isPositiveInt,
  isRecord,
  isString,
} from "./row-validators";
import type { ReplicaCache } from "./index";

/** Maximum UTF-8 byte length of a single persisted `"sync"` row payload. */
export const MAX_SYNC_ROW_BYTES = 2 * 1024 * 1024;

/** Opt-in persistence policy for one synced collection prefix. */
export interface SyncPersistenceResourceSpec<TItem = unknown, TMeta = unknown> {
  readonly parseItem: (value: unknown) => TItem | undefined;
  readonly parseMeta: (value: unknown) => TMeta | undefined;
  readonly max: number;
  readonly deleteWhenEmpty?: boolean;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isGuid(value: unknown): value is string {
  return typeof value === "string" && GUID_RE.test(value);
}

function isAgentEventKind(
  value: unknown,
): value is "finished" | "errored" | "permission-required" | "closed" {
  return (
    value === "finished" ||
    value === "errored" ||
    value === "permission-required" ||
    value === "closed"
  );
}

function isExternalResourceMetadata(value: unknown): boolean {
  return (
    isRecord(value) &&
    isString(value.provider) &&
    isString(value.providerLabel) &&
    isString(value.resourceType) &&
    isString(value.id) &&
    isString(value.identifier) &&
    isString(value.title) &&
    isString(value.url)
  );
}

function isReviewContextLine(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.oldLineNumber === null || isPositiveInt(value.oldLineNumber)) &&
    (value.newLineNumber === null || isPositiveInt(value.newLineNumber)) &&
    (value.type === "add" || value.type === "remove" || value.type === "context") &&
    isString(value.content)
  );
}

function isReviewComment(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (
    !isString(value.filePath) ||
    (value.side !== "old" && value.side !== "new") ||
    !isPositiveInt(value.lineNumber) ||
    !isString(value.body) ||
    !isRecord(value.context)
  ) {
    return false;
  }
  const ctx = value.context;
  if (
    !isString(ctx.hunkHeader) ||
    !isReviewContextLine(ctx.targetLine) ||
    !Array.isArray(ctx.lines)
  ) {
    return false;
  }
  for (let i = 0; i < ctx.lines.length; i += 1) {
    if (!isReviewContextLine(ctx.lines[i])) return false;
  }
  return true;
}

function parseGitHubOrForgePrAttachment(
  value: Record<string, unknown>,
): AgentAttachment | undefined {
  if (
    !isPositiveInt(value.number) ||
    !isString(value.title) ||
    !isString(value.url) ||
    !isOptionalNullableString(value.body) ||
    !isOptionalNullableString(value.baseRefName) ||
    !isOptionalNullableString(value.headRefName)
  ) {
    return undefined;
  }
  if (value.type === "github_pr" && value.mimeType === "application/github-pr") {
    return value as AgentAttachment;
  }
  if (
    value.type === "forge_change_request" &&
    value.mimeType === "application/paseo-forge-change-request" &&
    isOptionalString(value.forge) &&
    isOptionalString(value.projectPath)
  ) {
    return (value.forge === undefined ? { ...value, forge: "github" } : value) as AgentAttachment;
  }
  return undefined;
}

function parseIssueAttachment(value: Record<string, unknown>): AgentAttachment | undefined {
  if (
    !isPositiveInt(value.number) ||
    !isString(value.title) ||
    !isString(value.url) ||
    !isOptionalNullableString(value.body)
  ) {
    return undefined;
  }
  if (value.type === "github_issue" && value.mimeType === "application/github-issue") {
    return value as AgentAttachment;
  }
  if (
    value.type === "forge_issue" &&
    value.mimeType === "application/paseo-forge-issue" &&
    isOptionalString(value.forge) &&
    isOptionalString(value.projectPath)
  ) {
    return (value.forge === undefined ? { ...value, forge: "github" } : value) as AgentAttachment;
  }
  return undefined;
}

function parseTextAttachment(value: Record<string, unknown>): AgentAttachment | undefined {
  if (
    value.mimeType !== "text/plain" ||
    !isOptionalString(value.contextKind) ||
    !isOptionalNullableString(value.title) ||
    !isString(value.text) ||
    (value.externalResource !== undefined && !isExternalResourceMetadata(value.externalResource))
  ) {
    return undefined;
  }
  if (value.contextKind !== undefined && value.contextKind !== "chat_history") {
    const { contextKind: _dropped, ...rest } = value;
    return rest as AgentAttachment;
  }
  return value as AgentAttachment;
}

function parseReviewAttachment(value: Record<string, unknown>): AgentAttachment | undefined {
  if (
    value.mimeType !== "application/paseo-review" ||
    !isString(value.cwd) ||
    (value.mode !== "uncommitted" && value.mode !== "base" && value.mode !== "all") ||
    !isOptionalNullableString(value.baseRef) ||
    !Array.isArray(value.comments)
  ) {
    return undefined;
  }
  for (let i = 0; i < value.comments.length; i += 1) {
    if (!isReviewComment(value.comments[i])) return undefined;
  }
  return value as AgentAttachment;
}

function parseUploadedFileAttachment(value: Record<string, unknown>): AgentAttachment | undefined {
  if (
    isString(value.id) &&
    isString(value.fileName) &&
    isString(value.mimeType) &&
    isNonNegativeInt(value.size) &&
    isString(value.path) &&
    (value.role === undefined || value.role === "image")
  ) {
    return value as AgentAttachment;
  }
  return undefined;
}

function parseAgentAttachment(value: unknown): AgentAttachment | undefined {
  if (!isRecord(value) || !isString(value.type)) return undefined;
  switch (value.type) {
    case "github_pr":
    case "forge_change_request":
      return parseGitHubOrForgePrAttachment(value);
    case "github_issue":
    case "forge_issue":
      return parseIssueAttachment(value);
    case "text":
      return parseTextAttachment(value);
    case "review":
      return parseReviewAttachment(value);
    case "uploaded_file":
      return parseUploadedFileAttachment(value);
    default:
      return undefined;
  }
}

function isQueuedMessageSender(value: unknown): value is QueuedMessageSender {
  if (!isRecord(value) || !isString(value.kind)) return false;
  switch (value.kind) {
    case "user":
      return true;
    case "agent_message":
      return (
        isString(value.agentId) && isOptionalString(value.serverId) && isOptionalString(value.title)
      );
    case "agent_notification":
      return (
        isString(value.agentId) &&
        isOptionalString(value.serverId) &&
        isOptionalString(value.title) &&
        isAgentEventKind(value.event)
      );
    case "change_request_update":
      return isString(value.url);
    default:
      return false;
  }
}

function isQueuedProviderSwitch(value: unknown): value is QueuedProviderSwitch {
  return (
    isRecord(value) &&
    isString(value.provider) &&
    isOptionalNullableString(value.model) &&
    isOptionalNullableString(value.modeId) &&
    isOptionalNullableString(value.thinkingOptionId) &&
    (value.providerOptions === undefined || isRecord(value.providerOptions))
  );
}

function parseQueuedAgentMessage(value: unknown): QueuedAgentMessagePayload | undefined {
  if (!isRecord(value)) return undefined;
  if (
    !isString(value.id) ||
    !isPositiveInt(value.seq) ||
    !isString(value.enqueuedAt) ||
    !isString(value.text) ||
    !isQueuedMessageSender(value.sender) ||
    !isBoolean(value.held) ||
    (value.state !== "queued" && value.state !== "dispatching") ||
    (value.providerSwitch !== undefined && !isQueuedProviderSwitch(value.providerSwitch))
  ) {
    return undefined;
  }
  if (value.attachments !== undefined) {
    if (!Array.isArray(value.attachments)) return undefined;
    let changed = false;
    let attachments: AgentAttachment[] | undefined;
    for (let i = 0; i < value.attachments.length; i += 1) {
      const parsed = parseAgentAttachment(value.attachments[i]);
      if (!parsed) return undefined;
      if (parsed !== value.attachments[i]) {
        if (!attachments) attachments = value.attachments.slice(0, i) as AgentAttachment[];
        changed = true;
      }
      if (changed) attachments!.push(parsed);
    }
    if (changed) {
      return { ...value, attachments } as QueuedAgentMessagePayload;
    }
  }
  return value as QueuedAgentMessagePayload;
}

function parseAgentQueueMeta(value: unknown): { held: boolean } | undefined {
  if (!isRecord(value) || !isBoolean(value.held)) return undefined;
  return value as { held: boolean };
}

function parseArchivedAgentHeadItem(value: unknown): ArchivedAgentHeadItem | undefined {
  if (
    !isRecord(value) ||
    !isString(value.id) ||
    !isNullableString(value.title) ||
    !isString(value.provider) ||
    !isString(value.archivedAt)
  ) {
    return undefined;
  }
  return value as ArchivedAgentHeadItem;
}

function parseArchivedWorkspaceHeadItem(value: unknown): ArchivedWorkspaceHeadItem | undefined {
  if (
    !isRecord(value) ||
    !isString(value.workspaceId) ||
    !isNullableString(value.projectId) ||
    !isNullableString(value.projectName) ||
    !isString(value.name) ||
    !isNullableString(value.branch) ||
    !isString(value.archivedAt) ||
    !isBoolean(value.background) ||
    !Array.isArray(value.agents)
  ) {
    return undefined;
  }
  for (let i = 0; i < value.agents.length; i += 1) {
    const agent = value.agents[i];
    if (
      !isRecord(agent) ||
      !isString(agent.id) ||
      !isNullableString(agent.title) ||
      !isString(agent.provider)
    ) {
      return undefined;
    }
  }
  return value as ArchivedWorkspaceHeadItem;
}

function parseArchiveHeadMeta(value: unknown): ArchiveHeadMeta | undefined {
  if (!isRecord(value) || !isBoolean(value.hasOlder) || !isBoolean(value.complete)) {
    return undefined;
  }
  return value as ArchiveHeadMeta;
}

function isScheduleCadence(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === "every") return isPositiveInt(value.everyMs);
  if (value.type === "cron") {
    return (
      isNonEmptyTrimmedString(value.expression) &&
      (value.timezone === undefined || isNonEmptyTrimmedString(value.timezone))
    );
  }
  return false;
}

function isOptionalNonEmptyTrimmedString(value: unknown): boolean {
  return value === undefined || isNonEmptyTrimmedString(value);
}

function isNewAgentScheduleConfig(c: unknown): boolean {
  if (!isRecord(c)) return false;
  const hasCore =
    isString(c.provider) &&
    isNonEmptyTrimmedString(c.cwd) &&
    isOptionalNonEmptyTrimmedString(c.modeId) &&
    isOptionalNonEmptyTrimmedString(c.model) &&
    isOptionalNonEmptyTrimmedString(c.thinkingOptionId) &&
    isOptionalBoolean(c.archiveOnFinish);
  if (!hasCore) return false;
  const hasValidOptions =
    (c.isolation === undefined || c.isolation === "local" || c.isolation === "worktree") &&
    (c.title === undefined || c.title === null || isNonEmptyTrimmedString(c.title)) &&
    (c.providerOptions === undefined || isRecord(c.providerOptions)) &&
    (c.featureValues === undefined || isRecord(c.featureValues)) &&
    isOptionalString(c.systemPrompt) &&
    (c.mcpServers === undefined || isRecord(c.mcpServers));
  return hasValidOptions;
}

function isScheduleTarget(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === "agent") return isGuid(value.agentId);
  return value.type === "new-agent" && isNewAgentScheduleConfig(value.config);
}

function parseScheduleSummary(value: unknown): ScheduleSummary | undefined {
  if (
    !isRecord(value) ||
    !isString(value.id) ||
    !isNullableString(value.name) ||
    !isString(value.prompt) ||
    value.prompt.length < 1 ||
    !isScheduleCadence(value.cadence) ||
    !isScheduleTarget(value.target) ||
    (value.status !== "active" && value.status !== "paused" && value.status !== "completed") ||
    !isString(value.createdAt) ||
    !isString(value.updatedAt) ||
    !isNullableString(value.nextRunAt) ||
    !isNullableString(value.lastRunAt) ||
    !isNullableString(value.pausedAt) ||
    !isNullableString(value.expiresAt) ||
    (value.maxRuns !== null && !isPositiveInt(value.maxRuns))
  ) {
    return undefined;
  }
  return value as ScheduleSummary;
}

function parseNullMeta(value: unknown): null | undefined {
  return value === null ? null : undefined;
}

/**
 * Resources opted into disposable on-device `"sync"` persistence. Unlisted prefixes are never
 * stored, and any stored `"sync"` row whose prefix is missing here is purged on index load.
 */
export const SYNC_PERSIST_RESOURCES: ReadonlyMap<string, SyncPersistenceResourceSpec> = new Map<
  string,
  SyncPersistenceResourceSpec
>([
  [
    AgentQueueCollection.prefix,
    {
      parseItem: parseQueuedAgentMessage,
      parseMeta: parseAgentQueueMeta,
      max: 50,
      deleteWhenEmpty: true,
    },
  ],
  [
    ArchivedAgentHead.prefix,
    {
      parseItem: parseArchivedAgentHeadItem,
      parseMeta: parseArchiveHeadMeta,
      max: 50,
    },
  ],
  [
    ArchivedWorkspaceHead.prefix,
    {
      parseItem: parseArchivedWorkspaceHeadItem,
      parseMeta: parseArchiveHeadMeta,
      max: 1,
    },
  ],
  [
    LiveHeartbeatCollection.prefix,
    {
      parseItem: parseScheduleSummary,
      parseMeta: parseNullMeta,
      max: 1,
    },
  ],
]);

/** Stored JSON payload for a `(serverId, "sync", partitionKey)` row. */
export interface StoredSyncRow {
  build: string;
  accountId: string | null;
  cursor: SyncCursor;
  hasOlder: boolean;
  items: VersionedItem<unknown>[];
  meta: unknown;
}

/** Validated cached sync collection partition ready for hydration or resume. */
export interface CachedSyncEntry {
  accountId: string | null;
  /** `null` when saved by a different build so UI paints `stale` while requesting a fresh snapshot. */
  cursor: SyncCursor | null;
  hasOlder: boolean;
  state: SyncCollectionSnapshot<unknown, unknown>;
}

function isSyncCursor(value: unknown): value is SyncCursor {
  return isRecord(value) && isString(value.epoch) && isNonNegativeInt(value.afterSeq);
}

/**
 * Extracts the resource prefix from a sync partition key (`[prefix, key]` JSON tuple).
 * Mirrors `@getpaseo/client`'s `parseSyncPartitionKey` so importing `replica-cache` does not load
 * the client barrel (which eagerly imports `@getpaseo/protocol/messages` and `zod`).
 */
export function parseSyncPartitionPrefix(partitionKey: string): string | null {
  try {
    const parsed: unknown = JSON.parse(partitionKey);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return parsed[0];
    }
  } catch {
    // Malformed partition key.
  }
  return null;
}

/**
 * Validates a stored `"sync"` row payload against its resource spec. Returns `null` on invalid
 * JSON or schema mismatch (never throws). When `build !== appVersion`, keeps items so the UI can
 * paint `stale` immediately, but strips the cursor so the host sends one fresh snapshot.
 */
export function parseStoredSyncRow(
  payload: string,
  spec: SyncPersistenceResourceSpec,
  appVersion: string,
): CachedSyncEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  if (
    !isRecord(raw) ||
    !isString(raw.build) ||
    !isNullableString(raw.accountId) ||
    !isSyncCursor(raw.cursor) ||
    !isBoolean(raw.hasOlder) ||
    !Array.isArray(raw.items)
  ) {
    return null;
  }
  const meta = spec.parseMeta(raw.meta);
  if (meta === undefined) return null;

  let itemsChanged = false;
  let items: VersionedItem<unknown>[] | undefined;
  for (let i = 0; i < raw.items.length; i += 1) {
    const entry = raw.items[i];
    if (!isRecord(entry) || !isNonNegativeInt(entry.seq)) return null;
    const value = spec.parseItem(entry.value);
    if (value === undefined) return null;
    if (value !== entry.value) {
      if (!items) items = raw.items.slice(0, i) as VersionedItem<unknown>[];
      itemsChanged = true;
    }
    if (itemsChanged) items!.push({ seq: entry.seq, value });
  }

  const canResume = appVersion.length > 0 && raw.build === appVersion;
  return {
    accountId: raw.accountId,
    cursor: canResume ? raw.cursor : null,
    hasOlder: raw.hasOlder,
    state: { items: itemsChanged ? items! : (raw.items as VersionedItem<unknown>[]), meta },
  };
}

/**
 * Reads only the `accountId` field from a stored `"sync"` row payload. Returns `undefined` when
 * the payload is unreadable so account reconciliation deletes corrupt rows too.
 */
export function parseStoredSyncRowAccountId(payload: string): string | null | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || !isNullableString(raw.accountId)) return undefined;
  return raw.accountId;
}

/**
 * Encodes a sync entry into its stored JSON string, or `null` when it exceeds `MAX_SYNC_ROW_BYTES`.
 */
export function serializeStoredSyncRow(entry: CachedSyncEntry, appVersion: string): string | null {
  if (!entry.cursor) return null;
  const row: StoredSyncRow = {
    build: appVersion,
    accountId: entry.accountId,
    cursor: entry.cursor,
    hasOlder: entry.hasOlder,
    items: entry.state.items,
    meta: entry.state.meta,
  };
  const payload = JSON.stringify(row);
  if (replicaPayloadBytes(payload) > MAX_SYNC_ROW_BYTES) return null;
  return payload;
}

function isCollectionSnapshot(value: unknown): value is SyncCollectionSnapshot<unknown, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "items" in value &&
    Array.isArray((value as { items: unknown }).items) &&
    "meta" in value
  );
}

/** Projects a cached `"sync"` entry into `@getpaseo/client`'s persisted hydration envelope. */
export function toPersistedSyncState(entry: CachedSyncEntry): PersistedSyncState<unknown> {
  return {
    cursor: entry.cursor,
    state: entry.state,
    hasOlder: entry.hasOlder,
  };
}

/**
 * Adapts `ReplicaCache` to `@getpaseo/client`'s `SyncPersistence` interface for one host.
 * `save` and `delete` enqueue synchronously onto `ReplicaCache` so call order per key is preserved
 * before the debounced persist timer flushes.
 */
export function createReplicaSyncPersistence(options: {
  replicaCache: ReplicaCache;
  getServerId: () => string | null | undefined;
  getAccountId: () => string | null;
}): SyncPersistence {
  const { replicaCache, getServerId, getAccountId } = options;
  return {
    load(key) {
      const serverId = getServerId();
      if (!serverId) return null;
      const sync = replicaCache.readSyncRowSync(serverId, key);
      if (sync !== undefined) return sync ? toPersistedSyncState(sync) : null;
      return replicaCache
        .readSyncRow(serverId, key)
        .then((row) => (row ? toPersistedSyncState(row) : null));
    },
    save(key, value) {
      const serverId = getServerId();
      if (!serverId || !isCollectionSnapshot(value.state)) return;
      replicaCache.commitSyncRow(serverId, key, {
        accountId: getAccountId(),
        cursor: value.cursor,
        hasOlder: value.hasOlder,
        state: value.state,
      });
    },
    delete(key) {
      const serverId = getServerId();
      if (!serverId) return;
      replicaCache.deleteSyncRow(serverId, key);
    },
  };
}
