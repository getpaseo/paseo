import { startsNewTurn } from "@/agent-stream/turn-membership";
import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import type {
  AgentCapabilityFlags,
  AgentMetric,
  AgentProvider,
  JsonValue,
  ToolCallTimelineItem,
  UserMessageAuthor,
} from "@getpaseo/protocol/agent-types";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  WorkspaceDescriptorPayload,
  WorkspaceProjectDescriptorPayload,
  WorkspaceScriptPayload,
} from "@getpaseo/protocol/messages";
import type { PluginTimelineData } from "@getpaseo/plugin";
import { ToolCallImageSchema } from "@getpaseo/protocol/raster-image";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  type Agent,
  type AgentTimelineCursorState,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import {
  isUnreconciledLocalUserMessage,
  type AgentToolCallData,
  type StreamItem,
  type TimelinePosition,
  type TodoEntry,
} from "@/types/stream";
import type { UnsettledTurn } from "@/timeline/turn-liveness";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { clearLegacyReplicaCache } from "./legacy-cleanup";
import { createHostMutationTracker } from "./host-mutation-tracker";
import { replicaPayloadBytes } from "./payload-bytes";
import {
  REPLICA_SINGLETON_ROW_ID,
  type ReplicaRow,
  type ReplicaRowChanges,
  type ReplicaRowKey,
  type ReplicaRowKind,
  type ReplicaRowSize,
  type ReplicaRowStore,
} from "./row-store";
import { isDirectoryRow, REPLICA_DIRECTORY_ROW_KINDS } from "./row-store-schema";
import {
  type CachedSyncEntry,
  parseStoredSyncRow,
  parseStoredSyncRowAccountId,
  parseSyncPartitionPrefix,
  serializeStoredSyncRow,
  SYNC_PERSIST_RESOURCES,
  type SyncPersistenceResourceSpec,
} from "./sync-persistence";

export {
  type CachedSyncEntry,
  createReplicaSyncPersistence,
  MAX_SYNC_ROW_BYTES,
  SYNC_PERSIST_RESOURCES,
  type SyncPersistenceResourceSpec,
  toPersistedSyncState,
} from "./sync-persistence";

export type DirectoryReplicaMutation =
  | { kind: "agent"; type: "upsert"; id: string; value: Agent }
  | { kind: "agent"; type: "delete"; id: string }
  | { kind: "workspace"; type: "upsert"; id: string; value: WorkspaceDescriptor }
  | { kind: "workspace"; type: "delete"; id: string }
  | { kind: "project"; type: "upsert"; id: string; value: ProjectDescriptor }
  | { kind: "project"; type: "delete"; id: string };

export interface CachedDirectory {
  agents: Map<string, Agent>;
  workspaces: Map<string, WorkspaceDescriptor>;
  projects: Map<string, ProjectDescriptor>;
  checkpoint?: DirectoryCheckpoint;
}

export interface CachedWorkspace {
  workspace: WorkspaceDescriptor;
  project?: ProjectDescriptor;
}

export interface DirectoryCursor {
  generation: string;
  afterSeq: number;
}

export interface DirectoryCheckpoint {
  projects?: DirectoryCursor;
  workspaces?: DirectoryCursor;
  agents?: DirectoryCursor;
}

export interface CachedTimeline {
  agentId: string;
  items: StreamItem[];
  range: AgentTimelineCursorState | null;
  /** History exists before the first item, on the host or dropped to fit the cache. */
  hasOlder: boolean;
  /** Set when these messages were captured while a turn was open and not yet caught up. */
  unsettledTurn?: UnsettledTurn;
}

const PERSIST_DELAY_MS = 1_000;
const MAX_TIMELINE_ITEMS = 200;
// UTF-8 bytes of one chat's stored payload. A chat that outgrows the host budget would evict every
// other row of its host.
const MAX_TIMELINE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
interface StoredTimelinePosition {
  epoch: string;
  seq: number;
  // COMPAT(timelineRewindOperations): absent on caches written before rows were anchored, added in
  // v0.18.0, remove after 2027-05-25. Such a cache is not restored; the chat loads its tail instead.
  anchorSeq?: number;
}

function isAnchored(position: StoredTimelinePosition | undefined): boolean {
  return position === undefined || position.anchorSeq !== undefined;
}

interface StoredTimelineItemBase {
  id: string;
  timelineCursor?: StoredTimelinePosition;
  turnMetrics?: AgentMetric[];
  // COMPAT(active-turn-membership): absent on caches written before turn membership.
  turnId?: string;
  timestamp: string;
}

type StoredToolCall = ToolCallTimelineItem;

type StoredTimelineItem = StoredTimelineItemBase &
  (
    | {
        kind: "user_message";
        clientMessageId?: string;
        messageId?: string;
        text: string;
        author?: UserMessageAuthor;
      }
    | { kind: "assistant_message"; messageId?: string; text: string }
    | { kind: "thought"; text: string; status: "loading" | "ready" }
    | {
        kind: "todo_list";
        provider: AgentProvider;
        items: TodoEntry[];
        activity: Extract<StreamItem, { kind: "todo_list" }>["activity"];
      }
    | {
        kind: "notification";
        sourceType: "error" | "notification";
        level: "info" | "warning" | "error";
        message: string;
      }
    | {
        kind: "compaction";
        status: "loading" | "completed";
        trigger?: "auto" | "manual";
        preTokens?: number;
      }
    | {
        kind: "provider_switch";
        fromProvider: AgentProvider;
        toProvider: AgentProvider;
        fromModel?: string | null;
        toModel?: string | null;
        fromSessionId?: string | null;
        toSessionId?: string | null;
        context: NonNullable<Extract<StreamItem, { kind: "provider_switch" }>["context"]>;
      }
    | { kind: "tool_call"; provider: AgentProvider; item: StoredToolCall }
    | {
        kind: "plugin";
        pluginId: string;
        pluginItemId: string;
        itemKind: string;
        version: number;
        data: PluginTimelineData;
      }
  );

type StoredAgentTurn =
  | { phase: "idle" }
  | { phase: "open"; turnId: string | null; startedAt: string | null };

interface StoredAgent {
  snapshot: AgentSnapshotPayload;
  turn?: StoredAgentTurn;
  // Null: the agent's workspace belongs to no project. Absent: no placement has arrived yet.
  projectPlacement?: ProjectPlacementPayload | null;
  lastActivityAt: string;
}

type StoredWorkspace = Omit<
  WorkspaceDescriptorPayload,
  "createdAt" | "lastUserMessageAt" | "waitingOn" | "heartbeatCount" | "metadata" | "scripts"
> & {
  createdAt: string | null;
  lastUserMessageAt: string | null;
  background: boolean;
  metadata: Record<string, JsonValue>;
  waitingOn: number | null;
  heartbeatCount: number | null;
  activityAt: null;
  scripts: WorkspaceScriptPayload[];
};

type StoredProject = WorkspaceProjectDescriptorPayload;

// A saved chat is trusted only when this version wrote it. Builds before #15002 could save a chat
// with rows missing, repeated or stuck in an old state, under a range the daemon answers as
// current, so it would never be corrected. Their copies have no version. A rejected chat is read
// from the daemon when it is next opened; no other row kind is touched.
const TIMELINE_VERSION = 1 as const;

interface StoredTimeline {
  version: typeof TIMELINE_VERSION;
  agentId: string;
  items: StoredTimelineItem[];
  range: {
    epoch: string;
    startSeq: number;
    endSeq: number;
    activeSegmentStartSeq?: number;
  } | null;
  hasOlder: boolean;
  unsettledTurn?: { turnId: string | null; startedAt: string | null };
}

interface ReplicaCacheOptions {
  maxBytes?: number;
  clearLegacyCache?: () => Promise<void>;
  appVersion?: string | null;
  syncResources?: ReadonlyMap<string, SyncPersistenceResourceSpec>;
}

/** A timeline within the per-chat budget, as the value to restore and as the payload to store. */
interface EncodedTimeline {
  stored: StoredTimeline;
  payload: string;
}

type StructuredReplicaUpsert =
  | { serverId: string; kind: "agent"; id: string; value: Agent }
  | { serverId: string; kind: "workspace"; id: string; value: WorkspaceDescriptor }
  | { serverId: string; kind: "project"; id: string; value: ProjectDescriptor }
  | { serverId: string; kind: "timeline"; id: string; value: CachedTimeline }
  | { serverId: string; kind: "accounts"; id: string; value: readonly AccessAccountSummary[] }
  | { serverId: string; kind: "sync"; id: string; value: CachedSyncEntry }
  | { serverId: string; kind: "checkpoint"; id: string; value: DirectoryCheckpoint };

// A checkpoint is trusted only when this version wrote it. Earlier writers could store one for a
// directory the cache no longer held: unversioned ones after an overlapping refresh, version 1
// after an eviction, version 2 after another tab evicted the host. Version 3 was written before
// the app received workspaces with no project: the daemon left them out of those responses but
// still advanced the cursor past them, so catching up from it would never send them. Version 4 was
// written before asleep agents persisted modes, controls, options, and runtimeInfo (and before the
// daemon persisted asleep modes and capabilities). Version 5 was written before agents persisted
// pendingPermissions, so catching up from it would omit unchanged waiting agents and lose their
// pending permission alerts. Rejecting them revalidates directory contents once without evicting
// cached rows or timelines.
const DIRECTORY_CHECKPOINT_VERSION = 6;

