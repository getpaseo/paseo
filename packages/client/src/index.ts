export type { TerminalReplayEvent, TerminalStreamEvent } from "./terminal-stream-router.js";
import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
export type { AgentAddress } from "@getpaseo/protocol/addresses";
import { createHostActions, type PaseoHostActions } from "./hosts/index.js";
import { requireHostFeature } from "./host-features/index.js";
import {
  assignWorkspaceLabel,
  createWorkspaceLabelActions,
  type PaseoWorkspaceLabelActions,
  type PaseoWorkspaceLabelColor,
} from "./workspace-labels/index.js";
import {
  inspectWorkspaceRecovery,
  listArchivedWorkspaces,
  restoreWorkspace,
  type PaseoWorkspaceArchivedListOptions,
  type PaseoWorkspaceArchivedListResult,
  type PaseoWorkspaceRecoveryState,
} from "./workspace-recovery/index.js";
import {
  refreshWorkspaceChangeRequest,
  type WorkspaceChangeRequest,
} from "./workspace-change-request/index.js";
import {
  createWorkspaceScriptsHandle,
  type PaseoWorkspaceScriptsHandle,
} from "./workspace-scripts/index.js";
export type {
  PaseoWorkspaceLabel,
  PaseoWorkspaceLabelActions,
  PaseoWorkspaceLabelColor,
  PaseoWorkspaceLabelsSubscription,
  PaseoWorkspaceLabelUpdate,
} from "./workspace-labels/index.js";
export type {
  PaseoArchivedWorkspace,
  PaseoWorkspaceArchivedListOptions,
  PaseoWorkspaceArchivedListResult,
  PaseoWorkspaceRecoveryState,
} from "./workspace-recovery/index.js";
export type {
  ChangeRequest,
  ChangeRequestCheck,
  WorkspaceChangeRequest,
} from "./workspace-change-request/index.js";
export type {
  PaseoWorkspaceScript,
  PaseoWorkspaceScriptsHandle,
} from "./workspace-scripts/index.js";
import {
  subscribeAgentAttention,
  type PaseoAgentAttentionEvent,
  type PaseoAgentAttentionSubscription,
} from "./agent-attention/index.js";
export type {
  PaseoAgentAttentionEvent,
  PaseoAgentAttentionSubscription,
} from "./agent-attention/index.js";
import {
  importAgentSession,
  listRecentProviderSessions,
  type PaseoAgentImportOptions,
  type PaseoRecentProviderSessionsOptions,
  type PaseoRecentProviderSessionsResult,
} from "./agent-import/index.js";
export type {
  PaseoAgentImportOptions,
  PaseoRecentProviderSession,
  PaseoRecentProviderSessionsOptions,
  PaseoRecentProviderSessionsResult,
} from "./agent-import/index.js";
import { createProjectActions, type PaseoProjectActions } from "./projects/index.js";
export type {
  PaseoProject,
  PaseoProjectActions,
  PaseoProjectListOptions,
  PaseoProjectListResult,
  PaseoProjectRemoveBlockedWorkspace,
  PaseoProjectRemoveOptions,
  PaseoProjectRemoveResult,
  PaseoProjectUpdate,
  PaseoProjectUpdateHandler,
} from "./projects/index.js";
import { createUsageActions, type PaseoUsageActions } from "./usage/index.js";
export type {
  PaseoUsageActions,
  PaseoUsageListOptions,
  PaseoUsageReportEntry,
} from "./usage/index.js";
import { parseProviderModel } from "./provider-model/index.js";
import { createScheduleActions, type PaseoScheduleActions } from "./schedules/index.js";
export type {
  PaseoSchedule,
  PaseoScheduleActions,
  PaseoScheduleCadence,
  PaseoScheduleCreateOptions,
  PaseoScheduleRun,
  PaseoScheduleSummary,
  PaseoScheduleTarget,
  PaseoScheduleUpdateOptions,
} from "./schedules/index.js";
import {
  createProviderSubagentsHandle,
  type PaseoAgentProviderSubagentsHandle,
} from "./provider-subagents/index.js";
export type {
  PaseoAgentProviderSubagentsHandle,
  PaseoProviderSubagent,
  PaseoProviderSubagentArchiveOptions,
  PaseoProviderSubagentArchiveResult,
  PaseoProviderSubagentEvent,
  PaseoProviderSubagentListOptions,
  PaseoProviderSubagentListResult,
  PaseoProviderSubagentsSubscription,
  PaseoProviderSubagentTimelineOptions,
  PaseoProviderSubagentTimelineResult,
} from "./provider-subagents/index.js";
export type { PaseoHostActions } from "./hosts/index.js";
export type { HostAdd, HostUpdate, HostSummary, HostDirectory } from "@getpaseo/protocol/hosts";
import type {
  DaemonClientsSnapshot,
  DaemonSessionSummary,
  DaemonSessionTransport,
  HelloClientInfo,
  HelloClientPlatform,
  WSClientType,
} from "@getpaseo/protocol/daemon-clients";
export type {
  DaemonClientsSnapshot,
  DaemonSessionSummary,
  DaemonSessionTransport,
  HelloClientInfo,
  HelloClientPlatform,
  WSClientType,
};
import {
  closable,
  observationResource,
  type Own,
  type OwnedResource,
  type OwnedSubscription,
} from "./connection/index.js";
import { subscribeTimeline } from "./timeline-subscription/index.js";
import {
  fetchAllAgentTimeline,
  iterateAgentTimelinePages,
  type PaseoAgentTimelineFetchAllOptions,
  type PaseoAgentTimelineFetchAllResult,
  type PaseoAgentTimelinePagesOptions,
} from "./timeline-paging/index.js";
export type {
  PaseoAgentTimelineFetchAllOptions,
  PaseoAgentTimelineFetchAllResult,
  PaseoAgentTimelinePagesOptions,
};
export type { OwnedSubscription, SubscriptionObserver } from "./connection/index.js";
import type { DaemonClientConfig } from "./daemon-client.js";
export type { FrameCodec } from "@getpaseo/protocol/frame-transport";
import type {
  AgentPermissionResponse,
  AgentProviderNotice,
  JsonValue,
} from "@getpaseo/protocol/agent-types";
import type {
  ActiveTurnBehavior,
  AgentSnapshotPayload,
  CreationSnapshot,
  CreateAgentRequestMessage,
  FetchWorkspacesRequestMessage,
  FetchWorkspacesResponseMessage,
  GetProvidersSnapshotResponseMessage,
  ListAvailableProvidersResponse,
  ListCommandsResponse,
  ListProviderFeaturesRequestMessage,
  ListProviderFeaturesResponseMessage,
  ProviderControlsListRequestMessage,
  ProviderControlsListResponseMessage,
  ListProviderModelsResponseMessage,
  ListProviderModesResponseMessage,
  MutableDaemonConfig,
  MutableDaemonConfigPatch,
  ProviderDiagnosticResponseMessage,
  ProviderUsageListResponseMessage,
  ProjectPlacementPayload,
  RefreshProvidersSnapshotResponseMessage,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
  WorkspaceArchiveWarning,
  WorkspaceCreateRequest,
} from "@getpaseo/protocol/messages";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
export type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type {
  AccessAccountEntry,
  AccessAccountSummary,
  AccessAccountUpsertExternalInput,
  AccessInvitationRequest,
  AccessInvitationSummary,
  AccessMode,
  AccessPolicy,
  SessionScope,
} from "@getpaseo/protocol/access";
import {
  AgentProviderSwitchError,
  attachAccessAccountsListener,
  DaemonClient,
  SDK_CLIENT_CAPABILITIES,
  type AccessAccountsSnapshot,
  type AccessSessionEvictTarget,
  type CreateAgentRequestOptions,
} from "./daemon-client.js";
import { toRequestOptions, type PaseoRequestOptions } from "./request-options/index.js";
export type { PaseoRequestOptions };
export {
  AgentProviderSwitchError,
  DaemonRpcError,
  DictationStreamError,
  HostFeatureUnsupportedError,
  buildDeviceAuthTranscript,
  createMemoryDeviceKeyStore,
  DEVICE_AUTH_TRANSCRIPT_PREFIX,
  deriveEd25519PublicKeyB64,
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  signDeviceAuthChallenge,
  type AccessAccountsSnapshot,
  type AccessSessionEvictTarget,
  type DeviceKeypair,
  type DeviceKeyStore,
  type DictationStreamErrorOptions,
  type PerDaemonDeviceKeys,
  type SetRelayConfigInput,
  type SetRelayConfigResult,
  type StartDictationStreamOptions,
} from "./daemon-client.js";
export type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
export type {
  AccessAccountAvatarGetResponse,
  AccessAccountAvatarSetResponse,
  AccessAccountEntry,
  AccessAccountRevokeResponse,
  AccessAccountSummary,
  AccessAccountUpdateResponse,
  AccessAccountUpsertExternalInput,
  AccessAccountUpsertExternalResponse,
  AccessAvatarPayload,
  AccessAvatarSource,
  AccessCredentialRevokeResponse,
  AccessCredentialSummary,
  AccessInvitationCreateResponse,
  AccessInvitationListResponse,
  AccessInvitationRequest,
  AccessInvitationRevokeResponse,
  AccessInvitationSummary,
  AccessInvitationTargetKind,
  AccessMode,
  AccessPolicy,
  AccessPolicySetResponse,
  AccessSessionEvictResponse,
  AccessSessionSetScopeResponse,
  AccessStatusGetResponse,
  SessionScope,
} from "@getpaseo/protocol/access";
export {
  AgentQueueCollection,
  ARCHIVE_HEAD_LIMIT,
  ArchivedAgentHead,
  ArchivedWorkspaceHead,
  LiveHeartbeatCollection,
} from "@getpaseo/protocol/sync/resources";
export type {
  SyncCollectionDescriptor,
  SyncCursor,
  SyncPageRequest,
  SyncResponseMeta,
  SyncStreamDescriptor,
  SyncUpdatePayload,
} from "@getpaseo/protocol/sync/descriptor";
export {
  type CollectionReducer,
  type CollectionState,
  createCollectionReducer,
  decodePersistedSyncState,
  encodePersistedSyncState,
  formatSyncPartitionKey,
  parseSyncPartitionKey,
  type PersistedSyncState,
  type SyncBackoff,
  type SyncOptimisticHandle,
  type SyncOptimisticOverlay,
  type SyncPersistence,
  type SyncReducer,
  type SyncRequestOptions,
  SyncRpcError,
  type SyncSnapshot,
  type SyncStatus,
  type SyncStore,
  type SyncStoreOptions,
  type SyncStreamStoreOptions,
} from "./sync/index.js";
import {
  createTerminalActions,
  type PaseoTerminalActions,
  type PaseoWorkspaceTerminalActions,
} from "./terminals/index.js";
export type {
  PaseoTerminal,
  PaseoTerminalActions,
  PaseoTerminalHandle,
  PaseoTerminalCreateOptions,
  PaseoTerminalListOptions,
  PaseoTerminalListResult,
  PaseoTerminalCaptureOptions,
  PaseoTerminalCaptureResult,
  PaseoWorkspaceTerminalActions,
  PaseoTerminalStreamEvent,
  PaseoTerminalSubscribeOptions,
  PaseoTerminalSubscription,
} from "./terminals/index.js";
import type { PluginTimelineItem } from "@getpaseo/protocol/agent-types";
import type {
  AgentBackgroundWorkItem,
  AgentProviderSwitchTarget,
  AgentQueueItem,
  AgentQueueListResult,
  AgentQueuePromoteResult,
  AgentQueueWithdrawResult,
  FetchAgentsEntry,
  FetchAgentsOptions,
  FetchAgentsPageInfo,
  AgentForkContextPayload,
  FetchAgentTimelineCursor,
  FetchAgentTimelineDirection,
  FetchAgentTimelineOptions,
  FetchAgentTimelinePayload,
  FetchAgentTimelineProjection,
  SendMessageOptions,
  WaitForFinishResult,
} from "./daemon-client.js";