const PROJECT_KINDS = new Set<string>(["git", "non_git", "directory"]);
const WORKSPACE_KINDS = new Set<string>(["directory", "local_checkout", "checkout", "worktree"]);
const WORKSPACE_STATUSES = new Set<string>([
  "needs_input",
  "failed",
  "running",
  "waiting",
  "attention",
  "done",
]);
const TOOL_CALL_STATUSES = new Set<string>(["running", "completed", "failed", "canceled"]);
const CHECKPOINT_CURSOR_KEYS = new Set<string>(["projects", "workspaces", "agents"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && value.length >= 10 && !Number.isNaN(Date.parse(value));
}

function isNullableIsoDate(value: unknown): value is string | null {
  return value === null || isIsoDate(value);
}

function isOptionalNullableIsoDate(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || isIsoDate(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isDirectoryCursor(value: unknown): value is DirectoryCursor {
  return (
    isRecord(value) && typeof value.generation === "string" && isNonNegativeInt(value.afterSeq)
  );
}

function isStoredTimelinePosition(value: unknown): value is StoredTimelinePosition {
  return (
    isRecord(value) &&
    typeof value.epoch === "string" &&
    isNonNegativeInt(value.seq) &&
    (value.anchorSeq === undefined || isNonNegativeInt(value.anchorSeq))
  );
}

function isStoredToolCallImages(value: unknown): boolean {
  return (
    Array.isArray(value) && value.every((entry) => ToolCallImageSchema.safeParse(entry).success)
  );
}

const TIMELINE_ITEM_CHECKS: Record<
  StoredTimelineItem["kind"],
  (item: Record<string, unknown>) => boolean
> = {
  user_message: (item) => typeof item.text === "string",
  // Reject old caches containing display fragments; refetch the complete source text.
  assistant_message: (item) => typeof item.text === "string" && !("blockGroupId" in item),
  thought: (item) =>
    typeof item.text === "string" && (item.status === "loading" || item.status === "ready"),
  todo_list: (item) =>
    typeof item.provider === "string" && Array.isArray(item.items) && isRecord(item.activity),
  notification: (item) =>
    typeof item.message === "string" &&
    (item.sourceType === "error" || item.sourceType === "notification") &&
    (item.level === "info" || item.level === "warning" || item.level === "error"),
  compaction: (item) => item.status === "loading" || item.status === "completed",
  provider_switch: (item) =>
    typeof item.fromProvider === "string" &&
    typeof item.toProvider === "string" &&
    isRecord(item.context),
  tool_call: (item) =>
    typeof item.provider === "string" &&
    isRecord(item.item) &&
    item.item.type === "tool_call" &&
    typeof item.item.callId === "string" &&
    typeof item.item.name === "string" &&
    typeof item.item.status === "string" &&
    TOOL_CALL_STATUSES.has(item.item.status) &&
    isRecord(item.item.detail) &&
    typeof item.item.detail.type === "string" &&
    (item.item.images === undefined || isStoredToolCallImages(item.item.images)),
  plugin: (item) =>
    typeof item.pluginId === "string" &&
    typeof item.pluginItemId === "string" &&
    typeof item.itemKind === "string" &&
    isPositiveInt(item.version) &&
    "data" in item,
};

function isStoredTimelineKind(kind: string): kind is StoredTimelineItem["kind"] {
  return Object.hasOwn(TIMELINE_ITEM_CHECKS, kind);
}

function isStoredTimelineItem(item: unknown): item is StoredTimelineItem {
  if (
    !isRecord(item) ||
    typeof item.id !== "string" ||
    !isIsoDate(item.timestamp) ||
    (item.turnId !== undefined && typeof item.turnId !== "string") ||
    (item.turnMetrics !== undefined && !Array.isArray(item.turnMetrics)) ||
    (item.timelineCursor !== undefined && !isStoredTimelinePosition(item.timelineCursor)) ||
    typeof item.kind !== "string"
  ) {
    return false;
  }
  return isStoredTimelineKind(item.kind) ? TIMELINE_ITEM_CHECKS[item.kind](item) : false;
}

function isStoredAgentTurn(value: unknown): value is StoredAgentTurn {
  if (!isRecord(value)) return false;
  if (value.phase === "idle") return true;
  if (value.phase === "open") {
    return isNullableString(value.turnId) && isNullableIsoDate(value.startedAt);
  }
  return false;
}

function isStoredProjectPlacement(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isRecord(value) &&
      typeof value.projectKey === "string" &&
      typeof value.projectName === "string" &&
      isRecord(value.checkout))
  );
}

function isStoredActiveTurn(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isRecord(value) && typeof value.turnId === "string" && isNullableIsoDate(value.startedAt))
  );
}

function isStoredAgentSnapshotEnvelope(s: Record<string, unknown>): boolean {
  return (
    typeof s.provider === "string" &&
    typeof s.cwd === "string" &&
    isNullableString(s.model) &&
    typeof s.status === "string" &&
    isIsoDate(s.createdAt) &&
    isIsoDate(s.updatedAt) &&
    isNullableIsoDate(s.lastUserMessageAt) &&
    isOptionalNullableIsoDate(s.attentionTimestamp) &&
    isOptionalNullableIsoDate(s.archivedAt) &&
    isNullableString(s.currentModeId) &&
    isNullableString(s.title) &&
    s.persistence === null
  );
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalRecord(value: unknown): boolean {
  return value === undefined || isRecord(value);
}

function isOptionalArrayOf(value: unknown, check: (entry: unknown) => boolean): boolean {
  return value === undefined || (Array.isArray(value) && value.every(check));
}

function isStoredPermissionAction(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    (value.behavior === "allow" || value.behavior === "deny") &&
    isOptionalString(value.variant) &&
    isOptionalString(value.intent)
  );
}

function isOptionalMcpIdentity(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) && typeof value.server === "string" && typeof value.tool === "string")
  );
}

function isOptionalToolCallDetail(value: unknown): boolean {
  return value === undefined || (isRecord(value) && typeof value.type === "string");
}

function isStoredPendingPermission(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.provider === "string" &&
    typeof value.name === "string" &&
    typeof value.kind === "string" &&
    isOptionalString(value.title) &&
    isOptionalString(value.description) &&
    isOptionalMcpIdentity(value.mcp) &&
    isOptionalRecord(value.input) &&
    isOptionalToolCallDetail(value.detail) &&
    isOptionalArrayOf(value.suggestions, isRecord) &&
    isOptionalArrayOf(value.actions, isStoredPermissionAction) &&
    isOptionalRecord(value.metadata)
  );
}

function isStoredAgentSnapshotCollections(s: Record<string, unknown>): boolean {
  return (
    isRecord(s.capabilities) &&
    Array.isArray(s.availableModes) &&
    Array.isArray(s.pendingPermissions) &&
    s.pendingPermissions.every(isStoredPendingPermission) &&
    isRecord(s.labels) &&
    // Require metadata so older rows invalidate the agent cursor and refetch from the daemon.
    isRecord(s.metadata) &&
    (s.options === undefined || isRecord(s.options)) &&
    (s.controls === undefined || Array.isArray(s.controls)) &&
    (s.runtimeInfo === undefined || isRecord(s.runtimeInfo)) &&
    isStoredActiveTurn(s.activeTurn)
  );
}

function isStoredWorkspaceIdentity(raw: Record<string, unknown>): boolean {
  return (
    isNullableString(raw.projectId) &&
    isNullableString(raw.projectDisplayName) &&
    isNullableString(raw.projectCustomName) &&
    isNullableString(raw.projectCustomIconRevision) &&
    isNullableString(raw.projectRootPath) &&
    (raw.parentWorkspaceId === undefined || typeof raw.parentWorkspaceId === "string") &&
    typeof raw.workspaceDirectory === "string" &&
    (raw.projectKind === null ||
      (typeof raw.projectKind === "string" && PROJECT_KINDS.has(raw.projectKind))) &&
    typeof raw.workspaceKind === "string" &&
    WORKSPACE_KINDS.has(raw.workspaceKind) &&
    typeof raw.name === "string" &&
    isNullableString(raw.title) &&
    isNullableString(raw.pinnedAt)
  );
}

function isNullableDiffStat(value: unknown): boolean {
  return (
    value === null ||
    (isRecord(value) && typeof value.additions === "number" && typeof value.deletions === "number")
  );
}

function isStoredWorkspaceState(raw: Record<string, unknown>): boolean {
  return (
    // Require sort timestamps, background, metadata, waitingOn, and heartbeatCount so older rows
    // invalidate the workspace cursor and refetch from the daemon.
    isNullableIsoDate(raw.createdAt) &&
    isNullableIsoDate(raw.lastUserMessageAt) &&
    isNullableIsoDate(raw.statusEnteredAt) &&
    typeof raw.background === "boolean" &&
    (raw.labels === undefined || Array.isArray(raw.labels)) &&
    isRecord(raw.metadata) &&
    typeof raw.status === "string" &&
    WORKSPACE_STATUSES.has(raw.status) &&
    (raw.waitingOn === null || isNonNegativeInt(raw.waitingOn)) &&
    (raw.heartbeatCount === null || isNonNegativeInt(raw.heartbeatCount)) &&
    raw.activityAt === null &&
    isNullableString(raw.archivingAt) &&
    isNullableDiffStat(raw.diffStat) &&
    Array.isArray(raw.scripts) &&
    raw.scripts.every(isRecord)
  );
}

function serializeDirectoryCheckpoint(cursors: DirectoryCheckpoint) {
  return { version: DIRECTORY_CHECKPOINT_VERSION, cursors };
}

function deserializeDirectoryCheckpoint(payload: string): DirectoryCheckpoint {
  const raw: unknown = JSON.parse(payload);
  if (!isRecord(raw) || raw.version !== DIRECTORY_CHECKPOINT_VERSION || !isRecord(raw.cursors)) {
    throw new Error("Invalid replica checkpoint payload");
  }
  for (const [key, value] of Object.entries(raw.cursors)) {
    if (!CHECKPOINT_CURSOR_KEYS.has(key) || (value !== undefined && !isDirectoryCursor(value))) {
      throw new Error("Invalid replica checkpoint cursor");
    }
  }
  return raw.cursors as DirectoryCheckpoint;
}

function parseStoredAgent(payload: string, expectedId: string): StoredAgent {
  const raw: unknown = JSON.parse(payload);
  if (
    !isRecord(raw) ||
    !isRecord(raw.snapshot) ||
    !isIsoDate(raw.lastActivityAt) ||
    (raw.turn !== undefined && !isStoredAgentTurn(raw.turn)) ||
    !isStoredProjectPlacement(raw.projectPlacement)
  ) {
    throw new Error("Invalid replica agent payload");
  }
  if (raw.snapshot.id !== expectedId) throw new Error("Replica agent row id mismatch");
  if (
    !isStoredAgentSnapshotEnvelope(raw.snapshot) ||
    !isStoredAgentSnapshotCollections(raw.snapshot)
  ) {
    throw new Error("Invalid replica agent snapshot");
  }
  return raw as unknown as StoredAgent;
}

function parseStoredWorkspace(payload: string, expectedId: string): StoredWorkspace {
  const raw: unknown = JSON.parse(payload);
  if (!isRecord(raw)) throw new Error("Invalid replica workspace payload");
  if (raw.id !== expectedId) throw new Error("Replica workspace row id mismatch");
  if (!isStoredWorkspaceIdentity(raw) || !isStoredWorkspaceState(raw)) {
    throw new Error("Invalid replica workspace payload");
  }
  return raw as unknown as StoredWorkspace;
}

function parseStoredProject(payload: string, expectedId: string): StoredProject {
  const raw: unknown = JSON.parse(payload);
  if (!isRecord(raw)) throw new Error("Invalid replica project payload");
  if (raw.projectId !== expectedId) throw new Error("Replica project row id mismatch");
  if (
    typeof raw.projectDisplayName !== "string" ||
    !isNullableString(raw.projectCustomName) ||
    !isNullableString(raw.projectCustomIconRevision) ||
    typeof raw.projectRootPath !== "string" ||
    typeof raw.projectKind !== "string" ||
    !PROJECT_KINDS.has(raw.projectKind)
  ) {
    throw new Error("Invalid replica project payload");
  }
  return raw as unknown as StoredProject;
}

function parseStoredTimeline(payload: string): StoredTimeline {
  const raw: unknown = JSON.parse(payload);
  if (
    !isRecord(raw) ||
    raw.version !== TIMELINE_VERSION ||
    typeof raw.agentId !== "string" ||
    typeof raw.hasOlder !== "boolean" ||
    !Array.isArray(raw.items) ||
    !raw.items.every(isStoredTimelineItem)
  ) {
    throw new Error("Invalid replica timeline payload");
  }
  if (
    raw.range !== null &&
    (!isRecord(raw.range) ||
      typeof raw.range.epoch !== "string" ||
      !isNonNegativeInt(raw.range.startSeq) ||
      !isNonNegativeInt(raw.range.endSeq) ||
      (raw.range.activeSegmentStartSeq !== undefined &&
        !isNonNegativeInt(raw.range.activeSegmentStartSeq)))
  ) {
    throw new Error("Invalid replica timeline range");
  }
  if (
    raw.unsettledTurn !== undefined &&
    (!isRecord(raw.unsettledTurn) ||
      !isNullableString(raw.unsettledTurn.turnId) ||
      !isNullableIsoDate(raw.unsettledTurn.startedAt))
  ) {
    throw new Error("Invalid replica timeline unsettled turn");
  }
  return raw as unknown as StoredTimeline;
}

function deserializeTimeline(stored: StoredTimeline | null): CachedTimeline | null {
  if (!stored) {
    return null;
  }
  // A rewind retires rows by anchor, so an unanchored row could not be retired.
  if (!stored.items.every((item) => isAnchored(item.timelineCursor))) {
    return null;
  }
  return {
    agentId: stored.agentId,
    items: stored.items.map(deserializeTimelineItem),
    range: stored.range,
    hasOlder: stored.hasOlder,
    ...(stored.unsettledTurn
      ? {
          unsettledTurn: {
            turnId: stored.unsettledTurn.turnId,
            startedAt: stored.unsettledTurn.startedAt
              ? new Date(stored.unsettledTurn.startedAt)
              : null,
          },
        }
      : {}),
  };
}