/**
 * Coding turns routinely run for minutes, so the handle waits far longer than
 * the transport's own conservative default.
 */
const DEFAULT_WAIT_FOR_FINISH_MS = 10 * 60_000;

export type ConnectionState =
  | { status: "idle" }
  | { status: "connecting"; attempt: number }
  | { status: "connected" }
  | { status: "disconnected"; reason?: string }
  | { status: "disposed" };

export interface PaseoLogger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface PaseoClientConfig {
  capabilities?: DaemonClientConfig["capabilities"];
  frameCodecs?: DaemonClientConfig["frameCodecs"];
  url: string;
  clientId?: string;
  appVersion?: string;
  runtimeGeneration?: number | null;
  password?: string;
  deviceKeyStore?: DaemonClientConfig["deviceKeyStore"];
  deviceLabel?: DaemonClientConfig["deviceLabel"];
  invite?: DaemonClientConfig["invite"];
  onInviteConsumed?: DaemonClientConfig["onInviteConsumed"];
  serverId?: DaemonClientConfig["serverId"];
  pinnedDaemonPublicKeyB64?: DaemonClientConfig["pinnedDaemonPublicKeyB64"];
  authHeader?: string;
  suppressSendErrors?: boolean;
  logger?: PaseoLogger;
  connectTimeoutMs?: number;
  e2ee?: {
    enabled?: boolean;
    daemonPublicKeyB64?: string;
  };
  reconnect?: {
    enabled?: boolean;
    baseDelayMs?: number;
    maxDelayMs?: number;
  };
  runtimeMetricsIntervalMs?: number;
  runtimeMetricsWindowMs?: number;
}

export interface PaseoWorkspace extends WorkspaceDescriptorPayload {
  /**
   * The pull or merge request of the branch checked out in this workspace. Absent when the host
   * is too old to send it.
   */
  changeRequest?: WorkspaceChangeRequest;
  // COMPAT(githubRuntimeName): replaced by changeRequest in v0.23.0, remove after 2027-06-28.
  /** @deprecated Use changeRequest. */
  githubRuntime?: WorkspaceDescriptorPayload["githubRuntime"];
}
export type PaseoAgent = AgentSnapshotPayload;
export type PaseoAgentListOptions = FetchAgentsOptions;
export interface PaseoAgentListResult {
  subscription?: OwnedSubscription<PaseoAgentListResult>;
  requestId: string;
  subscriptionId?: string | null;
  entries: FetchAgentsEntry[];
  pageInfo: FetchAgentsPageInfo;
}
export type PaseoWorkspaceListOptions = Omit<
  FetchWorkspacesRequestMessage,
  "type" | "requestId"
> & {
  requestId?: string;
};

export interface PaseoWorkspaceListResult {
  subscription?: OwnedSubscription<PaseoWorkspaceListResult>;
  requestId: string;
  subscriptionId?: string | null;
  entries: PaseoWorkspace[];
  pageInfo: FetchWorkspacesResponseMessage["payload"]["pageInfo"];
}

export interface PaseoWorkspaceOpenOptions {
  cwd: string;
  requestId?: string;
}

export type PaseoWorkspaceCreateOptions = Omit<
  WorkspaceCreateRequest,
  "type" | "requestId" | "agent" | "subscribe"
> & {
  requestId?: string;
  agent?: Omit<
    PaseoAgentCreateOptions,
    "worktree" | "git" | "onEvent" | "idempotencyKey" | "requestId"
  >;
  onEvent?: (snapshot: CreationSnapshot) => void;
};

/** What archiving would destroy or interrupt. `plugin` is set when a plugin reported it. */
export type PaseoArchiveWarning = WorkspaceArchiveWarning;

export interface PaseoWorkspaceArchiveOptions {
  /** Archive even when Paseo or a plugin warns. Plugin checks do not run. */
  force?: boolean;
  requestId?: string;
}

export interface PaseoWorkspaceArchiveResult {
  requestId: string;
  workspaceId: string;
  /** Null when the archive did not happen; `warnings` then says why when it was blocked. */
  archivedAt: string | null;
  error: string | null;
  /** Present when warnings blocked the archive. Nothing was changed; pass `force` to proceed. */
  warnings?: PaseoArchiveWarning[];
}

export type PaseoWorkspaceUpdate = Extract<
  SessionOutboundMessage,
  { type: "workspace_update" }
>["payload"];

export type PaseoWorkspaceUpdateHandler = (update: PaseoWorkspaceUpdate) => void;

export interface PaseoWorkspaceHandle {
  readonly id: string;
  readonly projectId: string | null;
  readonly directory: string | null;
  readonly name: string | null;
  readonly status: PaseoWorkspace["status"] | null;
  /** Data plugins stored on the workspace. Paseo never reads a key. */
  readonly metadata: NonNullable<PaseoWorkspace["metadata"]> | null;
  readonly agents: {
    create(options: PaseoWorkspaceAgentCreateOptions): Promise<PaseoAgentHandle>;
  };
  readonly terminals: PaseoWorkspaceTerminalActions;
  /** Scripts and services from the workspace's `paseo.json`. */
  readonly scripts: PaseoWorkspaceScriptsHandle;
  current(): PaseoWorkspace | null;
  refresh(options?: { requestId?: string }): Promise<PaseoWorkspace | null>;
  setTitle(title: string | null, requestId?: string): Promise<{ title: string | null }>;
  /** Top-level keys replace; `null` removes the key. Needs a host with `entityMetadata`. */
  setMetadata(patch: Record<string, JsonValue>): Promise<void>;
  setPinned(pinned: boolean): Promise<{ pinnedAt: string | null }>;
  /** `color` applies only when the label is new; an existing label keeps its own. */
  setLabel(
    name: string,
    options: { assigned: boolean; color?: PaseoWorkspaceLabelColor },
  ): Promise<{ labels: string[] }>;
  /** Clears the attention state of the workspace's agents. */
  clearAttention(options?: PaseoRequestOptions): Promise<void>;
  markUnread(options?: PaseoRequestOptions): Promise<void>;
  /**
   * Asks the forge about the branch checked out in this workspace and returns the answer.
   * Observing clients receive it too. Calls within a few seconds share one lookup.
   */
  refreshChangeRequest(options?: PaseoRequestOptions): Promise<WorkspaceChangeRequest>;
  /** Says whether this archived workspace can be restored. */
  inspectRecovery(options?: PaseoRequestOptions): Promise<PaseoWorkspaceRecoveryState>;
  /** Brings an archived workspace back. Waits without a deadline unless `timeoutMs` is set. */
  restore(options?: PaseoRequestOptions): Promise<void>;
  setBaseBranch(options: {
    baseRef: string;
    requestId?: string;
  }): Promise<{ baseRef: string | null }>;
  archive(options?: PaseoWorkspaceArchiveOptions): Promise<PaseoWorkspaceArchiveResult>;
  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15.
  /** @deprecated Pass `{ requestId }` instead. */
  archive(requestId: string | undefined): Promise<PaseoWorkspaceArchiveResult>;
  /**
   * Subscribes to already-emitted daemon workspace_update events for this id.
   * This returns a local unsubscribe function; it does not own app cache state or
   * send a daemon unsubscribe RPC. Call `workspaces.list({ subscribe: {} })` when
   * the daemon should start streaming workspace directory updates.
   */
  subscribe(handler: (update: PaseoWorkspaceUpdate) => void): () => void;
}

export interface PaseoWorkspaceActions {
  /** The host's catalog of workspace labels. */
  readonly labels: PaseoWorkspaceLabelActions;
  listArchived(
    options?: PaseoWorkspaceArchivedListOptions,
  ): Promise<PaseoWorkspaceArchivedListResult>;
  list(options: PaseoWorkspaceListOptions & { subscribe: {} }): Promise<
    PaseoWorkspaceListResult & {
      subscriptionId: string;
      subscription: OwnedSubscription<PaseoWorkspaceListResult>;
    }
  >;
  list(options?: PaseoWorkspaceListOptions): Promise<PaseoWorkspaceListResult>;
  ref(workspace: string | PaseoWorkspace): PaseoWorkspaceHandle;
  open(
    input: string | PaseoWorkspaceOpenOptions,
    requestId?: string,
  ): Promise<PaseoWorkspaceHandle>;
  create(options: PaseoWorkspaceCreateOptions): Promise<PaseoWorkspaceHandle>;
  archive(
    workspace: string | PaseoWorkspaceHandle,
    options?: PaseoWorkspaceArchiveOptions,
  ): Promise<PaseoWorkspaceArchiveResult>;
  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15.
  /** @deprecated Pass `{ requestId }` instead. */
  archive(
    workspace: string | PaseoWorkspaceHandle,
    requestId: string | undefined,
  ): Promise<PaseoWorkspaceArchiveResult>;
  /**
   * Local event subscription over the low-level driver's workspace_update stream.
   * The returned function only removes this SDK listener.
   */
  subscribe(handler: PaseoWorkspaceUpdateHandler): () => void;
}

type PaseoAgentSessionConfig = CreateAgentRequestMessage["config"];
export type PaseoAgentProvider = PaseoAgentSessionConfig["provider"];

export type PaseoProviderFeatureValues = Record<string, unknown>;

export interface PaseoAgentConfig {
  /** Provider and model in `provider/model` format. */
  provider: string;
  modeId?: PaseoAgentSessionConfig["modeId"];
  thinkingOptionId?: PaseoAgentSessionConfig["thinkingOptionId"];
  /** @deprecated Put these in `options`; they are folded into it on send. */
  featureValues?: PaseoProviderFeatureValues;
  /**
   * JSON-safe provider settings, validated by the selected provider. They include the settings the
   * provider offers a composer control for, such as `service_tier` or `fast_mode`.
   */
  options?: PaseoAgentSessionConfig["providerOptions"];
  systemPrompt?: PaseoAgentSessionConfig["systemPrompt"];
  toolPolicy?: PaseoAgentSessionConfig["toolPolicy"];
  mcpServers?: PaseoAgentSessionConfig["mcpServers"];
}