function timelineBase(item: StreamItem) {
  return {
    id: item.id,
    ...(item.timelineCursor ? { timelineCursor: item.timelineCursor } : {}),
    ...(item.turnId ? { turnId: item.turnId } : {}),
    ...(item.turnMetrics ? { turnMetrics: item.turnMetrics } : {}),
    timestamp: item.timestamp.toISOString(),
  };
}

function serializeAgentToolCall(data: AgentToolCallData): StoredToolCall {
  const base = {
    type: "tool_call" as const,
    callId: data.callId,
    name: data.name,
    detail: data.detail,
    ...(data.images !== undefined ? { images: data.images } : {}),
    ...(data.mcp ? { mcp: data.mcp } : {}),
    ...(data.metadata ? { metadata: data.metadata } : {}),
    ...(data.agentMessage ? { agentMessage: data.agentMessage } : {}),
  };
  switch (data.status) {
    case "running":
    case "completed":
    case "canceled":
      return { ...base, status: data.status, error: null };
    case "failed":
      return { ...base, status: data.status, error: data.error };
  }
}

function serializeProviderSwitchItem(
  base: ReturnType<typeof timelineBase>,
  item: Extract<StreamItem, { kind: "provider_switch" }>,
): StoredTimelineItem | null {
  if (!item.context || item.pendingClientMessageId !== undefined) {
    return null;
  }
  return {
    ...base,
    kind: item.kind,
    fromProvider: item.fromProvider,
    toProvider: item.toProvider,
    ...(item.fromModel !== undefined ? { fromModel: item.fromModel } : {}),
    ...(item.toModel !== undefined ? { toModel: item.toModel } : {}),
    ...(item.fromSessionId !== undefined ? { fromSessionId: item.fromSessionId } : {}),
    ...(item.toSessionId !== undefined ? { toSessionId: item.toSessionId } : {}),
    context: item.context,
  };
}

function serializeTimelineItem(item: StreamItem): StoredTimelineItem | null {
  const base = timelineBase(item);
  switch (item.kind) {
    case "user_message":
      return {
        ...base,
        kind: item.kind,
        ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
        ...(item.messageId ? { messageId: item.messageId } : {}),
        text: item.text,
        ...(item.author ? { author: item.author } : {}),
      };
    case "assistant_message":
      return {
        ...base,
        kind: item.kind,
        ...(item.messageId ? { messageId: item.messageId } : {}),
        text: item.text,
      };
    case "thought":
      return { ...base, kind: item.kind, text: item.text, status: item.status };
    case "todo_list":
      return {
        ...base,
        kind: item.kind,
        provider: item.provider,
        items: item.items,
        activity: item.activity,
      };
    case "notification":
      return {
        ...base,
        kind: item.kind,
        sourceType: item.sourceType,
        level: item.level,
        message: item.message,
      };
    case "compaction":
      return {
        ...base,
        kind: item.kind,
        status: item.status,
        ...(item.trigger ? { trigger: item.trigger } : {}),
        ...(item.preTokens !== undefined ? { preTokens: item.preTokens } : {}),
      };
    case "provider_switch":
      return serializeProviderSwitchItem(base, item);
    case "tool_call":
      if (item.payload.source !== "agent") return null;
      return {
        ...base,
        kind: item.kind,
        provider: item.payload.data.provider,
        item: serializeAgentToolCall(item.payload.data),
      };
    case "plugin":
      return {
        ...base,
        kind: item.kind,
        pluginId: item.pluginId,
        pluginItemId: item.pluginItemId,
        itemKind: item.itemKind,
        version: item.version,
        data: item.data,
      };
    // A folded turn's summary row is presentation, not timeline.
    case "turn_summary":
      return null;
  }
}

function anchoredPosition(position: StoredTimelinePosition | undefined): {
  timelineCursor?: TimelinePosition;
} {
  if (!position || position.anchorSeq === undefined) return {};
  return {
    timelineCursor: { epoch: position.epoch, seq: position.seq, anchorSeq: position.anchorSeq },
  };
}

function deserializeTimelineItem(item: StoredTimelineItem): StreamItem {
  if (item.kind === "plugin") {
    return {
      id: item.id,
      ...anchoredPosition(item.timelineCursor),
      ...(item.turnId ? { turnId: item.turnId } : {}),
      ...(item.turnMetrics ? { turnMetrics: item.turnMetrics } : {}),
      timestamp: new Date(item.timestamp),
      kind: item.kind,
      pluginId: item.pluginId,
      pluginItemId: item.pluginItemId,
      itemKind: item.itemKind,
      version: item.version,
      data: item.data,
    };
  }
  return deserializeBuiltinTimelineItem(item);
}

// COMPAT(userMessageRowId): added in v0.18.2, remove after 2027-06-01.
// Earlier builds stored batched user rows under the shared provider messageId instead of clientMessageId.
function storedUserMessageRowId(
  item: Extract<StoredTimelineItem, { kind: "user_message" }>,
): string {
  return item.clientMessageId && item.id === item.messageId ? item.clientMessageId : item.id;
}

function deserializeProviderSwitchItem(
  base: { id: string; timelineCursor?: TimelinePosition; turnId?: string; timestamp: Date },
  item: Extract<StoredTimelineItem, { kind: "provider_switch" }>,
): StreamItem {
  return {
    ...base,
    kind: item.kind,
    fromProvider: item.fromProvider,
    toProvider: item.toProvider,
    ...(item.fromModel !== undefined ? { fromModel: item.fromModel } : {}),
    ...(item.toModel !== undefined ? { toModel: item.toModel } : {}),
    ...(item.fromSessionId !== undefined ? { fromSessionId: item.fromSessionId } : {}),
    ...(item.toSessionId !== undefined ? { toSessionId: item.toSessionId } : {}),
    context: item.context,
  };
}

function deserializeBuiltinTimelineItem(
  item: Exclude<StoredTimelineItem, { kind: "plugin" }>,
): StreamItem {
  const base = {
    id: item.id,
    ...anchoredPosition(item.timelineCursor),
    ...(item.turnId ? { turnId: item.turnId } : {}),
    ...(item.turnMetrics ? { turnMetrics: item.turnMetrics } : {}),
    timestamp: new Date(item.timestamp),
  };
  switch (item.kind) {
    case "user_message":
      return {
        ...base,
        id: storedUserMessageRowId(item),
        kind: item.kind,
        ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
        ...(item.messageId ? { messageId: item.messageId } : {}),
        text: item.text,
        ...(item.author ? { author: item.author } : {}),
      };
    case "assistant_message":
      return {
        ...base,
        kind: item.kind,
        ...(item.messageId ? { messageId: item.messageId } : {}),
        text: item.text,
      };
    case "thought":
      return { ...base, kind: item.kind, text: item.text, status: item.status };
    case "todo_list":
      return {
        ...base,
        kind: item.kind,
        provider: item.provider,
        items: item.items,
        activity: item.activity,
      };
    case "notification":
      return {
        ...base,
        kind: item.kind,
        sourceType: item.sourceType,
        level: item.level,
        message: item.message,
      };
    case "compaction":
      return {
        ...base,
        kind: item.kind,
        status: item.status,
        ...(item.trigger ? { trigger: item.trigger } : {}),
        ...(item.preTokens !== undefined ? { preTokens: item.preTokens } : {}),
      };
    case "provider_switch":
      return deserializeProviderSwitchItem(base, item);
    case "tool_call":
      return {
        ...base,
        kind: item.kind,
        payload: { source: "agent", data: deserializeAgentToolCall(item) },
      };
  }
}

function deserializeAgentToolCall(
  stored: Extract<StoredTimelineItem, { kind: "tool_call" }>,
): AgentToolCallData {
  const tool = stored.item;
  return {
    provider: stored.provider,
    callId: tool.callId,
    name: tool.name,
    status: tool.status,
    error: tool.error,
    detail: tool.detail,
    ...(tool.images !== undefined ? { images: tool.images } : {}),
    ...(tool.mcp ? { mcp: tool.mcp } : {}),
    ...(tool.metadata ? { metadata: tool.metadata } : {}),
    ...(tool.agentMessage ? { agentMessage: tool.agentMessage } : {}),
  };
}

function serializeAgentTurn(agent: Agent): NonNullable<StoredAgent["turn"]> {
  if (agent.turn.phase !== "open") return { phase: "idle" };
  return {
    phase: "open",
    turnId: agent.turn.turnId,
    startedAt: agent.turn.startedAt?.toISOString() ?? null,
  };
}

function serializeAgentCapabilities(capabilities: Agent["capabilities"]): AgentCapabilityFlags {
  return {
    supportsStreaming: capabilities.supportsStreaming,
    supportsSessionPersistence: capabilities.supportsSessionPersistence,
    ...(capabilities.supportsSessionListing !== undefined
      ? { supportsSessionListing: capabilities.supportsSessionListing }
      : {}),
    supportsDynamicModes: capabilities.supportsDynamicModes,
    supportsMcpServers: capabilities.supportsMcpServers,
    supportsReasoningStream: capabilities.supportsReasoningStream,
    supportsToolInvocations: capabilities.supportsToolInvocations,
    ...(capabilities.supportsRewindConversation !== undefined
      ? { supportsRewindConversation: capabilities.supportsRewindConversation }
      : {}),
    ...(capabilities.supportsRewindFiles !== undefined
      ? { supportsRewindFiles: capabilities.supportsRewindFiles }
      : {}),
    ...(capabilities.supportsRewindBoth !== undefined
      ? { supportsRewindBoth: capabilities.supportsRewindBoth }
      : {}),
  };
}

function serializeActiveTurn(turn: Agent["turn"]): Pick<StoredAgent["snapshot"], "activeTurn"> {
  if (turn.phase !== "open" || !turn.turnId) return {};
  return {
    activeTurn: {
      turnId: turn.turnId,
      startedAt: turn.startedAt?.toISOString() ?? null,
    },
  };
}

function serializeAgent(agent: Agent): StoredAgent {
  const snapshot = {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    model: agent.model,
    ...(agent.options !== undefined ? { options: agent.options } : {}),
    ...(agent.controls !== undefined ? { controls: agent.controls } : {}),
    thinkingOptionId: agent.thinkingOptionId ?? null,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt?.toISOString() ?? null,
    status: agent.status,
    ...serializeActiveTurn(agent.turn),
    capabilities: serializeAgentCapabilities(agent.capabilities),
    currentModeId: agent.currentModeId,
    availableModes: agent.availableModes,
    pendingPermissions: agent.pendingPermissions,
    persistence: null,
    ...(agent.runtimeInfo !== undefined ? { runtimeInfo: agent.runtimeInfo } : {}),
    ...(agent.lastError ? { lastError: agent.lastError } : {}),
    title: agent.title,
    labels: agent.labels,
    metadata: agent.metadata ?? {},
    ...(agent.background ? { background: true } : {}),
    requiresAttention: agent.requiresAttention ?? false,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp?.toISOString() ?? null,
    archivedAt: agent.archivedAt?.toISOString() ?? null,
  };
  return {
    snapshot,
    turn: serializeAgentTurn(agent),
    projectPlacement: agent.projectPlacement,
    lastActivityAt: agent.lastActivityAt.toISOString(),
  };
}

function deserializeAgent(serverId: string, stored: StoredAgent): Agent {
  const normalized = normalizeAgentSnapshot(stored.snapshot, serverId);
  let turn = normalized.turn;
  if (stored.turn?.phase === "idle") turn = { phase: "idle", cancellationRequestId: null };
  if (stored.turn?.phase === "open") {
    turn = {
      phase: "open",
      turnId: stored.turn.turnId,
      startedAt: stored.turn.startedAt ? new Date(stored.turn.startedAt) : null,
      cancellationRequestId: null,
    };
  }
  return {
    ...normalized,
    turn,
    lastActivityAt: new Date(stored.lastActivityAt),
    projectPlacement: stored.projectPlacement,
  };
}

function restoreWorkspace(stored: StoredWorkspace): WorkspaceDescriptor {
  return normalizeWorkspaceDescriptor({
    ...stored,
    createdAt: stored.createdAt ?? undefined,
    waitingOn: stored.waitingOn ?? undefined,
    heartbeatCount: stored.heartbeatCount ?? undefined,
  });
}

function serializeWorkspace(workspace: WorkspaceDescriptor): StoredWorkspace {
  return {
    parentWorkspaceId: workspace.parentWorkspaceId,
    createdAt: workspace.createdAt?.toISOString() ?? null,
    lastUserMessageAt: workspace.lastUserMessageAt?.toISOString() ?? null,
    id: workspace.id,
    projectId: workspace.projectId,
    projectDisplayName: workspace.projectDisplayName,
    projectCustomName: workspace.projectCustomName ?? null,
    projectCustomIconRevision: workspace.projectCustomIconRevision ?? null,
    projectRootPath: workspace.projectRootPath,
    workspaceDirectory: workspace.workspaceDirectory,
    worktreeSlug: workspace.worktreeSlug,
    projectKind: workspace.projectKind,
    workspaceKind: workspace.workspaceKind,
    background: workspace.background ?? false,
    name: workspace.name,
    title: workspace.title ?? null,
    branch: workspace.branch ?? null,
    pinnedAt: workspace.pinnedAt ?? null,
    labels: workspace.labels,
    metadata: workspace.metadata ?? {},
    status: workspace.status,
    statusEnteredAt: workspace.statusEnteredAt?.toISOString() ?? null,
    waitingOn: workspace.waitingOn ?? null,
    heartbeatCount: workspace.heartbeatCount ?? null,
    activityAt: null,
    archivingAt: workspace.archivingAt,
    diffStat: workspace.diffStat,
    scripts: workspace.scripts.map((script) => ({
      scriptName: script.scriptName,
      type: script.type,
      hostname: script.hostname,
      port: script.port,
      ...(script.localProxyUrl !== undefined ? { localProxyUrl: script.localProxyUrl } : {}),
      ...(script.publicProxyUrl !== undefined ? { publicProxyUrl: script.publicProxyUrl } : {}),
      proxyUrl: script.proxyUrl,
      ...(script.tunnel !== undefined ? { tunnel: script.tunnel } : {}),
      lifecycle: script.lifecycle,
      health: script.health,
      exitCode: script.exitCode,
      terminalId: script.terminalId,
    })),
    gitRuntime: workspace.gitRuntime,
    githubRuntime: workspace.githubRuntime,
    forge: workspace.forge,
    forgeWeb: workspace.forgeWeb,
  };
}

function serializeProject(project: ProjectDescriptor): StoredProject {
  return {
    projectId: project.projectId,
    ...(project.projectKey ? { projectKey: project.projectKey } : {}),
    projectDisplayName: project.projectDisplayName,
    projectCustomName: project.projectCustomName,
    projectCustomIconRevision: project.projectCustomIconRevision ?? null,
    projectIconRevision: project.projectIconRevision,
    projectRootPath: project.projectRootPath,
    projectKind: project.projectKind,
  };
}

function isTimelineItemStoredLosslessly(item: StreamItem): boolean {
  switch (item.kind) {
    case "user_message":
      return (item.images?.length ?? 0) === 0 && (item.attachments?.length ?? 0) === 0;
    case "tool_call":
      return item.payload.source === "agent";
    default:
      return true;
  }
}

/** The range a restored copy of every item may claim, or null when the copy is for display only. */
function storableRange(timeline: CachedTimeline, items: StreamItem[]): StoredTimeline["range"] {
  const range = timeline.range;
  if (range === null || range.retainedRanges !== undefined) return null;
  const covered = items.every(
    (item) =>
      isTimelineItemStoredLosslessly(item) &&
      item.timelineCursor?.epoch === range.epoch &&
      item.timelineCursor.seq >= range.startSeq &&
      item.timelineCursor.seq <= range.endSeq,
  );
  if (!covered || !items.some((item) => item.timelineCursor?.seq === range.endSeq)) return null;
  return {
    epoch: range.epoch,
    startSeq: range.startSeq,
    endSeq: range.endSeq,
    ...(range.activeSegmentStartSeq !== undefined
      ? { activeSegmentStartSeq: range.activeSegmentStartSeq }
      : {}),
  };
}

/** Everything a stored timeline holds except its items, which are appended as the last key. */
function encodeTimelineEnvelope(
  timeline: CachedTimeline,
  coverage: Pick<StoredTimeline, "range" | "hasOlder">,
) {
  const fields = {
    version: TIMELINE_VERSION,
    agentId: timeline.agentId,
    ...coverage,
    ...(timeline.unsettledTurn
      ? {
          unsettledTurn: {
            turnId: timeline.unsettledTurn.turnId,
            startedAt: timeline.unsettledTurn.startedAt?.toISOString() ?? null,
          },
        }
      : {}),
  };
  const opening = `${JSON.stringify(fields).slice(0, -1)},"items":[`;
  return { fields, opening, bytes: replicaPayloadBytes(`${opening}]}`) };
}

/** Encodes items from the newest back, until the row or byte budget is spent. */
function encodeNewestItems(items: StreamItem[], maxBytes: number) {
  const encoded: Array<{ item: StoredTimelineItem; json: string }> = [];
  let bytes = 0;
  let start = items.length;
  while (start > 0 && encoded.length < MAX_TIMELINE_ITEMS) {
    const item = serializeTimelineItem(items[start - 1]);
    if (item) {
      const json = JSON.stringify(item);
      const separatorBytes = encoded.length > 0 ? 1 : 0;
      const itemBytes = replicaPayloadBytes(json) + separatorBytes;
      if (bytes + itemBytes > maxBytes) break;
      encoded.push({ item, json });
      bytes += itemBytes;
    }
    start -= 1;
  }
  return { encoded: encoded.toReversed(), bytes, reachesOldest: start === 0 };
}

function encodeTimeline(
  envelope: ReturnType<typeof encodeTimelineEnvelope>,
  encoded: ReturnType<typeof encodeNewestItems>["encoded"],
): EncodedTimeline {
  return {
    stored: { ...envelope.fields, items: encoded.map(({ item }) => item) },
    payload: `${envelope.opening}${encoded.map(({ json }) => json).join(",")}]}`,
  };
}

/** Null when not even the newest item fits the per-chat budget. */
function serializeTimeline(timeline: CachedTimeline): EncodedTimeline | null {
  const items = timeline.items.filter(
    (item) => item.kind !== "user_message" || !isUnreconciledLocalUserMessage(item),
  );
  // Size the display-only tail first. A certified suffix must also pay for its range.
  const trimmed = encodeTimelineEnvelope(timeline, { range: null, hasOlder: true });
  const newest = encodeNewestItems(items, MAX_TIMELINE_BYTES - trimmed.bytes);
  if (newest.reachesOldest) {
    const storedEveryItem = newest.encoded.length === items.length;
    const whole = encodeTimelineEnvelope(timeline, {
      range: storedEveryItem ? storableRange(timeline, items) : null,
      hasOlder: timeline.hasOlder,
    });
    if (whole.bytes + newest.bytes <= MAX_TIMELINE_BYTES) {
      return encodeTimeline(whole, newest.encoded);
    }
  }
  // Every item may fit beside the smaller envelope only: drop one so that envelope holds.
  const kept = newest.reachesOldest ? newest.encoded.slice(1) : newest.encoded;

  const range = storableRange(timeline, items);
  if (range && kept.length > 0) {
    const floor = items.length - kept.length;
    let omittedEnd = -1;
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      const seq = item.timelineCursor!.seq;

      const priorEnd = omittedEnd;
      omittedEnd = Math.max(omittedEnd, seq);
      if (
        index < floor ||
        priorEnd >= seq ||
        item.kind !== "user_message" ||
        !startsNewTurn(item, items[index - 1] ?? null)
      )
        continue;
      const suffix = items.slice(index);
      if (
        suffix.some((row) => row.timelineCursor!.anchorSeq < seq) ||
        !suffix.some((row) => row.timelineCursor!.seq === range.endSeq)
      )
        continue;
      const envelope = encodeTimelineEnvelope(timeline, {
        range: { ...range, startSeq: seq },
        hasOlder: true,
      });
      const copy = encodeTimeline(envelope, kept.slice(index - floor));
      if (replicaPayloadBytes(copy.payload) <= MAX_TIMELINE_BYTES) return copy;
    }
  }
  return kept.length > 0 ? encodeTimeline(trimmed, kept) : null;
}

function rowKey(key: Pick<ReplicaRowKey, "kind" | "id">): string {
  return `${key.kind}\u0000${key.id}`;
}

function pendingRowKey(key: ReplicaRowKey): string {
  return `${key.serverId}\u0000${rowKey(key)}`;
}

// A write is sized twice, once to fit the budget and once when it is stored. Sizing walks the
// whole payload, so each written row is measured once.
const writtenRowSizes = new WeakMap<ReplicaRow, ReplicaRowSize>();

function rowSize(row: ReplicaRow): ReplicaRowSize {
  let size = writtenRowSizes.get(row);
  if (!size) {
    size = {
      serverId: row.serverId,
      kind: row.kind,
      id: row.id,
      bytes: replicaPayloadBytes(row.payload),
    };
    writtenRowSizes.set(row, size);
  }
  return size;
}

function sumBytes(rows: Iterable<ReplicaRowSize>): number {
  let bytes = 0;
  for (const row of rows) bytes += row.bytes;
  return bytes;
}

function parseTimelineRow(row: ReplicaRow, agentId: string): CachedTimeline | null {
  const stored = parseStoredTimeline(row.payload);
  if (stored.agentId !== agentId) return null;
  return deserializeTimeline(stored);
}

function parseAccountsRow(row: ReplicaRow): readonly AccessAccountSummary[] {
  const raw: unknown = JSON.parse(row.payload);
  if (
    !isRecord(raw) ||
    !Array.isArray(raw.accounts) ||
    !raw.accounts.every(
      (account) =>
        isRecord(account) &&
        typeof account.id === "string" &&
        typeof account.service === "boolean" &&
        typeof account.label === "string" &&
        isNullableString(account.avatarRevision),
    )
  ) {
    throw new Error("Invalid replica accounts payload");
  }
  return raw.accounts as AccessAccountSummary[];
}

interface DirectoryReadAccumulator {
  agents: Map<string, Agent>;
  workspaces: Map<string, WorkspaceDescriptor>;
  projects: Map<string, ProjectDescriptor>;
  checkpoint?: DirectoryCheckpoint;
}

interface PendingReplicaBatch {
  upserts: Map<string, StructuredReplicaUpsert>;
  deletes: Map<string, ReplicaRowKey>;
  baselines: Set<string>;
}

function createPendingBatch(): PendingReplicaBatch {
  return { upserts: new Map(), deletes: new Map(), baselines: new Set() };
}

function isPendingBatchEmpty(batch: PendingReplicaBatch): boolean {
  return batch.upserts.size === 0 && batch.deletes.size === 0 && batch.baselines.size === 0;
}