export interface PaseoAgentCreateOptions {
  idempotencyKey?: string;
  agentId?: string;
  onEvent?: (snapshot: CreationSnapshot) => void;
  config: PaseoAgentConfig;
  cwd: string;
  parent?: string | AgentAddress | PaseoAgentHandle;
  title?: PaseoAgentSessionConfig["title"];
  env?: CreateAgentRequestMessage["env"];
  prompt?: string;
  clientMessageId?: string;
  outputSchema?: Record<string, unknown>;
  images?: CreateAgentRequestMessage["images"];
  attachments?: CreateAgentRequestMessage["attachments"];
  git?: CreateAgentRequestMessage["git"];
  worktree?: CreateAgentRequestMessage["worktree"];
  autoArchive?: CreateAgentRequestMessage["autoArchive"];
  /**
   * Creates a background agent: hidden from default lists, tabs, the parent's subagent track
   * and notifications, and still addressable by id. A workspace this call creates is
   * background too. With a parent and no value, the parent's own background applies.
   */
  background?: CreateAgentRequestMessage["background"];
  requestId?: string;
  labels?: Record<string, string>;
  /** Data plugins store on the agent: JSON values under keys such as `"linear.issue"`. */
  metadata?: CreateAgentRequestMessage["metadata"];
}

export type PaseoWorkspaceAgentCreateOptions = Omit<PaseoAgentCreateOptions, "cwd">;

export interface PaseoAgentRefetchResult {
  agent: PaseoAgent;
  project: ProjectPlacementPayload | null;
}

export interface PaseoAgentTimelineRefetchOptions {
  direction?: FetchAgentTimelineDirection;
  cursor?: FetchAgentTimelineCursor;
  /**
   * Maximum projected entries to return, capped at the host's page budget (200 rows / 512 KiB).
   * Omitted or `0` returns one default bounded page.
   */
  limit?: number;
  projection?: FetchAgentTimelineProjection;
  /**
   * Extends `tail` and `before` pages back toward the start of the oldest turn reached while
   * staying within the host's page budget. A large turn can span multiple pages; while `hasOlder`
   * is true, follow `startCursor` with `before` requests or use `pages()`.
   */
  wholeTurns?: boolean;
  requestId?: string;
  /** How long to wait for the host to answer. */
  timeoutMs?: number;
  /** Cancels the request if aborted before the host answers. */
  signal?: AbortSignal;
}

export interface PaseoAgentTimelineSearchOptions extends PaseoRequestOptions {
  /** `nextCursor` of the previous page. Omit for the first page. */
  cursor?: number;
}

export interface PaseoAgentTimelineSearchLocation {
  /** Timeline position of the matching message. */
  readonly seq: number;
  readonly role: "user" | "assistant";
  /** Estimated number of matches in the message. Absent on hosts older than v0.9.0. */
  readonly count?: number;
}

export interface PaseoAgentTimelineSearchResult {
  /** Timeline epoch the `seq` values belong to. */
  readonly epoch: string;
  readonly locations: readonly PaseoAgentTimelineSearchLocation[];
  /** `null` on the last page. */
  readonly nextCursor: number | null;
}

export interface PaseoAgentTimelinePrompt {
  readonly seq: number;
  readonly timestamp: string;
  readonly preview: string;
}

export interface PaseoAgentTimelinePromptsResult {
  /** Timeline epoch the `seq` values belong to. */
  readonly epoch: string;
  readonly prompts: readonly PaseoAgentTimelinePrompt[];
}

/** The provider and settings a chat moves to. Settings you leave out use the provider default. */
export interface PaseoAgentProviderSwitchTarget {
  provider: PaseoAgentProvider;
  /** Model ID. `null` or omitted uses the provider default. */
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  /** Provider options for the new session. */
  options?: Record<string, unknown>;
}

export interface PaseoAgentSendOptions extends Omit<SendMessageOptions, "providerSwitch"> {
  /**
   * Switches the chat to this provider when the message leaves the queue, then runs the message
   * there. Requires `activeTurnBehavior: "queue"`. Set the mode with `modeId`, not `sessionMode`.
   */
  providerSwitch?: PaseoAgentProviderSwitchTarget;
}

export interface PaseoAgentRunOptions extends PaseoAgentSendOptions {
  timeoutMs?: number;
}

export type PaseoAgentRunResult = WaitForFinishResult;
export type PaseoAgentPermissionResponse = AgentPermissionResponse;

export interface PaseoAgentRespondToPermissionOptions {
  requestId: string;
  response: PaseoAgentPermissionResponse;
  /** Resolve once the host confirms the response instead of once it is sent. */
  wait?: boolean;
  /** How long to wait for that confirmation when `wait` is true. Defaults to 15 seconds. */
  timeoutMs?: number;
}

export interface PaseoAgentUpdatePatch {
  /** New title. A blank title is ignored. */
  title?: string;
  /** Labels merged onto the agent; keys you leave out are kept. */
  labels?: Record<string, string>;
}

export interface PaseoAgentConfigPatch {
  /** Model ID, or `null` to return to the provider default. */
  model?: string | null;
  modeId?: string;
  /** Thinking option ID, or `null` to return to the provider default. */
  thinkingOptionId?: string | null;
  /** Provider options: top-level keys replace, `null` removes the key. */
  options?: Record<string, unknown>;
}

export interface PaseoAgentApplyConfigOptions extends PaseoRequestOptions {
  /** Reject the change if the agent no longer runs on this provider. */
  expectedProvider?: PaseoAgentProvider;
}

export type PaseoAgentProviderNotice = AgentProviderNotice;

export interface PaseoAgentApplyConfigResult {
  /** A message from the provider about how the change takes effect. */
  readonly notice: PaseoAgentProviderNotice | null;
}

export type PaseoAgentRewindMode = "conversation" | "files" | "both";

export interface PaseoAgentRewindOptions extends PaseoRequestOptions {
  /** The user message to rewind to. */
  messageId: string;
  /** `capabilities.supportsRewind*` says which modes the agent supports. */
  mode: PaseoAgentRewindMode;
}

export interface PaseoAgentForkContextOptions extends PaseoRequestOptions {
  /** Take history up to this timeline position. */
  boundaryCursor?: FetchAgentTimelineCursor;
  /** Take history up to this message. */
  boundaryMessageId?: string;
}

export interface PaseoAgentForkContextResult {
  /** Pass this in `attachments` when creating the new agent. `null` when there is no history. */
  readonly attachment: AgentForkContextPayload["attachment"];
  readonly itemCount: number;
  readonly boundaryMessageId: string | null;
  readonly boundaryCursor: FetchAgentTimelineCursor | null;
}

export interface PaseoAgentSwitchProviderOptions
  extends PaseoAgentProviderSwitchTarget, PaseoRequestOptions {
  /**
   * What to do with a running turn. `"reject"` (the default) refuses the switch; `"interrupt"`
   * stops the turn once the new provider is known to be available. A turn waiting for a
   * permission answer always refuses the switch.
   */
  activeTurnBehavior?: "reject" | "interrupt";
}

export interface PaseoAgentSwitchProviderResult {
  readonly agent: PaseoAgent;
}

export interface PaseoAgentCommandsOptions {
  requestId?: string;
}

export type PaseoAgentCommandsResult = ListCommandsResponse["payload"];

export type PaseoAgentUpdate = Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"];

export type PaseoAgentStream = Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"];

export type PaseoAgentUpdateHandler = (update: PaseoAgentUpdate) => void;

export type PaseoAgentTimelineEvent =
  | PaseoAgentStream
  | {
      agentId: string;
      event: { type: "replacement"; epoch: string };
    }
  | {
      /**
       * A conversation rewind removed the rows anchored in `[retireFromSeq, seq)` from the active
       * history. Rows after `seq` belong to the rewound conversation.
       */
      agentId: string;
      event: { type: "rewind"; epoch: string; seq: number; retireFromSeq: number };
    }
  | {
      agentId: string;
      subscriptionId: string;
      event: { type: "subscription_restored" };
    }
  | { agentId: string; event: { type: "error"; error: string } };

export type PaseoAgentTimelineSubscription = ReturnType<DaemonClient["subscribeAgentTimeline"]>;

export interface PaseoAgentTimelineHandle {
  append(item: Omit<PluginTimelineItem, "pluginId">): Promise<{ seq: number; epoch: string }>;
  /**
   * Fetches a fresh timeline page through the existing daemon RPC. If the daemon
   * includes an agent snapshot in the response, the parent handle is updated to
   * that value.
   */
  refetch(options?: PaseoAgentTimelineRefetchOptions): Promise<FetchAgentTimelinePayload>;
  /**
   * Walks bounded timeline pages one RPC at a time (`tail` -> `before`, or `after` when starting
   * forward from a cursor). Validates monotonic cursors, honors `signal`, rejects if history resets
   * or changes epoch mid-walk, and never issues `limit: 0`.
   */
  pages(options?: PaseoAgentTimelinePagesOptions): AsyncIterable<FetchAgentTimelinePayload>;
  /**
   * Fetches timeline history into memory in chronological order by walking bounded `pages()` RPCs.
   * Never issues an unbounded `limit: 0` request.
   *
   * Avoid on long chats: buffering an entire history uses memory proportional to chat length and
   * issues many round trips. Prefer `refetch()` for a single recent window or `pages()` to stream
   * and stop early. Pass `maxEntries` and `signal` when you must bound work.
   */
  fetchAll(options?: PaseoAgentTimelineFetchAllOptions): Promise<PaseoAgentTimelineFetchAllResult>;
  /**
   * Delivers live events only. After reconnect, subscription_restored precedes
   * subsequent updates. History may have been missed; use refetch() to request
   * the range you need. No history is fetched automatically. A replacement event
   * invalidates the previous epoch. A rewind event removes `[retireFromSeq, seq)`
   * from the active history without changing the epoch. Subscription errors
   * release this observation.
   * Await the returned unsubscribe function's `ready` promise before starting
   * work that must be observed. It rejects if establishment fails.
   */
  subscribe(handler: (event: PaseoAgentTimelineEvent) => void): PaseoAgentTimelineSubscription;
  /**
   * Searches the agent's whole history, one page at a time. Rejects when the history changes
   * between pages; search again from the first page.
   */
  search(
    query: string,
    options?: PaseoAgentTimelineSearchOptions,
  ): Promise<PaseoAgentTimelineSearchResult>;
  /** Every prompt in the agent's history, with its timeline position and a short preview. */
  listPrompts(options?: PaseoRequestOptions): Promise<PaseoAgentTimelinePromptsResult>;
}

export type PaseoAgentBackgroundWorkItem = AgentBackgroundWorkItem;

export interface PaseoAgentBackgroundWorkHandle {
  /** Stop one item and wait for provider confirmation. */
  stop(
    item: PaseoAgentBackgroundWorkItem,
    options?: { requestId?: string; timeout?: number },
  ): Promise<void>;
  /** Reads the agent's current background work once. */
  list(options?: { requestId?: string; timeout?: number }): Promise<PaseoAgentBackgroundWorkItem[]>;
  /**
   * Calls `listener` with the agent's current list once the subscription is established, again
   * after each reconnect, then with the full list each time it changes. Returns the unsubscribe
   * function.
   *
   * When reading the current list fails, `options.onError` receives the error and `listener` is
   * not called; without `onError` the error is logged. The read is not retried: the next
   * reconnect reads the list again.
   */
  subscribe(
    listener: (items: PaseoAgentBackgroundWorkItem[]) => void,
    options?: PaseoAgentBackgroundWorkSubscribeOptions,
  ): () => void;
}

export interface PaseoAgentBackgroundWorkSubscribeOptions {
  /** Receives the error when reading the agent's current list fails. */
  onError?: (error: unknown) => void;
}

export type PaseoAgentQueueItem = AgentQueueItem;
export type PaseoAgentQueueState = AgentQueueListResult;
export type PaseoAgentQueueWithdrawResult = AgentQueueWithdrawResult;
export type PaseoAgentQueuePromoteResult = AgentQueuePromoteResult;

export interface PaseoAgentQueueSubscribeOptions {
  /** Receives the error when reading the agent's current queue fails. */
  onError?: (error: unknown) => void;
}

export interface PaseoAgentQueueHandle {
  list(options?: { requestId?: string; timeout?: number }): Promise<PaseoAgentQueueState>;
  withdraw(
    messageId: string,
    options?: { requestId?: string; timeout?: number },
  ): Promise<PaseoAgentQueueWithdrawResult>;
  promote(
    messageId: string,
    activeTurnBehavior: ActiveTurnBehavior,
    options?: { requestId?: string; timeout?: number },
  ): Promise<PaseoAgentQueuePromoteResult>;
  subscribe(
    listener: (state: PaseoAgentQueueState) => void,
    options?: PaseoAgentQueueSubscribeOptions,
  ): () => void;
}

export interface PaseoAgentHandle {
  readonly id: string;
  readonly address: AgentAddress;
  /**
   * `workspaceId` through `background` mirror the last snapshot this handle
   * observed. A handle from `ref()` reads `null` for all of them until
   * `refresh()`, `run()`, `waitForFinish()`, a timeline refetch, or
   * `subscribe()` delivers a snapshot. Optional snapshot values also read as
   * `null`; use `current()` when you need to distinguish those states.
   */
  readonly workspaceId: string | null;
  readonly cwd: string | null;
  readonly status: PaseoAgent["status"] | null;
  readonly capabilities: PaseoAgent["capabilities"] | null;
  readonly availableModes: PaseoAgent["availableModes"] | null;
  readonly pendingPermissions: PaseoAgent["pendingPermissions"] | null;
  readonly activeTurn: NonNullable<PaseoAgent["activeTurn"]> | null;
  readonly lastUsage: NonNullable<PaseoAgent["lastUsage"]> | null;
  readonly lastError: NonNullable<PaseoAgent["lastError"]> | null;
  /** @deprecated Use `controls` and `options`. */
  readonly features: NonNullable<PaseoAgent["features"]> | null;
  /** The provider options the agent runs with: `config.json` defaults merged with its own. */
  readonly options: NonNullable<PaseoAgent["options"]> | null;
  /** How the provider wants its options drawn. Controls hold no value; read `options`. */
  readonly controls: NonNullable<PaseoAgent["controls"]> | null;
  /** Data plugins stored on the agent. Paseo never reads a key. */
  readonly metadata: NonNullable<PaseoAgent["metadata"]> | null;
  readonly runtimeInfo: NonNullable<PaseoAgent["runtimeInfo"]> | null;
  readonly archivedAt: NonNullable<PaseoAgent["archivedAt"]> | null;
  readonly provider: PaseoAgent["provider"] | null;
  readonly title: string | null;
  readonly labels: Readonly<PaseoAgent["labels"]> | null;
  readonly model: string | null;
  readonly currentModeId: string | null;
  /** The configured thinking option; `null` also means the provider default. */
  readonly thinkingOptionId: string | null;
  /** The thinking option in use, including a provider default. */
  readonly effectiveThinkingOptionId: string | null;
  readonly requiresAttention: boolean | null;
  readonly attentionReason: NonNullable<PaseoAgent["attentionReason"]> | null;
  readonly attentionTimestamp: string | null;
  readonly sessionMetrics: NonNullable<PaseoAgent["sessionMetrics"]> | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly lastUserMessageAt: string | null;
  /** Hidden from default lists, tabs and notifications. */
  readonly background: boolean | null;
  readonly timeline: PaseoAgentTimelineHandle;
  readonly backgroundWork: PaseoAgentBackgroundWorkHandle;
  readonly queue: PaseoAgentQueueHandle;
  /** Subagents the provider runs inside this agent's session, not Paseo child agents. */
  readonly providerSubagents: PaseoAgentProviderSubagentsHandle;
  current(): PaseoAgent | null;
  refresh(requestId?: string): Promise<PaseoAgentRefetchResult | null>;
  /**
   * Reopens the provider session with current configuration, rerunning session-open hooks.
   * Interrupts a running turn and returns the refreshed snapshot.
   */
  reload(options?: { requestId?: string }): Promise<PaseoAgentRefetchResult | null>;
  send(text: string, options?: PaseoAgentSendOptions): Promise<void>;
  /** Stops the running turn. */
  cancel(options?: PaseoRequestOptions): Promise<void>;
  /** Permanently deletes the agent and its history. Use `archive()` to keep them. */
  delete(options?: PaseoRequestOptions): Promise<void>;
  unarchive(options?: PaseoRequestOptions): Promise<void>;
  clearAttention(options?: PaseoRequestOptions): Promise<void>;
  update(patch: PaseoAgentUpdatePatch, options?: PaseoRequestOptions): Promise<void>;
  /**
   * Changes model, mode, thinking and provider options in one request, so nothing else can
   * interleave between them. A provider rejection can still leave some of them applied.
   */
  applyConfig(
    patch: PaseoAgentConfigPatch,
    options?: PaseoAgentApplyConfigOptions,
  ): Promise<PaseoAgentApplyConfigResult>;
  /** Returns the conversation, the files, or both to an earlier user message. */
  rewind(options: PaseoAgentRewindOptions): Promise<void>;
  /** Packages the agent's history as an attachment for a new agent. */
  buildForkContext(options?: PaseoAgentForkContextOptions): Promise<PaseoAgentForkContextResult>;
  /**
   * Moves the chat to another provider without sending a prompt. The next prompt you send runs
   * there and carries the earlier conversation. Throws `AgentProviderSwitchError` when the host
   * rejects the switch.
   */
  switchProvider(options: PaseoAgentSwitchProviderOptions): Promise<PaseoAgentSwitchProviderResult>;
  respondToPermission(options: PaseoAgentRespondToPermissionOptions): Promise<void>;
  /**
   * Changes the agent's own options: top-level keys replace, `null` removes the key so the
   * `config.json` default (or the provider's own default) applies again. Resolves once the
   * provider has applied the patch; a provider that cannot apply a key live rejects it.
   */
  setOptions(patch: Record<string, unknown>): Promise<void>;
  /** Top-level keys replace; `null` removes the key. Needs a host with `entityMetadata`. */
  setMetadata(patch: Record<string, JsonValue>): Promise<void>;
  /** Sends a prompt and resolves when that turn finishes or needs attention. */
  run(text: string, options?: PaseoAgentRunOptions): Promise<PaseoAgentRunResult>;
  /** Waits for the current turn, including one started with `prompt`. */
  waitForFinish(timeoutMs?: number): Promise<PaseoAgentRunResult>;
  /**
   * Asks the running session for the slash commands and skills it actually
   * loaded. Providers answer from the live session, so this sees built-in and
   * bundled entries that no directory scan can find. The payload carries its own
   * `error` string; a provider that cannot answer reports it there rather than
   * rejecting.
   */
  commands(options?: PaseoAgentCommandsOptions): Promise<PaseoAgentCommandsResult>;
  archive(): Promise<{ archivedAt: string }>;
  detach(): Promise<void>;
  subscribe(handler: (update: PaseoAgentUpdate) => void): () => void;
}

export interface PaseoAgentActions {
  list(options: PaseoAgentListOptions & { subscribe: {} }): Promise<
    PaseoAgentListResult & {
      subscriptionId: string;
      subscription: OwnedSubscription<PaseoAgentListResult>;
    }
  >;
  list(options?: PaseoAgentListOptions): Promise<PaseoAgentListResult>;
  ref(agent: string | PaseoAgent): PaseoAgentHandle;
  create(options: PaseoAgentCreateOptions): Promise<PaseoAgentHandle>;
  /** Lists provider sessions that no agent holds and `import` can bring in. */
  listRecentProviderSessions(
    options?: PaseoRecentProviderSessionsOptions,
  ): Promise<PaseoRecentProviderSessionsResult>;
  /** Imports a provider session as an agent. */
  import(options: PaseoAgentImportOptions): Promise<PaseoAgentHandle>;
  /**
   * Local event subscription over the low-level driver's agent_update stream.
   * The returned function only removes this SDK listener.
   */
  subscribe(handler: PaseoAgentUpdateHandler): () => void;
  /**
   * Calls `listener` with the host's attention alerts: an agent finished, failed or asks for
   * permission. Not every turn raises one. Delivers live events only: await `ready` before starting work whose outcome you must hear about. Release it by
   * calling it, with `release()`, or by disposing the API.
   */
  subscribeAttention(
    listener: (event: PaseoAgentAttentionEvent) => void,
  ): PaseoAgentAttentionSubscription;
}

export type PaseoProviderModelsResult = ListProviderModelsResponseMessage["payload"];
export type PaseoProviderModesResult = ListProviderModesResponseMessage["payload"];
type PaseoProviderControlsDraft = ProviderControlsListRequestMessage["draftConfig"];
export interface PaseoProviderControlsInput extends Omit<
  PaseoProviderControlsDraft,
  "provider" | "model"
> {
  /** Provider and model in `provider/model` format. */
  provider: string;
}
export type PaseoProviderControlsResult = ProviderControlsListResponseMessage["payload"];
/** @deprecated Use `PaseoProviderControlsInput`. */
export type PaseoProviderFeaturesInput = Omit<
  ListProviderFeaturesRequestMessage["draftConfig"],
  "provider" | "model"
> & { provider: string };
/** @deprecated Use `PaseoProviderControlsResult`. */
export type PaseoProviderFeaturesResult = ListProviderFeaturesResponseMessage["payload"];
export type PaseoProviderAvailabilityResult = ListAvailableProvidersResponse["payload"];
export type PaseoProviderSnapshotResult = GetProvidersSnapshotResponseMessage["payload"];
export type PaseoProviderSnapshotUpdate = Extract<
  SessionOutboundMessage,
  { type: "providers_snapshot_update" }