function dropBatchHost(batch: PendingReplicaBatch, serverId: string): void {
  batch.baselines.delete(serverId);
  for (const [key, row] of batch.upserts) {
    if (row.serverId === serverId) batch.upserts.delete(key);
  }
  for (const [key, row] of batch.deletes) {
    if (row.serverId === serverId) batch.deletes.delete(key);
  }
}

function hasBatchChangesForRead(batch: PendingReplicaBatch, read: ReplicaRead): boolean {
  if (batch.baselines.has(read.serverId) && read.kinds.some((kind) => isDirectoryRow({ kind }))) {
    return true;
  }
  for (const row of batch.upserts.values()) {
    if (matchesReplicaRead(read, row)) return true;
  }
  for (const row of batch.deletes.values()) {
    if (matchesReplicaRead(read, row)) return true;
  }
  return false;
}

function hasBatchHostChanges(batch: PendingReplicaBatch, serverId: string): boolean {
  if (batch.baselines.has(serverId)) return true;
  for (const row of batch.upserts.values()) {
    if (row.serverId === serverId) return true;
  }
  for (const row of batch.deletes.values()) {
    if (row.serverId === serverId) return true;
  }
  return false;
}

function applyDirectoryRow(
  serverId: string,
  row: ReplicaRow,
  result: DirectoryReadAccumulator,
): void {
  switch (row.kind) {
    case "agent": {
      result.agents.set(row.id, deserializeAgent(serverId, parseStoredAgent(row.payload, row.id)));
      return;
    }
    case "workspace": {
      result.workspaces.set(row.id, restoreWorkspace(parseStoredWorkspace(row.payload, row.id)));
      return;
    }
    case "project": {
      result.projects.set(
        row.id,
        normalizeProjectDescriptor(parseStoredProject(row.payload, row.id)),
      );
      return;
    }
    case "checkpoint":
      if (row.id !== REPLICA_SINGLETON_ROW_ID) {
        throw new Error("Replica checkpoint row id mismatch");
      }
      result.checkpoint = deserializeDirectoryCheckpoint(row.payload);
      return;
    default:
      return;
  }
}

function directoryEntityForRow(row: ReplicaRow): keyof DirectoryCheckpoint | undefined {
  if (row.kind === "agent") return "agents";
  if (row.kind === "workspace") return "workspaces";
  if (row.kind === "project") return "projects";
  return undefined;
}

interface ReplicaRead {
  serverId: string;
  kinds: readonly ReplicaRowKind[];
  ids?: readonly string[];
  invalidated: boolean;
}

function matchesReplicaRead(read: ReplicaRead, row: ReplicaRowKey): boolean {
  return (
    read.serverId === row.serverId &&
    read.kinds.includes(row.kind) &&
    (!read.ids || read.ids.includes(row.id))
  );
}

export class ReplicaCache {
  private readonly activeServerIds = new Set<string>();
  private readonly activeReads = new Set<ReplicaRead>();
  // Key and size of every stored row, by host. Payloads stay in the row store.
  private readonly storedRows = new Map<string, Map<string, ReplicaRowSize>>();
  private readonly hostBytes = new Map<string, number>();
  private readonly hostWriteOrder = new Map<string, true>();
  // Insertion-ordered map of `"sync"` row keys written during this session (oldest first).
  private readonly syncWriteOrder = new Map<string, ReplicaRowKey>();
  // Confirmed handshake account per host; reads reject rows from any other account.
  private readonly syncAccountByServer = new Map<string, string | null>();
  private pending = createPendingBatch();
  // Drained batch held only while a persist() write executes, so sync/async reads see in-flight
  // changes without blocking on unrelated keys or retaining payloads after flush.
  private inFlightBatch: PendingReplicaBatch | null = null;
  private readonly hostMutations = createHostMutationTracker();
  // Hosts whose stored directory was evicted. Only a baseline stores their directory again.
  private readonly invalidatedHosts = new Set<string>();
  private readonly maxBytes: number;
  private readonly appVersion: string;
  private readonly syncResources: ReadonlyMap<string, SyncPersistenceResourceSpec>;
  private totalBytes = 0;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private preparePromise: Promise<void> | null = null;
  private storePrepared = false;
  private storedIndexPromise: Promise<void> | null = null;
  private storedIndexLoaded = false;

  constructor(
    private readonly rowStore: ReplicaRowStore,
    options: ReplicaCacheOptions = {},
  ) {
    this.maxBytes = Math.max(options.maxBytes ?? MAX_CACHE_BYTES, 0);
    this.clearLegacyCache = options.clearLegacyCache ?? clearLegacyReplicaCache;
    this.appVersion = options.appVersion ?? "";
    this.syncResources = options.syncResources ?? SYNC_PERSIST_RESOURCES;
  }

  private readonly clearLegacyCache: () => Promise<void>;

  async readAgent(serverId: string, agentId: string): Promise<Agent | undefined> {
    const rows = await this.readRows(serverId, ["agent"], [agentId]);
    const row = rows[0];
    if (!row) return undefined;
    try {
      return deserializeAgent(serverId, parseStoredAgent(row.payload, row.id));
    } catch {
      await this.deleteInvalidRow(row);
      return undefined;
    }
  }

  async readWorkspace(serverId: string, workspaceId: string): Promise<CachedWorkspace | undefined> {
    const workspaceRow = (await this.readRows(serverId, ["workspace"], [workspaceId]))[0];
    if (!workspaceRow) return undefined;
    let workspace: WorkspaceDescriptor;
    try {
      workspace = restoreWorkspace(parseStoredWorkspace(workspaceRow.payload, workspaceRow.id));
    } catch {
      await this.deleteInvalidRow(workspaceRow);
      return undefined;
    }

    if (workspace.projectId === null) {
      return { workspace };
    }
    let project: ProjectDescriptor | undefined;
    const projectRow = (await this.readRows(serverId, ["project"], [workspace.projectId]))[0];
    if (projectRow) {
      try {
        project = normalizeProjectDescriptor(parseStoredProject(projectRow.payload, projectRow.id));
      } catch {
        await this.deleteInvalidRow(projectRow);
      }
    }

    return { workspace, ...(project ? { project } : {}) };
  }

  async readDirectory(serverId: string): Promise<CachedDirectory> {
    const rows = await this.readRows(serverId, REPLICA_DIRECTORY_ROW_KINDS);
    const result: DirectoryReadAccumulator = {
      agents: new Map(),
      workspaces: new Map(),
      projects: new Map(),
    };
    const invalidEntities = new Set<keyof DirectoryCheckpoint>();
    const invalidRows: ReplicaRow[] = [];
    for (const row of rows) {
      try {
        applyDirectoryRow(serverId, row, result);
      } catch {
        const invalidEntity = directoryEntityForRow(row);
        if (invalidEntity) invalidEntities.add(invalidEntity);
        invalidRows.push(row);
      }
    }
    if (result.checkpoint && invalidEntities.size > 0) {
      result.checkpoint = { ...result.checkpoint };
      for (const entity of invalidEntities) delete result.checkpoint[entity];
    }
    if (invalidRows.length > 0) {
      await this.repairInvalidDirectoryRows(serverId, invalidRows, result.checkpoint);
    }
    return result;
  }

  async readTimeline(serverId: string, agentId: string): Promise<CachedTimeline | undefined> {
    const rows = await this.readRows(serverId, ["timeline"], [agentId]);
    const row = rows[0];
    if (!row) return undefined;
    try {
      return parseTimelineRow(row, agentId) ?? undefined;
    } catch {
      await this.deleteInvalidRow(row);
      return undefined;
    }
  }

  /**
   * Reads a cached timeline synchronously without retaining payloads in memory. Returns:
   * - `CachedTimeline` when present in pending writes or SQLite,
   * - `null` when definitely absent (removed host, pending delete, or SQLite miss),
   * - `undefined` when unavailable (store not open, no sync read support, host mutation in flight,
   *   store returned `undefined` / threw, or stored row is unreadable) so callers fall back to
   *   `readTimeline()`.
   */
  readTimelineSync(serverId: string, agentId: string): CachedTimeline | null | undefined {
    return this.readRowSync(
      { serverId, kind: "timeline", id: agentId },
      (row) => (row.kind === "timeline" ? this.parsePendingTimeline(row.value) : undefined),
      (row) => parseTimelineRow(row, agentId) ?? undefined,
    );
  }

  /** The accounts last saved for a host, undefined when none were or they are unreadable. */
  async readAccounts(serverId: string): Promise<readonly AccessAccountSummary[] | undefined> {
    const [row] = await this.readRows(serverId, ["accounts"], [REPLICA_SINGLETON_ROW_ID]);
    if (!row) return undefined;
    try {
      return parseAccountsRow(row);
    } catch {
      await this.deleteInvalidRow(row);
      return undefined;
    }
  }

  /** Reads saved accounts synchronously, with the same three answers as `readTimelineSync()`. */
  readAccountsSync(serverId: string): readonly AccessAccountSummary[] | null | undefined {
    return this.readRowSync(
      { serverId, kind: "accounts", id: REPLICA_SINGLETON_ROW_ID },
      (row) => (row.kind === "accounts" ? row.value : undefined),
      parseAccountsRow,
    );
  }

  /**
   * Reads a cached `"sync"` partition synchronously when the store supports sync reads. Returns:
   * - `CachedSyncEntry` when present and valid for the current account,
   * - `null` when definitely absent or deleted,
   * - `undefined` when sync read is unavailable or the stored row is invalid/wrong-account so the
   *   caller falls back to `readSyncRow()` (which deletes invalid rows).
   */
  readSyncRowSync(serverId: string, partitionKey: string): CachedSyncEntry | null | undefined {
    const spec = this.getSyncSpec(partitionKey);
    const key: ReplicaRowKey = { serverId, kind: "sync", id: partitionKey };
    if (!spec && this.storedIndexLoaded && !this.storedRows.get(serverId)?.has(rowKey(key))) {
      return null;
    }
    return this.readRowSync(
      key,
      (row) => {
        if (!spec || row.kind !== "sync") return null;
        if (!this.matchesSyncAccount(serverId, row.value.accountId)) return null;
        if (serializeStoredSyncRow(row.value, this.appVersion) === null) return null;
        return row.value;
      },
      (row) => {
        // Leave unlisted, invalid, or wrong-account row deletion to the async read path.
        if (!spec) return undefined;
        const parsed = parseStoredSyncRow(row.payload, spec, this.appVersion);
        if (!parsed || !this.matchesSyncAccount(serverId, parsed.accountId)) return undefined;
        return parsed;
      },
    );
  }

  /**
   * Reads a cached `"sync"` partition. Unknown prefixes, invalid payloads, and wrong-account rows
   * are deleted and return `null` without throwing.
   */
  async readSyncRow(serverId: string, partitionKey: string): Promise<CachedSyncEntry | null> {
    const spec = this.getSyncSpec(partitionKey);
    const key: ReplicaRowKey = { serverId, kind: "sync", id: partitionKey };
    if (!spec && this.storedIndexLoaded && !this.storedRows.get(serverId)?.has(rowKey(key))) {
      return null;
    }
    let result: CachedSyncEntry | null = null;
    await this.readRows(serverId, ["sync"], [partitionKey], async (rows, read) => {
      const row = rows[0];
      if (!row) return;
      const parsed = spec ? parseStoredSyncRow(row.payload, spec, this.appVersion) : null;
      if (!parsed || !this.matchesSyncAccount(serverId, parsed.accountId)) {
        await this.applyRepair(serverId, { upserts: [], deletes: [row] }, () => !read.invalidated);
        return;
      }
      result = parsed;
    });
    return result;
  }