>["payload"];
export type PaseoProviderRefreshResult = RefreshProvidersSnapshotResponseMessage["payload"];
export type PaseoProviderDiagnosticResult = ProviderDiagnosticResponseMessage["payload"];
export type PaseoProviderUsageResult = ProviderUsageListResponseMessage["payload"];
export interface PaseoProviderUsageOptions {
  requestId?: string;
}

export interface PaseoProviderListOptions {
  cwd?: string;
  requestId?: string;
}

export interface PaseoProviderRefreshOptions {
  cwd?: string;
  providers?: PaseoAgentProvider[];
  requestId?: string;
}

export interface PaseoProviderWaitOptions extends PaseoProviderListOptions {
  timeoutMs?: number;
}

export interface PaseoProviderActions {
  listModels(
    provider: PaseoAgentProvider,
    options?: PaseoProviderListOptions,
  ): Promise<PaseoProviderModelsResult>;
  listModes(
    provider: PaseoAgentProvider,
    options?: PaseoProviderListOptions,
  ): Promise<PaseoProviderModesResult>;
  /**
   * The controls a draft agent would show and the options it would run with, resolved by the
   * daemon from `config.json` defaults and the draft's own `providerOptions`.
   */
  listControls(
    draftConfig: PaseoProviderControlsInput,
    options?: { requestId?: string },
  ): Promise<PaseoProviderControlsResult>;
  /** @deprecated Use `listControls`. */
  listFeatures(
    draftConfig: PaseoProviderFeaturesInput,
    options?: { requestId?: string },
  ): Promise<PaseoProviderFeaturesResult>;
  listAvailable(options?: { requestId?: string }): Promise<PaseoProviderAvailabilityResult>;
  snapshot(options?: PaseoProviderListOptions): Promise<PaseoProviderSnapshotResult>;
  /** Resolves after the daemon's lazy provider discovery has finished. */
  waitForReady(options?: PaseoProviderWaitOptions): Promise<PaseoProviderSnapshotResult>;
  refresh(options?: PaseoProviderRefreshOptions): Promise<PaseoProviderRefreshResult>;
  diagnostic(
    provider: PaseoAgentProvider,
    options?: { requestId?: string },
  ): Promise<PaseoProviderDiagnosticResult>;
  /** @deprecated Use `paseo.usage.list()`. */
  listUsage(options?: PaseoProviderUsageOptions): Promise<PaseoProviderUsageResult>;
  subscribe(handler: (update: PaseoProviderSnapshotUpdate) => void): () => void;
}

export interface PaseoConfigActions {
  /**
   * Reads daemon config through the existing config RPC. Provider profiles,
   * custom provider entries, keys/env, custom binaries, and provider enablement
   * are currently config-file-shaped daemon state, so the SDK exposes this raw
   * typed surface instead of pretending there are higher-level provider-settings
   * RPCs.
   */
  get(requestId?: string): Promise<{ requestId: string; config: MutableDaemonConfig }>;
  /**
   * Patches daemon config through the existing config RPC. The daemon validates
   * and persists supported fields; unsupported provider/settings workflows remain
   * daemon gaps until first-class RPCs exist.
   */
  patch(
    config: MutableDaemonConfigPatch,
    requestId?: string,
  ): Promise<{ requestId: string; config: MutableDaemonConfig }>;
}

export interface AccessStatus {
  policy: AccessPolicy;
  currentAccount: AccessAccountSummary & { permissions: DaemonPermission[] };
}

export interface PaseoAccessActions {
  status(): Promise<AccessStatus>;
  setPolicy(input: { mode?: AccessMode; relayRequiresAuth?: true }): Promise<AccessPolicy>;
  accounts: {
    list(): Promise<AccessAccountsSnapshot>;
    observe(listener: (snapshot: AccessAccountsSnapshot) => void): () => void;
    upsertExternal(input: AccessAccountUpsertExternalInput): Promise<AccessAccountEntry>;
    update(
      accountId: string,
      patch: {
        label?: string;
        permissions?: readonly DaemonPermission[];
        metadata?: Record<string, JsonValue>;
      },
    ): Promise<AccessAccountEntry>;
    revoke(accountId: string): Promise<{ revoked: boolean }>;
  };
  credentials: {
    revoke(credentialId: string): Promise<{ revoked: boolean }>;
  };
  invitations: {
    create(
      input: AccessInvitationRequest,
    ): Promise<{ invitation: AccessInvitationSummary; token: string }>;
    list(): Promise<AccessInvitationSummary[]>;
    revoke(invitationId: string): Promise<{ revoked: boolean }>;
  };
  sessions: {
    list(options?: { includeInternal?: boolean }): Promise<DaemonSessionSummary[]>;
    evict(target: AccessSessionEvictTarget): Promise<{ evicted: number }>;
    setScope(
      sessionId: string,
      scope: SessionScope | null,
    ): Promise<{ sessionId: string; updated: boolean; scope: SessionScope | null }>;
  };
}

export interface PaseoApi {
  readonly hosts: PaseoHostActions;
  readonly authentication: DaemonClient["authentication"];
  readonly access: PaseoAccessActions;
  dispose(): Promise<void>;
  observeEvents: DaemonClient["observeEvents"];
  readonly terminals: PaseoTerminalActions;
  readonly workspaces: PaseoWorkspaceActions;
  readonly projects: PaseoProjectActions;
  readonly agents: PaseoAgentActions;
  readonly providers: PaseoProviderActions;
  /** Quota and balance reports for the accounts on the host. Needs the `daemon.read` permission. */
  readonly usage: PaseoUsageActions;
  /** Prompts the host runs on a cron cadence. Needs the `automation.manage` permission. */
  readonly schedules: PaseoScheduleActions;
  readonly config: PaseoConfigActions;
}

export interface PaseoClient extends PaseoApi {
  connect(): Promise<void>;
  close(): Promise<void>;
  ensureConnected(): void;
  getConnectionState(): ConnectionState;
}

function toProviderSwitchTarget({
  options,
  ...target
}: PaseoAgentProviderSwitchTarget): AgentProviderSwitchTarget {
  return { ...target, ...(options !== undefined ? { providerOptions: options } : {}) };
}

function toSendMessageOptions({
  providerSwitch,
  ...options
}: PaseoAgentSendOptions = {}): SendMessageOptions {
  return {
    ...options,
    ...(providerSwitch ? { providerSwitch: toProviderSwitchTarget(providerSwitch) } : {}),
  };
}

export function createPaseoClient(config: PaseoClientConfig): PaseoClient {
  const daemonClient = new DaemonClient({
    ...config,
    capabilities: { ...SDK_CLIENT_CAPABILITIES, ...config.capabilities },
    clientId: config.clientId ?? createGeneratedClientId(),
    clientType: "cli",
  });
  const api = createPaseoApi(daemonClient);
  return {
    ...api,
    connect: () => daemonClient.connect(),
    close: async () => {
      try {
        await api.dispose();
      } finally {
        await daemonClient.close();
      }
    },
    ensureConnected: () => daemonClient.ensureConnected(),
    getConnectionState: () => daemonClient.getConnectionState(),
  };
}

function toDaemonAgentCreateOptions(
  options: PaseoAgentCreateOptions,
  placement?: { workspaceId: string; cwd: string },
  serverId?: string,
): CreateAgentRequestOptions {
  const { config: agentConfig, cwd, parent, title, prompt, ...requestOptions } = options;
  const {
    provider: providerModel,
    options: ownOptions,
    featureValues,
    ...runtimeConfig
  } = agentConfig;
  // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. An explicit option wins.
  const providerOptions = featureValues ? { ...featureValues, ...ownOptions } : ownOptions;
  const { provider, model } = parseProviderModel(providerModel);
  const relationship = parent ? encodeParent(parent, serverId) : {};
  return {
    ...requestOptions,
    config: {
      ...runtimeConfig,
      provider,
      model,
      cwd: placement?.cwd ?? cwd,
      ...(title !== undefined ? { title } : {}),
      ...(providerOptions !== undefined ? { providerOptions } : {}),
    },
    ...(placement ? { workspaceId: placement.workspaceId } : {}),
    ...(parent
      ? {
          ...relationship,
          labels: { ...requestOptions.labels, ...relationship.labels },
        }
      : {}),
    ...(prompt !== undefined ? { initialPrompt: prompt } : {}),
  };
}

export function createPaseoApi(
  daemonClient: DaemonClient,
  scopeOptions?: { signal?: AbortSignal },
): PaseoApi {
  const resources = new Set<OwnedResource<unknown>>();
  const agentListeners = new Set<PaseoAgentUpdateHandler>();
  const workspaceListeners = new Set<PaseoWorkspaceUpdateHandler>();
  const lifetime = new AbortController();
  const assertActive = () => {
    if (!lifetime.signal.aborted) return;
    // A closed client says why, which explains more than this API's own state.
    daemonClient.assertOpen();
    throw new Error("Paseo API is disposed");
  };
  // dispose() releases what is still open. `closed` forgets the rest, however each one ended.
  const own: Own = (create) => {
    assertActive();
    const resource = create();
    resources.add(resource);
    void resource.closed.then(() => resources.delete(resource));
    return resource.handle;
  };
  const ownObservation = <T extends OwnedSubscription<unknown>>(create: () => T): T =>
    own(() => observationResource(create()));
  const listenAgents = (handler: PaseoAgentUpdateHandler) => {
    assertActive();
    agentListeners.add(handler);
    return () => {
      agentListeners.delete(handler);
    };
  };
  const listenWorkspaces = (handler: PaseoWorkspaceUpdateHandler) => {
    assertActive();
    workspaceListeners.add(handler);
    return () => {
      workspaceListeners.delete(handler);
    };
  };
  const createAgentHandle = createAgentHandleFactory(
    daemonClient,
    listenAgents,
    (agentId, handler) =>
      own(() =>
        subscribeTimeline(agentId, daemonClient.observeTimeline([agentId]), handler, (error) =>
          console.error("Timeline subscription cleanup failed", error),
        ),
      ),
    () => ownObservation(() => daemonClient.observeAgentBackgroundWork()),
    own,
  );
  const createAgent = async (
    options: PaseoAgentCreateOptions,
    placement?: { workspaceId: string; cwd: string },
  ) => {
    const serverId = daemonClient.getLastServerInfoMessage()?.serverId;
    const foreignParent =
      options.background === undefined ? foreignParentHandle(options.parent, serverId) : null;
    const resolved = foreignParent
      ? await inheritParentBackground(options, foreignParent)
      : options;
    const agent = await daemonClient.createAgent(
      toDaemonAgentCreateOptions(resolved, placement, serverId),
    );
    return createAgentHandle(agent);
  };
  const terminals = createTerminalActions(
    daemonClient,
    async (workspaceId) => {
      const workspace = await createWorkspaceHandle(workspaceId).refresh();
      if (!workspace?.workspaceDirectory) {
        throw new Error(`Workspace ${workspaceId} is not active or has no available directory`);
      }
      return workspace.workspaceDirectory;
    },
    own,
  );
  const createWorkspaceHandle = createWorkspaceHandleFactory(
    daemonClient,
    createAgent,
    terminals,
    listenWorkspaces,
  );

  let disposal: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (disposal) return disposal;
    lifetime.abort();
    scopeOptions?.signal?.removeEventListener("abort", abort);
    agentListeners.clear();
    workspaceListeners.clear();
    disposal = Promise.allSettled([...resources].map((resource) => resource.release())).then(
      (results) => {
        resources.clear();
        const failures = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (failures.length)
          throw new AggregateError(failures, "Failed to release API subscriptions");
        return undefined;
      },
    );
    return disposal;
  };
  const abort = () => {
    void dispose().catch((error) => console.error("API subscription cleanup failed", error));
  };
  if (scopeOptions?.signal?.aborted) abort();
  else scopeOptions?.signal?.addEventListener("abort", abort, { once: true });

  const observeEvents: DaemonClient["observeEvents"] = (events, options) =>
    ownObservation(() => daemonClient.observeEvents(events, options));

  const subscribeEvent = (
    event: "project.update" | "providers_snapshot_update",
    update: (message: SessionOutboundMessage) => void,
  ): (() => void) => {
    const observation = observeEvents([event]);
    observation.subscribe({ snapshot: () => {}, update });
    return () => {
      void observation
        .release()
        .catch((error) => console.error("Event subscription cleanup failed", error));
    };
  };

  function listWorkspaces(options: PaseoWorkspaceListOptions & { subscribe: {} }): Promise<
    PaseoWorkspaceListResult & {
      subscriptionId: string;
      subscription: OwnedSubscription<PaseoWorkspaceListResult>;
    }
  >;
  function listWorkspaces(options?: PaseoWorkspaceListOptions): Promise<PaseoWorkspaceListResult>;
  async function listWorkspaces(
    options?: PaseoWorkspaceListOptions,
  ): Promise<PaseoWorkspaceListResult> {
    if (!options?.subscribe) return daemonClient.fetchWorkspaces(options);
    if (options.subscribe.subscriptionId !== undefined)
      throw new Error("Subscription IDs are assigned by the host");
    const subscription = ownObservation(() => daemonClient.observeWorkspaces(options));
    subscription.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "workspace_update")
          for (const listener of workspaceListeners) listener(message.payload);
      },
    });
    return { ...(await subscription.ready), subscription };
  }

  function listAgents(options: PaseoAgentListOptions & { subscribe: {} }): Promise<
    PaseoAgentListResult & {
      subscriptionId: string;
      subscription: OwnedSubscription<PaseoAgentListResult>;
    }
  >;
  function listAgents(options?: PaseoAgentListOptions): Promise<PaseoAgentListResult>;
  async function listAgents(options?: PaseoAgentListOptions): Promise<PaseoAgentListResult> {
    if (!options?.subscribe) return daemonClient.fetchAgents(options);
    if (options.subscribe.subscriptionId !== undefined)
      throw new Error("Subscription IDs are assigned by the host");
    const subscription = ownObservation(() => daemonClient.observeAgents(options));
    subscription.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "agent_update")
          for (const listener of agentListeners) listener(message.payload);
      },
    });
    return { ...(await subscription.ready), subscription };
  }

  return {
    dispose,
    hosts: createHostActions(daemonClient, {
      own,
      assertActive,
      signal: lifetime.signal,
      api: createPaseoApi,
    }),
    observeEvents,
    terminals,
    projects: createProjectActions({ client: daemonClient, subscribeEvent }),
    workspaces: {
      labels: createWorkspaceLabelActions({ client: daemonClient, own }),
      listArchived: (options) => listArchivedWorkspaces(daemonClient, options),
      list: listWorkspaces,
      ref: (workspace) => createWorkspaceHandle(workspace),
      open: (input, requestId) =>
        openWorkspace(daemonClient, createWorkspaceHandle, input, requestId),
      create: async ({ requestId, agent, ...options }) => {
        const result = await daemonClient.createWorkspace(
          {
            ...options,
            ...(agent
              ? {
                  agent: toDaemonAgentCreateOptions(
                    agent,
                    undefined,
                    daemonClient.getLastServerInfoMessage()?.serverId,
                  ),
                }
              : {}),
          },
          requestId,
        );
        if (result.error || !result.workspace) {
          throw new Error(result.error ?? "The daemon did not create a workspace");
        }
        return createWorkspaceHandle(result.workspace);
      },
      archive: (
        workspace: string | PaseoWorkspaceHandle,
        options?: PaseoWorkspaceArchiveOptions | string,
      ) => archiveWorkspace(daemonClient, resolveWorkspaceId(workspace), options),
      subscribe: listenWorkspaces,
    },
    agents: {
      list: listAgents,
      ref: (agent) => createAgentHandle(agent),
      create: (options) => createAgent(options),
      listRecentProviderSessions: (options) => listRecentProviderSessions(daemonClient, options),
      import: async (options) => createAgentHandle(await importAgentSession(daemonClient, options)),
      subscribe: listenAgents,
      subscribeAttention: (listener) =>
        subscribeAgentAttention({ client: daemonClient, own, listener }),
    },
    authentication: {
      ...daemonClient.authentication,
      observeSources: (options) =>
        ownObservation(() =>
          daemonClient.authentication.observeSources({
            signal: options?.signal
              ? AbortSignal.any([lifetime.signal, options.signal])
              : lifetime.signal,
          }),
        ),
      observeAttempt: (id, options) =>
        ownObservation(() =>
          daemonClient.authentication.observeAttempt(id, {
            signal: options?.signal
              ? AbortSignal.any([lifetime.signal, options.signal])
              : lifetime.signal,
          }),
        ),
    },
    providers: {
      listModels: (provider, options) => daemonClient.listProviderModels(provider, options),
      listModes: (provider, options) => daemonClient.listProviderModes(provider, options),
      listFeatures: ({ provider: providerModel, ...draftConfig }, options) => {
        const { provider, model } = parseProviderModel(providerModel);
        return daemonClient.listProviderFeatures({ ...draftConfig, provider, model }, options);
      },
      listControls: ({ provider: providerModel, ...draftConfig }, options) => {
        const { provider, model } = parseProviderModel(providerModel);
        return daemonClient.listProviderControls({ ...draftConfig, provider, model }, options);
      },
      listAvailable: (options) => daemonClient.listAvailableProviders(options),
      snapshot: (options) => daemonClient.getProvidersSnapshot(options),
      waitForReady: (options) =>
        waitForProvidersReady(
          daemonClient,
          observeEvents(["providers_snapshot_update"]),
          lifetime.signal,
          options,
        ),
      refresh: (options) => daemonClient.refreshProvidersSnapshot(options),
      diagnostic: (provider, options) => daemonClient.getProviderDiagnostic(provider, options),
      listUsage: (options) => listProviderUsage(daemonClient, options),
      subscribe: (handler) => {
        return subscribeEvent("providers_snapshot_update", (message) => {
          if (message.type === "providers_snapshot_update") handler(message.payload);
        });
      },
    },
    usage: createUsageActions(daemonClient),
    schedules: createScheduleActions(daemonClient),
    config: {
      get: (requestId) => daemonClient.getDaemonConfig(requestId),
      patch: (patch, requestId) => daemonClient.patchDaemonConfig(patch, requestId),
    },
    access: {
      status: async () => {
        const result = await daemonClient.getAccessStatus();
        return { policy: result.policy, currentAccount: result.currentAccount };
      },
      setPolicy: async (input) => (await daemonClient.setAccessPolicy(input)).policy,
      accounts: {
        list: () => daemonClient.listAccessAccounts(),
        observe: (listener) => {
          const subscription = ownObservation(() => daemonClient.observeAccessAccounts());
          attachAccessAccountsListener(subscription, listener);
          return () => {
            void subscription
              .release()
              .catch((error) =>
                console.error("Access accounts subscription cleanup failed", error),
              );
          };
        },
        upsertExternal: async (input) =>
          (await daemonClient.upsertExternalAccessAccount(input)).account,
        update: async (accountId, { permissions, ...patch }) =>
          (
            await daemonClient.updateAccessAccount({
              accountId,
              ...patch,
              ...(permissions !== undefined ? { permissions: [...permissions] } : {}),
            })
          ).account,
        revoke: async (accountId) => ({
          revoked: (await daemonClient.revokeAccessAccount(accountId)).revoked,
        }),
      },
      credentials: {
        revoke: async (credentialId) => ({
          revoked: (await daemonClient.revokeAccessCredential(credentialId)).revoked,
        }),
      },
      invitations: {
        create: async (input) => {
          const created = await daemonClient.createAccessInvitation(input);
          return { invitation: created.invitation, token: created.token };
        },
        list: async () => (await daemonClient.listAccessInvitations()).invitations,
        revoke: async (invitationId) => ({
          revoked: (await daemonClient.revokeAccessInvitation(invitationId)).revoked,
        }),
      },
      sessions: {
        list: async (options) => (await daemonClient.listConnectedClients(options)).sessions,
        evict: async (target) => ({
          evicted: (await daemonClient.evictAccessSessions(target)).evicted,
        }),
        setScope: async (sessionId, scope) => {
          const result = await daemonClient.setAccessSessionScope(sessionId, scope);
          return { sessionId: result.sessionId, updated: result.updated, scope: result.scope };
        },
      },
    },
  };
}

type WorkspaceHandleFactory = (workspace: string | PaseoWorkspace) => PaseoWorkspaceHandle;
type AgentHandleFactory = (agent: string | PaseoAgent) => PaseoAgentHandle;
type CreateAgent = (
  options: PaseoAgentCreateOptions,
  placement?: { workspaceId: string; cwd: string },
) => Promise<PaseoAgentHandle>;