  private getSyncSpec(partitionKey: string): SyncPersistenceResourceSpec | undefined {
    const prefix = parseSyncPartitionPrefix(partitionKey);
    return prefix === null ? undefined : this.syncResources.get(prefix);
  }

  private matchesSyncAccount(serverId: string, rowAccountId: string | null): boolean {
    if (!this.syncAccountByServer.has(serverId)) return true;
    return rowAccountId === this.syncAccountByServer.get(serverId);
  }

  private readRowSync<Value>(
    key: ReplicaRowKey,
    readPending: (row: StructuredReplicaUpsert) => Value | null | undefined,
    parseStored: (row: ReplicaRow) => Value | undefined,
  ): Value | null | undefined {
    if (!this.storePrepared || typeof this.rowStore.readSync !== "function") return undefined;
    if (!this.activeServerIds.has(key.serverId)) return null;

    const pendingKey = pendingRowKey(key);
    if (this.pending.deletes.has(pendingKey)) return null;
    const pending = this.pending.upserts.get(pendingKey);
    if (pending) return readPending(pending);

    if (this.hostMutations.has(key.serverId)) return undefined;

    if (this.inFlightBatch?.deletes.has(pendingKey)) return null;
    const inFlight = this.inFlightBatch?.upserts.get(pendingKey);
    if (inFlight) return readPending(inFlight);

    try {
      const rows = this.rowStore.readSync(key.serverId, [key.kind], [key.id]);
      if (rows === undefined) return undefined;
      const row = rows[0];
      return row ? parseStored(row) : null;
    } catch {
      // Leave invalid-row deletion to the async read path.
      return undefined;
    }
  }

  private parsePendingTimeline(timeline: CachedTimeline): CachedTimeline | null | undefined {
    try {
      return deserializeTimeline(serializeTimeline(timeline)?.stored ?? null);
    } catch {
      return undefined;
    }
  }

  private async readRows(
    serverId: string,
    kinds: readonly ReplicaRowKind[],
    ids?: readonly string[],
    onCommittedRead?: (rows: ReplicaRow[], read: ReplicaRead) => Promise<void>,
  ): Promise<ReplicaRow[]> {
    if (!this.activeServerIds.has(serverId)) return [];
    try {
      await this.prepareStore();
      while (this.activeServerIds.has(serverId)) {
        // A read may only answer from rows the store already holds, so it waits only for
        // overlapping accepted commits or host mutations to land. A store that rejects them will
        // keep rejecting them: fail closed rather than re-attempt the write on every pass. A
        // write rejected for another host leaves this host's stored rows readable.
        const read: ReplicaRead = { serverId, kinds, ids, invalidated: false };
        this.activeReads.add(read);
        try {
          const canRead = await this.waitForReadVisibility(read);
          if (!canRead) return [];
          if (read.invalidated || this.hasPendingReadChanges(read)) continue;
          const rows = await this.rowStore.read(serverId, kinds, ids);
          if (
            this.activeServerIds.has(serverId) &&
            !read.invalidated &&
            !this.hasPendingReadChanges(read) &&
            !this.hasInFlightReadChanges(read)
          ) {
            await onCommittedRead?.(rows, read);
            return rows;
          }
        } finally {
          this.activeReads.delete(read);
        }
      }
      return [];
    } catch {
      return [];
    }
  }

  private async waitForReadVisibility(read: ReplicaRead): Promise<boolean> {
    if (this.hasPendingReadChanges(read)) {
      const persisted = await this.syncPending();
      return persisted || !this.hasPendingHostChanges(read.serverId);
    }
    if (this.hasInFlightReadChanges(read) || this.hostMutations.has(read.serverId)) {
      await this.waitForQueuedWrites();
    }
    return true;
  }

  private async deleteInvalidRow(row: ReplicaRow): Promise<void> {
    const invalidEntity = directoryEntityForRow(row);
    if (!invalidEntity) {
      await this.applyRepair(row.serverId, { upserts: [], deletes: [row] });
      return;
    }

    const checkpointRow = (
      await this.readRows(row.serverId, ["checkpoint"], [REPLICA_SINGLETON_ROW_ID])
    )[0];
    let checkpoint: DirectoryCheckpoint | undefined;
    if (checkpointRow) {
      try {
        checkpoint = deserializeDirectoryCheckpoint(checkpointRow.payload);
        checkpoint = { ...checkpoint };
        delete checkpoint[invalidEntity];
      } catch {
        checkpoint = undefined;
      }
    }
    const changes: ReplicaRowChanges = {
      deletes: [row, ...(checkpointRow && !checkpoint ? [checkpointRow] : [])],
      upserts:
        checkpointRow && checkpoint
          ? [
              {
                serverId: row.serverId,
                kind: "checkpoint",
                id: REPLICA_SINGLETON_ROW_ID,
                payload: JSON.stringify(serializeDirectoryCheckpoint(checkpoint)),
              },
            ]
          : [],
    };
    await this.applyRepair(row.serverId, changes);
  }

  private async repairInvalidDirectoryRows(
    serverId: string,
    invalidRows: ReplicaRow[],
    checkpoint: DirectoryCheckpoint | undefined,
  ): Promise<void> {
    const checkpointWasInvalid = invalidRows.some((row) => row.kind === "checkpoint");
    const changes: ReplicaRowChanges = {
      deletes: invalidRows,
      upserts:
        checkpoint !== undefined && !checkpointWasInvalid
          ? [
              {
                serverId,
                kind: "checkpoint",
                id: REPLICA_SINGLETON_ROW_ID,
                payload: JSON.stringify(serializeDirectoryCheckpoint(checkpoint)),
              },
            ]
          : [],
    };
    await this.applyRepair(serverId, changes);
  }

  // A repair is queued behind writes that can evict its host. If one did, the host has no
  // directory left for the repaired checkpoint to describe, so only the deletes still apply.
  // A shared store also rejects the repair when another connection rewrote the directory.
  private applyRepair(
    serverId: string,
    changes: ReplicaRowChanges,
    shouldApply?: () => boolean,
  ): Promise<void> {
    return this.queueOperation(async () => {
      if (shouldApply && !shouldApply()) return;
      const applied = this.invalidatedHosts.has(serverId) ? { ...changes, upserts: [] } : changes;
      const accepted = await this.rowStore.apply(applied, { directoryBaselines: new Set() });
      this.applyStoredChanges(accepted ?? applied);
    });
  }

  commitDirectoryMutations(
    serverId: string,
    mutations: readonly DirectoryReplicaMutation[],
    checkpoint?: DirectoryCheckpoint,
  ): void {
    if (!this.activeServerIds.has(serverId)) return;
    for (const mutation of mutations) {
      if (mutation.type === "delete") {
        this.queueEntityDelete(serverId, mutation.kind, mutation.id);
      } else {
        this.queueUpsert({
          serverId,
          kind: mutation.kind,
          id: mutation.id,
          value: mutation.value,
        } as StructuredReplicaUpsert);
      }
    }
    if (checkpoint) {
      this.queueUpsert({
        serverId,
        kind: "checkpoint",
        id: REPLICA_SINGLETON_ROW_ID,
        value: checkpoint,
      });
    }
    this.schedulePersist();
  }

  replaceDirectoryBaseline(serverId: string, directory: CachedDirectory): void {
    if (!this.activeServerIds.has(serverId)) return;
    this.invalidateHostReads(serverId, REPLICA_DIRECTORY_ROW_KINDS);
    // Replacing the directory must not discard changes accepted for rows outside it.
    for (const [key, row] of this.pending.upserts) {
      if (row.serverId === serverId && isDirectoryRow(row)) this.pending.upserts.delete(key);
    }
    for (const [key, row] of this.pending.deletes) {
      if (row.serverId === serverId && isDirectoryRow(row)) this.pending.deletes.delete(key);
    }
    this.pending.baselines.add(serverId);
    for (const [id, value] of directory.agents) {
      this.queueUpsert({ serverId, kind: "agent", id, value });
    }
    for (const [id, value] of directory.workspaces) {
      this.queueUpsert({ serverId, kind: "workspace", id, value });
    }
    for (const [id, value] of directory.projects) {
      this.queueUpsert({ serverId, kind: "project", id, value });
    }
    if (directory.checkpoint) {
      this.queueUpsert({
        serverId,
        kind: "checkpoint",
        id: REPLICA_SINGLETON_ROW_ID,
        value: directory.checkpoint,
      });
    }
    this.schedulePersist();
  }

  commitTimeline(serverId: string, agentId: string, timeline: CachedTimeline): void {
    if (!this.activeServerIds.has(serverId)) return;
    if (timeline.agentId !== agentId) throw new Error("Timeline cache key does not match payload");
    this.queueUpsert({ serverId, kind: "timeline", id: agentId, value: timeline });
    this.schedulePersist();
  }

  commitAccounts(serverId: string, accounts: readonly AccessAccountSummary[]): void {
    if (!this.activeServerIds.has(serverId)) return;
    this.queueUpsert({
      serverId,
      kind: "accounts",
      id: REPLICA_SINGLETON_ROW_ID,
      value: accounts,
    });
    this.schedulePersist();
  }

  commitSyncRow(serverId: string, partitionKey: string, entry: CachedSyncEntry): void {
    if (!this.activeServerIds.has(serverId)) return;
    const spec = this.getSyncSpec(partitionKey);
    if (!spec) return;
    if (spec.deleteWhenEmpty && entry.state.items.length === 0) {
      this.deleteSyncRow(serverId, partitionKey);
      return;
    }
    this.queueUpsert({ serverId, kind: "sync", id: partitionKey, value: entry });
    this.touchSyncRow(serverId, partitionKey);
    this.schedulePersist();
  }

  deleteSyncRow(serverId: string, partitionKey: string): void {
    if (!this.activeServerIds.has(serverId)) return;
    this.queueDelete({ serverId, kind: "sync", id: partitionKey });
    this.syncWriteOrder.delete(pendingRowKey({ serverId, kind: "sync", id: partitionKey }));
    this.schedulePersist();
  }

  /**
   * Records the host's authenticated account and wipes any `"sync"` rows for `serverId` whose
   * `accountId` does not match. Returns every wiped partition key.
   */
  reconcileSyncAccount(serverId: string, accountId: string | null): Promise<string[]> {
    if (!this.activeServerIds.has(serverId)) return Promise.resolve([]);
    this.syncAccountByServer.set(serverId, accountId);

    const droppedSync = new Set<string>();
    for (const row of Array.from(this.pending.upserts.values())) {
      if (row.serverId === serverId && row.kind === "sync" && row.value.accountId !== accountId) {
        this.queueDelete({ serverId, kind: "sync", id: row.id });
        this.syncWriteOrder.delete(pendingRowKey(row));
        droppedSync.add(row.id);
      }
    }
    if (this.inFlightBatch) {
      for (const row of this.inFlightBatch.upserts.values()) {
        if (
          row.serverId === serverId &&
          row.kind === "sync" &&
          row.value.accountId !== accountId &&
          !this.pending.upserts.has(pendingRowKey(row))
        ) {
          this.queueDelete({ serverId, kind: "sync", id: row.id });
          this.syncWriteOrder.delete(pendingRowKey(row));
          droppedSync.add(row.id);
        }
      }
    }
    if (droppedSync.size > 0) this.schedulePersist();

    return this.enqueueWrite(async () => {
      await this.prepareStore();
      if (
        !this.activeServerIds.has(serverId) ||
        this.syncAccountByServer.get(serverId) !== accountId
      ) {
        return [...droppedSync];
      }
      const rows = await this.rowStore.read(serverId, ["sync"]);
      const deletes: ReplicaRowKey[] = [];
      const droppedAsync: string[] = [];
      for (const row of rows) {
        const pKey = pendingRowKey(row);
        const pendingUpsert = this.pending.upserts.get(pKey);
        if (pendingUpsert?.kind === "sync" && pendingUpsert.value.accountId === accountId) {
          continue;
        }
        if (parseStoredSyncRowAccountId(row.payload) === accountId) continue;
        deletes.push({ serverId: row.serverId, kind: "sync", id: row.id });
        if (!droppedSync.has(row.id)) droppedAsync.push(row.id);
      }
      if (deletes.length > 0) {
        const changes: ReplicaRowChanges = { upserts: [], deletes };
        const accepted = await this.rowStore.apply(changes, { directoryBaselines: new Set() });
        this.applyStoredChanges(accepted ?? changes);
      }
      return [...droppedSync, ...droppedAsync];
    }).catch(() => [...droppedSync]);
  }