function createWorkspaceHandleFactory(
  daemonClient: DaemonClient,
  createAgent: CreateAgent,
  terminals: PaseoTerminalActions,
  listen: (handler: PaseoWorkspaceUpdateHandler) => () => void,
): WorkspaceHandleFactory {
  return (workspace) => {
    const id = typeof workspace === "string" ? workspace : workspace.id;
    let current = typeof workspace === "string" ? null : workspace;

    const refresh = async (options?: { requestId?: string }) => {
      current = await daemonClient.findWorkspace(id, options);
      return current;
    };

    return {
      id,
      get projectId() {
        return current?.projectId ?? null;
      },
      get directory() {
        return current?.workspaceDirectory ?? null;
      },
      get name() {
        return current?.name ?? null;
      },
      get status() {
        return current?.status ?? null;
      },
      get metadata() {
        return current?.metadata ?? null;
      },
      agents: {
        create: async (options) => {
          const snapshot = current ?? (await refresh());
          if (!snapshot?.workspaceDirectory) {
            throw new Error(`Workspace ${id} has no available directory`);
          }
          return createAgent(
            { ...options, cwd: snapshot.workspaceDirectory },
            { workspaceId: id, cwd: snapshot.workspaceDirectory },
          );
        },
      },
      terminals: {
        create: (options) => terminals.create({ ...options, workspaceId: id }),
        list: (options) => terminals.list({ ...options, workspaceId: id }),
      },
      scripts: createWorkspaceScriptsHandle({ client: daemonClient, workspaceId: id }),
      current: () => current,
      refresh,
      setTitle: (title, requestId) => daemonClient.setWorkspaceTitle(id, title, requestId),
      setMetadata: async (patch) => {
        const metadata = await daemonClient.setWorkspaceMetadata(id, patch);
        if (current) current = { ...current, metadata };
      },
      setPinned: (pinned) => daemonClient.setWorkspacePinned(id, pinned),
      setLabel: (name, options) =>
        assignWorkspaceLabel({
          client: daemonClient,
          workspaceId: id,
          name,
          assigned: options.assigned,
          color: options.color,
        }),
      clearAttention: (options) =>
        daemonClient.clearWorkspaceAttention(id, toRequestOptions(options)),
      markUnread: async (options) => {
        // COMPAT(workspaceMarkUnread): added in v0.5.0, remove gate after 2027-08-20.
        requireHostFeature(
          daemonClient,
          "workspaceMarkUnread",
          "Update the host to mark workspaces unread.",
        );
        const { requestId, timeout } = toRequestOptions(options);
        await daemonClient.markWorkspaceUnread(id, requestId, timeout);
      },
      refreshChangeRequest: async (options) => {
        const changeRequest = await refreshWorkspaceChangeRequest(daemonClient, id, options);
        if (current) current = { ...current, changeRequest };
        return changeRequest;
      },
      inspectRecovery: (options) => inspectWorkspaceRecovery(daemonClient, id, options),
      restore: async (options) => {
        await restoreWorkspace(daemonClient, id, options);
        if (current) current = { ...current, archivingAt: null };
      },
      setBaseBranch: (options) =>
        daemonClient.setWorkspaceBaseBranch({ ...options, workspaceId: id }),
      archive: async (options?: PaseoWorkspaceArchiveOptions | string) => {
        const result = await archiveWorkspace(daemonClient, id, options);
        if (current) {
          current = { ...current, archivingAt: result.archivedAt };
        }
        return result;
      },
      subscribe: (handler) =>
        listen((update) => {
          if (update.kind === "upsert" && update.workspace.id === id) {
            current = update.workspace;
            handler(update);
          }
          if (update.kind === "remove" && update.id === id) {
            handler(update);
          }
        }),
    };
  };
}

function subscribeAgentObservation<T>(
  createObservation: () => OwnedSubscription<unknown>,
  fetchSnapshot: () => Promise<T>,
  extractUpdate: (message: SessionOutboundMessage) => T | null,
  listener: (value: T) => void,
  options: { onError?: (error: unknown) => void; label: string },
): () => void {
  const observation = createObservation();
  // Bumped by every delivery so a list answered after a newer update is dropped.
  let sequence = 0;
  let released = false;
  const reportError = (error: unknown) => {
    if (released) return;
    if (options.onError) options.onError(error);
    else console.error(`${options.label} subscription failed`, error);
  };
  observation.subscribe({
    error: reportError,
    snapshot: () => {
      const listed = ++sequence;
      void fetchSnapshot()
        .then((value) => {
          if (!released && listed === sequence) listener(value);
          return undefined;
        })
        .catch(reportError);
    },
    update: (message) => {
      const value = extractUpdate(message);
      if (value === null) return;
      sequence++;
      listener(value);
    },
  });
  return () => {
    released = true;
    void observation
      .release()
      .catch((error) => console.error(`${options.label} subscription cleanup failed`, error));
  };
}

function createAgentHandleFactory(
  daemonClient: DaemonClient,
  listen: (handler: PaseoAgentUpdateHandler) => () => void,
  subscribeAgentTimeline: DaemonClient["subscribeAgentTimeline"],
  observeBackgroundWork: () => ReturnType<DaemonClient["observeAgentBackgroundWork"]>,
  own: Own,
): AgentHandleFactory {
  return (agent) => {
    const id = typeof agent === "string" ? agent : agent.id;
    let current = typeof agent === "string" ? null : agent;

    // The host decides what an update or config change resolves to, so read it back.
    const readBackSnapshot = async (options: PaseoRequestOptions | undefined) => {
      if (!current) return;
      try {
        const result = await daemonClient.fetchAgent({ agentId: id, timeout: options?.timeoutMs });
        current = result?.agent ?? null;
      } catch {
        // The change already happened; rejecting would report it as failed.
      }
    };

    const fetchTimelinePageWithSnapshot = async (options: FetchAgentTimelineOptions = {}) => {
      const result = await daemonClient.fetchAgentTimeline(id, options);
      if (result.agent) {
        current = result.agent;
      }
      return result;
    };

    let serverId = daemonClient.getLastServerInfoMessage()?.serverId;
    const handle: PaseoAgentHandle = {
      id,
      get address() {
        serverId ??= daemonClient.getLastServerInfoMessage()?.serverId;
        if (!serverId) throw new Error("Connect to a host before obtaining an agent address");
        return { serverId, agentId: id };
      },
      timeline: {
        append: (item) => daemonClient.appendAgentTimelineItem(id, item),
        refetch: ({ requestId, timeoutMs, ...options } = {}) =>
          fetchTimelinePageWithSnapshot({
            ...options,
            ...toRequestOptions({ requestId, timeoutMs }),
          }),
        pages: (options) => iterateAgentTimelinePages(fetchTimelinePageWithSnapshot, options),
        fetchAll: (options) => fetchAllAgentTimeline(fetchTimelinePageWithSnapshot, options),
        subscribe: (handler) =>
          subscribeAgentTimeline(id, (message) => {
            switch (message.type) {
              case "agent_stream":
                return handler(message.payload);
              case "agent.timeline.subscription_restored":
                return handler({
                  agentId: id,
                  subscriptionId: message.payload.subscriptionId,
                  event: { type: "subscription_restored" },
                });
              case "agent.timeline.error":
                return handler({
                  agentId: id,
                  event: { type: "error", error: message.payload.error },
                });
              case "agent.timeline.replacement":
                return handler({
                  agentId: id,
                  event: { type: "replacement", epoch: message.payload.epoch },
                });
              case "agent.timeline.rewind":
                return handler({
                  agentId: id,
                  event: {
                    type: "rewind",
                    epoch: message.payload.epoch,
                    seq: message.payload.seq,
                    retireFromSeq: message.payload.retireFromSeq,
                  },
                });
            }
          }),
        search: async (query, options) => {
          const { epoch, locations, nextCursor } = await daemonClient.searchAgentTimeline({
            agentId: id,
            query,
            cursor: options?.cursor,
            ...toRequestOptions(options),
          });
          return { epoch, locations, nextCursor };
        },
        listPrompts: async (options) => {
          const { epoch, prompts } = await daemonClient.listAgentTimelinePrompts(
            id,
            toRequestOptions(options),
          );
          return { epoch, prompts };
        },
      },
      backgroundWork: {
        stop: (item, options) => daemonClient.stopAgentBackgroundWork(id, item, options),
        list: (options) => daemonClient.listAgentBackgroundWork(id, options),
        subscribe: (listener, options) =>
          subscribeAgentObservation(
            observeBackgroundWork,
            () => daemonClient.listAgentBackgroundWork(id),
            (message) =>
              message.type === "agent.background_work.update" && message.payload.agentId === id
                ? message.payload.items
                : null,
            listener,
            { onError: options?.onError, label: "Background work" },
          ),
      },
      queue: {
        list: (options) => daemonClient.listAgentQueue(id, options),
        withdraw: (messageId, options) =>
          daemonClient.withdrawAgentQueueItem(id, messageId, options),
        promote: (messageId, activeTurnBehavior, options) =>
          daemonClient.promoteAgentQueueItem(id, messageId, activeTurnBehavior, options),
        subscribe: (listener, options) => {
          const store = daemonClient.agentQueue(id);
          let lastDelivered: unknown = null;
          let lastReportedError: Error | null = null;
          const deliver = () => {
            const snapshot = store.getSnapshot();
            if (snapshot.error) {
              if (snapshot.error !== lastReportedError) {
                lastReportedError = snapshot.error;
                if (options?.onError) options.onError(snapshot.error);
                else console.error("Agent queue subscription failed", snapshot.error);
              }
              return;
            }
            lastReportedError = null;
            if (snapshot.status !== "ready" || !snapshot.data || snapshot.data === lastDelivered) {
              return;
            }
            lastDelivered = snapshot.data;
            listener({ held: snapshot.data.meta.held, items: [...snapshot.data.items] });
          };
          const release = own(() => closable(store.subscribe(deliver)));
          deliver();
          return () => {
            void release();
          };
        },
      },
      providerSubagents: createProviderSubagentsHandle({
        client: daemonClient,
        parentAgentId: id,
        own,
      }),
      get workspaceId() {
        return current?.workspaceId ?? null;
      },
      get cwd() {
        return current?.cwd ?? null;
      },
      get status() {
        return current?.status ?? null;
      },
      get capabilities() {
        return current?.capabilities ?? null;
      },
      get availableModes() {
        return current?.availableModes ?? null;
      },
      get pendingPermissions() {
        return current?.pendingPermissions ?? null;
      },
      get activeTurn() {
        return current?.activeTurn ?? null;
      },
      get lastUsage() {
        return current?.lastUsage ?? null;
      },
      get lastError() {
        return current?.lastError ?? null;
      },
      get features() {
        return current?.features ?? null;
      },
      get options() {
        return current?.options ?? null;
      },
      get controls() {
        return current?.controls ?? null;
      },
      get metadata() {
        return current?.metadata ?? null;
      },
      get runtimeInfo() {
        return current?.runtimeInfo ?? null;
      },
      get archivedAt() {
        return current?.archivedAt ?? null;
      },
      get provider() {
        return current?.provider ?? null;
      },
      get title() {
        return current?.title ?? null;
      },
      get labels() {
        return current?.labels ?? null;
      },
      get model() {
        return current?.model ?? null;
      },
      get currentModeId() {
        return current?.currentModeId ?? null;
      },
      get thinkingOptionId() {
        return current?.thinkingOptionId ?? null;
      },
      get effectiveThinkingOptionId() {
        return current?.effectiveThinkingOptionId ?? null;
      },
      get requiresAttention() {
        return current ? (current.requiresAttention ?? false) : null;
      },
      get attentionReason() {
        return current?.attentionReason ?? null;
      },
      get attentionTimestamp() {
        return current?.attentionTimestamp ?? null;
      },
      get sessionMetrics() {
        return current?.sessionMetrics ?? null;
      },
      get createdAt() {
        return current?.createdAt ?? null;
      },
      get updatedAt() {
        return current?.updatedAt ?? null;
      },
      get lastUserMessageAt() {
        return current?.lastUserMessageAt ?? null;
      },
      get background() {
        return current ? (current.background ?? false) : null;
      },
      current: () => current,
      refresh: async (requestId) => {
        const result = await daemonClient.fetchAgent({ agentId: id, requestId });
        current = result?.agent ?? null;
        return result;
      },
      reload: async (options) => {
        await daemonClient.refreshAgent(id, options?.requestId);
        const result = await daemonClient.fetchAgent({ agentId: id });
        current = result?.agent ?? null;
        return result;
      },
      send: async (text, options) => {
        await daemonClient.sendAgentMessage(id, text, toSendMessageOptions(options));
      },
      setOptions: async (patch) => {
        await daemonClient.setAgentOptions(id, patch);
      },
      setMetadata: async (patch) => {
        const metadata = await daemonClient.setAgentMetadata(id, patch);
        if (current) current = { ...current, metadata };
      },
      respondToPermission: async ({ requestId, response, wait, timeoutMs }) => {
        if (!wait) {
          await daemonClient.respondToPermission(id, requestId, response);
          return;
        }
        daemonClient.assertPermissionConfirmationSupported();
        await daemonClient.respondToPermissionAndWait(id, requestId, response, timeoutMs);
      },
      cancel: async (options) => {
        const result = await daemonClient.cancelAgentRun(id, toRequestOptions(options));
        if (result.agent) current = result.agent;
      },
      delete: async (options) => {
        await daemonClient.deleteAgent(id, toRequestOptions(options));
        current = null;
      },
      unarchive: async (options) => {
        await daemonClient.unarchiveAgent(id, toRequestOptions(options));
        if (current) current = { ...current, archivedAt: null };
      },
      clearAttention: async (options) => {
        const { agents } = await daemonClient.clearAgentAttentionWithSnapshots(
          id,
          toRequestOptions(options),
        );
        const cleared = agents.find((snapshot) => snapshot.id === id);
        if (cleared) {
          current = cleared;
        } else if (current) {
          current = {
            ...current,
            requiresAttention: false,
            attentionReason: null,
            attentionTimestamp: null,
          };
        }
      },
      update: async ({ title, labels }, options) => {
        await daemonClient.updateAgent(id, { name: title, labels }, toRequestOptions(options));
        await readBackSnapshot(options);
      },
      applyConfig: async ({ model, ...patch }, options) => {
        const notice = await daemonClient.applyAgentConfig(
          id,
          { ...patch, ...(model !== undefined ? { modelId: model } : {}) },
          { ...toRequestOptions(options), expectedProvider: options?.expectedProvider },
        );
        await readBackSnapshot(options);
        return { notice };
      },
      rewind: async ({ messageId, mode, ...options }) => {
        await daemonClient.rewindAgent(id, messageId, mode, toRequestOptions(options));
      },
      buildForkContext: async ({ boundaryCursor, boundaryMessageId, ...options } = {}) => {
        const result = await daemonClient.buildAgentForkContext(id, {
          boundaryCursor,
          boundaryMessageId,
          ...toRequestOptions(options),
        });
        return {
          attachment: result.attachment,
          itemCount: result.itemCount,
          boundaryMessageId: result.boundaryMessageId,
          boundaryCursor: result.boundaryCursor ?? null,
        };
      },
      switchProvider: async ({ activeTurnBehavior, requestId, timeoutMs, ...target }) => {
        try {
          const switched = await daemonClient.switchAgentProvider(
            id,
            { ...toProviderSwitchTarget(target), activeTurnBehavior },
            toRequestOptions({ requestId, timeoutMs }),
          );
          current = switched.agent;
          return switched;
        } catch (error) {
          if (error instanceof AgentProviderSwitchError && error.agent) current = error.agent;
          throw error;
        }
      },
      run: async (text, options) => {
        const { timeoutMs, ...sendOptions } = options ?? {};
        await daemonClient.sendAgentMessage(id, text, toSendMessageOptions(sendOptions));
        const result = await daemonClient.waitForFinish(
          id,
          timeoutMs ?? DEFAULT_WAIT_FOR_FINISH_MS,
        );
        if (result.final) {
          current = result.final;
        }
        return result;
      },
      waitForFinish: async (timeoutMs) => {
        const result = await daemonClient.waitForFinish(
          id,
          timeoutMs ?? DEFAULT_WAIT_FOR_FINISH_MS,
        );
        if (result.final) {
          current = result.final;
        }
        return result;
      },
      commands: (options) => daemonClient.listCommands({ agentId: id, ...options }),
      archive: async () => {
        const result = await daemonClient.archiveAgent(id);
        if (current) {
          current = { ...current, archivedAt: result.archivedAt };
        }
        return result;
      },
      detach: async () => {
        await daemonClient.detachAgent(id);
      },
      subscribe: (handler) =>
        listen((update) => {
          if (update.kind === "upsert" && update.agent.id === id) {
            current = update.agent;
            handler(update);
          }
          if (update.kind === "remove" && update.agentId === id) {
            handler(update);
          }
        }),
    };

    return handle;
  };
}

async function openWorkspace(
  daemonClient: DaemonClient,
  createWorkspaceHandle: WorkspaceHandleFactory,
  input: string | PaseoWorkspaceOpenOptions,
  requestId?: string,
): Promise<PaseoWorkspaceHandle> {
  const options = typeof input === "string" ? { cwd: input, requestId } : input;
  const result = await daemonClient.openProject(options.cwd, options.requestId);
  if (result.error || !result.workspace) {
    throw new Error(result.error ?? `The daemon did not open a workspace for ${options.cwd}`);
  }
  return createWorkspaceHandle(result.workspace);
}

function archiveWorkspace(
  daemonClient: DaemonClient,
  workspaceId: string,
  options: PaseoWorkspaceArchiveOptions | string | undefined,
): Promise<PaseoWorkspaceArchiveResult> {
  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15. A string is the
  // deprecated positional request id.
  const resolved = typeof options === "string" ? { requestId: options } : (options ?? {});
  return daemonClient.archiveWorkspace(workspaceId, resolved.requestId, { force: resolved.force });
}

function resolveWorkspaceId(workspace: string | PaseoWorkspaceHandle): string {
  return typeof workspace === "string" ? workspace : workspace.id;
}

function foreignParentHandle(
  parent: PaseoAgentCreateOptions["parent"],
  serverId: string | undefined,
): PaseoAgentHandle | null {
  if (!parent || typeof parent === "string" || !("address" in parent)) return null;
  return parent.address.serverId === serverId ? null : parent;
}

// A host inherits background from a caller it can see. A parent on another host is invisible to
// it, so a handle passes its own value on. A bare foreign address can't; pass background then.
async function inheritParentBackground(
  options: PaseoAgentCreateOptions,
  parent: PaseoAgentHandle,
): Promise<PaseoAgentCreateOptions> {
  const snapshot = parent.current() ?? (await parent.refresh())?.agent;
  return snapshot?.background ? { ...options, background: true } : options;
}

function encodeParent(
  parent: string | AgentAddress | PaseoAgentHandle,
  serverId?: string,
): Pick<CreateAgentRequestOptions, "callerAgentId" | "labels"> {
  if (typeof parent === "string") return { callerAgentId: parent };
  const address = "address" in parent ? parent.address : parent;
  if (!serverId) throw new Error("Connect to a host before creating a child");
  return address.serverId === serverId
    ? { callerAgentId: address.agentId, labels: parentAddressLabels(address) }
    : { labels: parentAddressLabels(address) };
}

async function listProviderUsage(
  daemonClient: DaemonClient,
  options?: PaseoProviderUsageOptions,
): Promise<PaseoProviderUsageResult> {
  daemonClient.ensureConnected();
  // COMPAT(providerUsageList): added in v0.1.98, remove after 2027-02-28 once daemon floor >= v0.1.98.
  if (daemonClient.hostFeatures()?.providerUsageList !== true) {
    throw new Error("Update the host to list provider usage.");
  }
  return daemonClient.listProviderUsage(options);
}

async function waitForProvidersReady(
  daemonClient: DaemonClient,
  observation: ReturnType<DaemonClient["observeEvents"]>,
  signal: AbortSignal,
  options: PaseoProviderWaitOptions = {},
): Promise<PaseoProviderSnapshotResult> {
  const { timeoutMs = 60_000, ...snapshotOptions } = options;

  try {
    await observation.ready;
    if (signal.aborted) throw new Error("Paseo API is disposed");
    return await new Promise<PaseoProviderSnapshotResult>((resolve, reject) => {
      let settled = false;
      let requestId: string | null = null;
      let snapshotCwd: string | undefined;
      const pendingUpdates = new Map<string | undefined, PaseoProviderSnapshotUpdate>();
      let latestEntries: PaseoProviderSnapshotResult["entries"] = [];

      const cleanup = () => {
        clearTimeout(timeout);
        unsubscribe();
        signal.removeEventListener("abort", abort);
      };
      const finish = (snapshot: PaseoProviderSnapshotResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(snapshot);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const updateMatches = (update: PaseoProviderSnapshotUpdate) => update.cwd === snapshotCwd;

      const unsubscribe = observation.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (message.type !== "providers_snapshot_update") return;
          const update = message.payload;
          if (!requestId) {
            pendingUpdates.set(update.cwd, update);
            return;
          }
          if (!updateMatches(update)) return;
          latestEntries = update.entries;
          if (update.entries.some((entry) => entry.status === "loading")) return;
          finish({ ...update, requestId });
        },
      });
      const abort = () => fail(new Error("Paseo API is disposed"));
      signal.addEventListener("abort", abort, { once: true });

      const timeout = setTimeout(() => {
        const loading = latestEntries
          .filter((entry) => entry.status === "loading")
          .map((entry) => entry.provider)
          .join(", ");
        fail(
          new Error(
            loading
              ? `Timed out waiting for providers: ${loading}`
              : "Timed out waiting for provider discovery",
          ),
        );
      }, timeoutMs);

      void daemonClient
        .getProvidersSnapshot(snapshotOptions)
        .then((snapshot) => {
          requestId = snapshot.requestId;
          snapshotCwd = snapshot.cwd;
          latestEntries = snapshot.entries;
          if (!snapshot.entries.some((entry) => entry.status === "loading")) {
            finish(snapshot);
            return;
          }
          const pendingUpdate = pendingUpdates.get(snapshotCwd);
          if (pendingUpdate && !pendingUpdate.entries.some((entry) => entry.status === "loading")) {
            finish({ ...pendingUpdate, requestId });
          }
          return undefined;
        })
        .catch(fail);
    });
  } finally {
    await observation.release();
  }
}

function createGeneratedClientId(): string {
  const randomId =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `paseo-sdk-${randomId}`;
}

export type { DiffCompare, DiffState, DiffEntry, ResolvedShas } from "./diff/index.js";