  setHosts(serverIds: Iterable<string>): void {
    const next = new Set(serverIds);
    const removed = [...this.activeServerIds].filter((serverId) => !next.has(serverId));
    const added = [...next].filter((serverId) => !this.activeServerIds.has(serverId));
    for (const serverId of [...removed, ...added]) this.invalidateHostReads(serverId);
    this.activeServerIds.clear();
    for (const serverId of next) this.activeServerIds.add(serverId);
    for (const serverId of removed) {
      this.removeStoredHost(serverId);
      this.dropPendingHostChanges(serverId);
      this.invalidatedHosts.delete(serverId);
      this.syncAccountByServer.delete(serverId);
      this.queueHostMutation([serverId], () => this.rowStore.deleteHost(serverId));
    }
  }

  reconcileServerId(oldServerId: string, newServerId: string): void {
    this.invalidateHostReads(oldServerId);
    this.invalidateHostReads(newServerId);
    const rows = this.storedRows.get(oldServerId);
    if (rows) {
      const newRows = this.storedRows.get(newServerId) ?? new Map<string, ReplicaRowSize>();
      this.totalBytes -=
        (this.hostBytes.get(oldServerId) ?? 0) + (this.hostBytes.get(newServerId) ?? 0);
      this.storedRows.delete(oldServerId);
      for (const [key, row] of rows) newRows.set(key, { ...row, serverId: newServerId });
      this.storedRows.set(newServerId, newRows);
      const bytes = sumBytes(newRows.values());
      this.hostBytes.delete(oldServerId);
      this.hostBytes.set(newServerId, bytes);
      this.totalBytes += bytes;
      this.hostWriteOrder.delete(oldServerId);
      this.touchHost(newServerId);
    }
    this.renamePendingHostChanges(oldServerId, newServerId);
    this.renameHostSyncMetadata(oldServerId, newServerId);
    if (this.activeServerIds.delete(oldServerId)) this.activeServerIds.add(newServerId);
    const affectedHosts = oldServerId === newServerId ? [oldServerId] : [oldServerId, newServerId];
    this.queueHostMutation(affectedHosts, () => this.rowStore.renameHost(oldServerId, newServerId));
  }

  async flush(): Promise<void> {
    await this.syncPending();
  }

  /** Resolves to whether every pending change reached the store. */
  private async syncPending(): Promise<boolean> {
    const persisted = await this.persist();
    await this.waitForQueuedWrites();
    return persisted;
  }

  private waitForQueuedWrites(): Promise<void> {
    return this.writeQueue.catch(() => undefined);
  }

  private async flushPending(): Promise<void> {
    await this.persist();
  }

  private async persist(): Promise<boolean> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.hasPendingChanges()) return true;
    return this.enqueueWrite(async () => {
      const batch = this.drainPendingChanges();
      this.inFlightBatch = batch;
      try {
        await this.prepareStore();
        await this.ensureStoredIndex();
        const changes = this.materializePendingChanges(batch);
        const boundedChanges = await this.fitChangesToBudget(changes, batch);
        const baselines = new Set(batch.baselines);
        if (
          baselines.size > 0 ||
          boundedChanges.upserts.length > 0 ||
          boundedChanges.deletes.length > 0
        ) {
          const accepted = await this.rowStore.apply(boundedChanges, {
            directoryBaselines: baselines,
          });
          this.applyStoredChanges(accepted ?? boundedChanges);
        }
        this.pruneSyncWriteOrder();
        for (const serverId of baselines) {
          this.invalidatedHosts.delete(serverId);
        }
      } catch {
        this.restorePendingChanges(batch);
        if (this.hasPendingChanges()) this.schedulePersist();
        return false;
      } finally {
        this.inFlightBatch = null;
      }
      return true;
    });
  }

  private queueEntityDelete(serverId: string, kind: ReplicaRowKind, id: string): void {
    this.queueDelete({ serverId, kind, id });
  }

  private queueUpsert(row: StructuredReplicaUpsert): void {
    this.invalidateRowReads(row);
    const key = pendingRowKey(row);
    this.pending.deletes.delete(key);
    this.pending.upserts.set(key, row);
  }

  private queueDelete(key: ReplicaRowKey): void {
    this.invalidateRowReads(key);
    const pendingKey = pendingRowKey(key);
    this.pending.upserts.delete(pendingKey);
    this.pending.deletes.set(pendingKey, key);
  }

  private touchSyncRow(serverId: string, partitionKey: string): void {
    const row: ReplicaRowKey = { serverId, kind: "sync", id: partitionKey };
    const key = pendingRowKey(row);
    this.syncWriteOrder.delete(key);
    this.syncWriteOrder.set(key, row);
  }

  private clearHostSyncWriteOrder(serverId: string): void {
    for (const [key, row] of this.syncWriteOrder) {
      if (row.serverId === serverId) this.syncWriteOrder.delete(key);
    }
  }

  private pruneSyncWriteOrder(): void {
    for (const [key, row] of this.syncWriteOrder) {
      if (!this.storedRows.get(row.serverId)?.has(rowKey(row)) && !this.pending.upserts.has(key)) {
        this.syncWriteOrder.delete(key);
      }
    }
  }

  private renameHostSyncMetadata(oldServerId: string, newServerId: string): void {
    if (oldServerId === newServerId) return;
    if (this.syncAccountByServer.has(oldServerId)) {
      const accountId = this.syncAccountByServer.get(oldServerId) ?? null;
      this.syncAccountByServer.delete(oldServerId);
      this.syncAccountByServer.set(newServerId, accountId);
    }
    const reordered = Array.from(this.syncWriteOrder.values(), (row) =>
      row.serverId === oldServerId ? { ...row, serverId: newServerId } : row,
    );
    this.syncWriteOrder.clear();
    for (const row of reordered) {
      const key = pendingRowKey(row);
      this.syncWriteOrder.delete(key);
      this.syncWriteOrder.set(key, row);
    }
  }

  private hasPendingChanges(): boolean {
    return !isPendingBatchEmpty(this.pending);
  }

  private hasPendingReadChanges(read: ReplicaRead): boolean {
    return hasBatchChangesForRead(this.pending, read);
  }

  private hasInFlightReadChanges(read: ReplicaRead): boolean {
    return this.inFlightBatch ? hasBatchChangesForRead(this.inFlightBatch, read) : false;
  }

  private queueHostMutation(serverIds: readonly string[], operation: () => Promise<void>): void {
    void this.hostMutations.track(serverIds, () => this.queueOperation(operation));
  }

  private invalidateRowReads(row: ReplicaRowKey): void {
    for (const read of this.activeReads) {
      if (matchesReplicaRead(read, row)) read.invalidated = true;
    }
  }

  private invalidateHostReads(serverId: string, kinds?: readonly ReplicaRowKind[]): void {
    for (const read of this.activeReads) {
      if (
        read.serverId === serverId &&
        (!kinds || kinds.some((kind) => read.kinds.includes(kind)))
      ) {
        read.invalidated = true;
      }
    }
  }

  private hasPendingHostChanges(serverId: string): boolean {
    return hasBatchHostChanges(this.pending, serverId);
  }

  private drainPendingChanges(): PendingReplicaBatch {
    const batch = this.pending;
    this.pending = createPendingBatch();
    return batch;
  }

  private materializePendingChanges(batch: PendingReplicaBatch): ReplicaRowChanges {
    // Decided here, inside the serialized write, because eviction happens there too. A mutation
    // queued before its host was evicted would otherwise store a checkpoint without its directory.
    const isStorable = (row: ReplicaRowKey): boolean =>
      !isDirectoryRow(row) ||
      !this.invalidatedHosts.has(row.serverId) ||
      batch.baselines.has(row.serverId);
    const deletes = new Map<string, ReplicaRowKey>();
    for (const row of batch.deletes.values()) {
      if (isStorable(row)) deletes.set(pendingRowKey(row), row);
    }
    const upserts: ReplicaRow[] = [];
    for (const upsert of batch.upserts.values()) {
      if (!isStorable(upsert)) continue;
      const row = this.materializeUpsert(upsert);
      if (row) upserts.push(row);
      else deletes.set(pendingRowKey(upsert), upsert);
    }
    for (const serverId of batch.baselines) {
      const replacementKeys = new Set(
        upserts.filter((row) => row.serverId === serverId && isDirectoryRow(row)).map(rowKey),
      );
      for (const row of this.storedRows.get(serverId)?.values() ?? []) {
        if (isDirectoryRow(row) && !replacementKeys.has(rowKey(row))) {
          deletes.set(pendingRowKey(row), row);
        }
      }
    }
    return { upserts, deletes: [...deletes.values()] };
  }

  private materializeUpsert(upsert: StructuredReplicaUpsert): ReplicaRow | null {
    const payload = this.serializeUpsert(upsert);
    if (payload === null) return null;
    return { serverId: upsert.serverId, kind: upsert.kind, id: upsert.id, payload };
  }

  private serializeUpsert(upsert: StructuredReplicaUpsert): string | null {
    let value: unknown;
    switch (upsert.kind) {
      case "agent":
        value = serializeAgent(upsert.value);
        break;
      case "workspace":
        value = serializeWorkspace(upsert.value);
        break;
      case "project":
        value = serializeProject(upsert.value);
        break;
      case "timeline":
        return serializeTimeline(upsert.value)?.payload ?? null;
      case "accounts":
        value = { accounts: upsert.value };
        break;
      case "sync":
        return serializeStoredSyncRow(upsert.value, this.appVersion);
      case "checkpoint":
        value = serializeDirectoryCheckpoint(upsert.value);
        break;
    }
    return JSON.stringify(value);
  }

  private restorePendingChanges(batch: PendingReplicaBatch): void {
    for (const serverId of batch.baselines) {
      if (this.activeServerIds.has(serverId)) this.pending.baselines.add(serverId);
    }
    for (const key of batch.deletes.values()) {
      const pendingKey = pendingRowKey(key);
      if (
        this.activeServerIds.has(key.serverId) &&
        !this.pending.upserts.has(pendingKey) &&
        !this.pending.deletes.has(pendingKey)
      ) {
        this.queueDelete(key);
      }
    }
    for (const row of batch.upserts.values()) {
      const pendingKey = pendingRowKey(row);
      if (
        this.activeServerIds.has(row.serverId) &&
        !this.pending.upserts.has(pendingKey) &&
        !this.pending.deletes.has(pendingKey)
      ) {
        this.queueUpsert(row);
      }
    }
  }

  private applyStoredChanges(changes: ReplicaRowChanges): void {
    const touchedServerIds = new Set<string>();
    for (const key of changes.deletes) {
      const rows = this.storedRows.get(key.serverId);
      const previous = rows?.get(rowKey(key));
      if (previous) {
        rows?.delete(rowKey(key));
        this.adjustHostBytes(key.serverId, -previous.bytes);
      }
      if (key.kind === "sync") {
        const pKey = pendingRowKey(key);
        if (!this.pending.upserts.has(pKey)) this.syncWriteOrder.delete(pKey);
      }
      touchedServerIds.add(key.serverId);
    }
    for (const row of changes.upserts) {
      const rows = this.storedRows.get(row.serverId) ?? new Map<string, ReplicaRowSize>();
      const previous = rows.get(rowKey(row));
      const size = rowSize(row);
      rows.set(rowKey(row), size);
      this.storedRows.set(row.serverId, rows);
      this.adjustHostBytes(row.serverId, size.bytes - (previous?.bytes ?? 0));
      touchedServerIds.add(row.serverId);
    }
    for (const serverId of touchedServerIds) {
      if ((this.storedRows.get(serverId)?.size ?? 0) === 0) {
        this.removeStoredHost(serverId);
      } else {
        this.touchHost(serverId);
      }
    }
  }

  private adjustHostBytes(serverId: string, delta: number): void {
    this.hostBytes.set(serverId, (this.hostBytes.get(serverId) ?? 0) + delta);
    this.totalBytes += delta;
  }

  private touchHost(serverId: string): void {
    this.hostWriteOrder.delete(serverId);
    this.hostWriteOrder.set(serverId, true);
  }

  private buildSyncEvictionComparator(
    writeOrder: readonly string[],
  ): (left: ReplicaRowSize, right: ReplicaRowSize) => number {
    const syncOrderRank = new Map<string, number>();
    let syncRank = 0;
    for (const key of this.syncWriteOrder.keys()) {
      syncOrderRank.set(key, syncRank);
      syncRank += 1;
    }
    const hostOrderRank = new Map<string, number>();
    for (let index = 0; index < writeOrder.length; index += 1) {
      hostOrderRank.set(writeOrder[index], index);
    }
    return (left, right) => {
      const leftRank = syncOrderRank.get(pendingRowKey(left)) ?? -1;
      const rightRank = syncOrderRank.get(pendingRowKey(right)) ?? -1;
      if (leftRank !== rightRank) return leftRank - rightRank;
      const leftHost = hostOrderRank.get(left.serverId) ?? 0;
      const rightHost = hostOrderRank.get(right.serverId) ?? 0;
      if (leftHost !== rightHost) return leftHost - rightHost;
      return left.id.localeCompare(right.id);
    };
  }

  private trimSyncPerResourceCaps(input: {
    syncUpsertServerIds: ReadonlySet<string>;
    projectedRows: Map<string, Map<string, ReplicaRowSize>>;
    compareSyncEviction: (left: ReplicaRowSize, right: ReplicaRowSize) => number;
    evictSyncRow: (victim: ReplicaRowSize) => void;
  }): void {
    const { syncUpsertServerIds, projectedRows, compareSyncEviction, evictSyncRow } = input;
    for (const serverId of syncUpsertServerIds) {
      const hostRows = projectedRows.get(serverId);
      if (!hostRows) continue;
      const byPrefix = new Map<string, ReplicaRowSize[]>();
      for (const row of hostRows.values()) {
        if (row.kind !== "sync") continue;
        const prefix = parseSyncPartitionPrefix(row.id);
        if (prefix === null) continue;
        const bucket = byPrefix.get(prefix) ?? [];
        bucket.push(row);
        byPrefix.set(prefix, bucket);
      }
      for (const [prefix, bucket] of byPrefix) {
        const spec = this.syncResources.get(prefix);
        if (!spec || bucket.length <= spec.max) continue;
        bucket.sort(compareSyncEviction);
        const excess = bucket.length - Math.max(0, spec.max);
        for (let index = 0; index < excess; index += 1) {
          evictSyncRow(bucket[index]);
        }
      }
    }
  }

  private collectProjectedSyncRows(
    writeOrder: readonly string[],
    projectedRows: Map<string, Map<string, ReplicaRowSize>>,
  ): ReplicaRowSize[] {
    const allSyncRows: ReplicaRowSize[] = [];
    for (const serverId of writeOrder) {
      const rows = projectedRows.get(serverId) ?? this.storedRows.get(serverId);
      if (!rows) continue;
      for (const row of rows.values()) {
        if (row.kind === "sync") allSyncRows.push(row);
      }
    }
    return allSyncRows;
  }

  private async fitChangesToBudget(
    changes: ReplicaRowChanges,
    batch: PendingReplicaBatch,
  ): Promise<ReplicaRowChanges> {
    const touchedServerIds = new Set<string>();
    const syncUpsertServerIds = new Set<string>();
    const upsertsByKey = new Map<string, ReplicaRow>();
    const deletesByKey = new Map<string, ReplicaRowKey>();
    for (const key of changes.deletes) {
      touchedServerIds.add(key.serverId);
      deletesByKey.set(pendingRowKey(key), key);
    }
    for (const row of changes.upserts) {
      touchedServerIds.add(row.serverId);
      if (row.kind === "sync") syncUpsertServerIds.add(row.serverId);
      upsertsByKey.set(pendingRowKey(row), row);
    }

    const projectedRows = new Map<string, Map<string, ReplicaRowSize>>();
    const projectedBytes = new Map(this.hostBytes);
    for (const serverId of touchedServerIds) {
      projectedRows.set(serverId, new Map(this.storedRows.get(serverId)));
    }
    for (const key of changes.deletes) projectedRows.get(key.serverId)?.delete(rowKey(key));
    for (const row of changes.upserts)
      projectedRows.get(row.serverId)?.set(rowKey(row), rowSize(row));
    for (const [serverId, rows] of projectedRows)
      projectedBytes.set(serverId, sumBytes(rows.values()));

    const writeOrder = [...this.hostWriteOrder.keys()].filter(
      (serverId) => !touchedServerIds.has(serverId),
    );
    writeOrder.push(...touchedServerIds);

    const compareSyncEviction = this.buildSyncEvictionComparator(writeOrder);
    let projectedTotal = [...projectedBytes.values()].reduce((sum, bytes) => sum + bytes, 0);
    const evictSyncRow = (victim: ReplicaRowSize): void => {
      const pKey = pendingRowKey(victim);
      const rKey = rowKey(victim);
      projectedRows.get(victim.serverId)?.delete(rKey);
      upsertsByKey.delete(pKey);
      if (this.storedRows.get(victim.serverId)?.has(rKey)) {
        deletesByKey.set(pKey, { serverId: victim.serverId, kind: "sync", id: victim.id });
      }
      projectedBytes.set(
        victim.serverId,
        Math.max(0, (projectedBytes.get(victim.serverId) ?? 0) - victim.bytes),
      );
      projectedTotal -= victim.bytes;
    };

    this.trimSyncPerResourceCaps({
      syncUpsertServerIds,
      projectedRows,
      compareSyncEviction,
      evictSyncRow,
    });

    // Drop disposable `"sync"` rows before the whole-host eviction loop ever touches
    // directory, timeline, or accounts rows.
    if (projectedTotal > this.maxBytes) {
      const allSyncRows = this.collectProjectedSyncRows(writeOrder, projectedRows);
      allSyncRows.sort(compareSyncEviction);
      for (const victim of allSyncRows) {
        if (projectedTotal <= this.maxBytes) break;
        evictSyncRow(victim);
      }
    }

    const evicted = new Set<string>();
    while (projectedTotal > this.maxBytes) {
      const serverId = writeOrder.shift();
      if (serverId === undefined) break;
      const bytes = projectedBytes.get(serverId) ?? 0;
      projectedTotal -= bytes;
      projectedBytes.delete(serverId);
      evicted.add(serverId);
      if (this.storedRows.has(serverId)) {
        await this.hostMutations.track([serverId], () => this.rowStore.deleteHost(serverId));
      }
      // Only after the delete commits: a failed eviction leaves the rows stored, and writers that
      // check this set must keep their checkpoint in step with those rows.
      this.invalidatedHosts.add(serverId);
      // Drop the evicted host immediately so neither sync reads nor retry on a later apply()
      // failure reintroduce rows or baselines that were already evicted.
      dropBatchHost(batch, serverId);
      this.removeStoredHost(serverId);
    }

    return {
      upserts: [...upsertsByKey.values()].filter((row) => !evicted.has(row.serverId)),
      deletes: [...deletesByKey.values()].filter((key) => !evicted.has(key.serverId)),
    };
  }

  private removeStoredHost(serverId: string): void {
    this.totalBytes -= this.hostBytes.get(serverId) ?? 0;
    this.storedRows.delete(serverId);
    this.hostBytes.delete(serverId);
    this.hostWriteOrder.delete(serverId);
    this.clearHostSyncWriteOrder(serverId);
  }

  private dropPendingHostChanges(serverId: string): void {
    dropBatchHost(this.pending, serverId);
  }

  private renamePendingHostChanges(oldServerId: string, newServerId: string): void {
    const changes = this.drainPendingChanges();
    for (const key of changes.deletes.values()) {
      this.queueDelete(key.serverId === oldServerId ? { ...key, serverId: newServerId } : key);
    }
    for (const row of changes.upserts.values()) {
      this.queueUpsert(row.serverId === oldServerId ? { ...row, serverId: newServerId } : row);
    }
    for (const serverId of changes.baselines) {
      this.pending.baselines.add(serverId === oldServerId ? newServerId : serverId);
    }
    if (this.invalidatedHosts.delete(oldServerId)) this.invalidatedHosts.add(newServerId);
  }

  private prepareStore(): Promise<void> {
    this.preparePromise ??= (async () => {
      await this.rowStore.open();
      // COMPAT(replica-blob-cache): remove after 2026-11
      await this.clearLegacyCache().catch(() => undefined);
      this.storePrepared = true;
    })();
    return this.preparePromise;
  }

  private ensureStoredIndex(): Promise<void> {
    this.storedIndexPromise ??= this.rowStore
      .readIndex()
      .then(async (hosts) => {
        this.storedRows.clear();
        this.hostBytes.clear();
        this.hostWriteOrder.clear();
        this.totalBytes = 0;
        const unknownSyncDeletes: ReplicaRowKey[] = [];
        for (const host of hosts) {
          if (!this.activeServerIds.has(host.serverId)) {
            await this.rowStore.deleteHost(host.serverId);
            continue;
          }
          const keptRows: ReplicaRowSize[] = [];
          for (const row of host.rows) {
            if (row.kind === "sync" && !this.getSyncSpec(row.id)) {
              unknownSyncDeletes.push({ serverId: row.serverId, kind: "sync", id: row.id });
              continue;
            }
            keptRows.push(row);
          }
          if (keptRows.length === 0) continue;
          const rows = new Map(keptRows.map((row) => [rowKey(row), row]));
          const bytes = sumBytes(keptRows);
          this.storedRows.set(host.serverId, rows);
          this.hostBytes.set(host.serverId, bytes);
          this.totalBytes += bytes;
          this.touchHost(host.serverId);
        }
        if (unknownSyncDeletes.length > 0) {
          await this.rowStore.apply({ upserts: [], deletes: unknownSyncDeletes });
        }
        this.storedIndexLoaded = true;
        return undefined;
      })
      .catch((error) => {
        this.storedIndexPromise = null;
        throw error;
      });
    return this.storedIndexPromise;
  }

  private enqueueWrite<Result>(operation: () => Promise<Result>): Promise<Result> {
    const task = this.writeQueue.catch(() => undefined).then(operation);
    // The queue only sequences writes; every consumer decides for itself what a failure means.
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private queueOperation(operation: () => Promise<void>): Promise<void> {
    return this.enqueueWrite(async () => {
      await this.prepareStore();
      await operation();
    }).catch(() => undefined);
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flushPending();
    }, PERSIST_DELAY_MS);
  }
}
