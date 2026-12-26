import {
  findCheckoutWorkspace,
  listCheckoutCandidates,
} from "./session/workspace-checkout/index.js";
import { DiffSession } from "./diff/index.js";
import pLimit from "p-limit";
import { type WorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import {
  projectAgentMessageReceipt,
  type AgentMessageBehavior,
  type AgentMessageDelivery,
  type AgentMessageReceipt,
} from "./agent/agent-messages/index.js";
import {
  AgentDirectory,
  type AgentDirectoryCandidate,
  agentQueryMatchClass,
  createFetchAgentsPager,
  matchesAgentSnapshotFilters,
  type BackgroundVisibility,
  type ListedAgent,
} from "./agent/directory.js";
import { ConnectedHostSession } from "./connected-hosts/index.js";
import {
  closeWorkspaceServiceTunnels,
  TunnelSession,
  type TunnelManager,
} from "./tunnels/index.js";
import type { AccessCallerContext, AccessService } from "./access/index.js";
import {
  type AccessPolicyAppliedEvent,
  AccessSession,
  type AccessSessionOptions,
} from "./access/session.js";
import { AccessPolicyError } from "./plugins/access-policy.js";
import type { ConnectedHosts } from "./connected-hosts/index.js";
import type { PaseoMcpServer } from "./mcp-server/index.js";
import { McpServerSession } from "./mcp-server/session.js";
import {
  createWorkspaceBaseBranchService,
  type WorkspaceBaseBranchService,
} from "./session/workspace-base-branch/service.js";
import type { WorkspaceBaseBranchSetRequest } from "@getpaseo/protocol/messages";
import {
  AuthenticationSession,
  createAuthenticationSession,
  isAuthenticationRequest,
} from "./authentication/index.js";
import type { BrowserToolsBroker } from "./browser-tools/broker.js";
import { BrowserAutomationHostCapabilitySchema } from "@getpaseo/protocol/browser-automation/capabilities";
import type {
  SessionEventSubscription,
  UsageReportEntry,
  ProviderUsage,
} from "@getpaseo/protocol/messages";
import { relative } from "node:path";
import { isAbsolute } from "node:path";
import { CreationService, type CreatedAgent } from "./creation/index.js";
import type {
  AgentActiveTurnBehavior,
  CreationSnapshot,
  AgentCreateRequest,
} from "@getpaseo/protocol/messages";
import { fingerprintRequest, type MessageReceipts } from "./message-receipts/index.js";
import { startProviderSwitchTurn } from "./agent/provider-switch-turn.js";
import {
  isDaemonBackgroundWorkItem,
  type AgentBackgroundWorkItem,
} from "./agent/background-work/index.js";
import equal from "fast-deep-equal";
import { WorkspaceSetupObservation } from "./workspace-setup-observation.js";
import { ensureDirectory } from "./ensure-directory.js";
import { SessionDelivery, type OwnedSubscription } from "./session/owned-subscriptions/index.js";
import {
  createAgentQueueBackend,
  toQueuedAgentMessagePayload,
  type AgentQueueBackend,
} from "./session/agent-queue-source.js";
import { handleSyncRequest, SyncRefusedError } from "./sync/index.js";
import { legacyWireEpoch, readLegacyWireCursor } from "./session/legacy-rewind-epoch/index.js";
import { v4 as uuidv4 } from "uuid";
import { lstat, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "path";
import { homedir } from "node:os";
import { CLIENT_CAPS, type ClientCapability } from "@getpaseo/protocol/client-capabilities";
import { formatPluginSourceReference } from "@getpaseo/protocol/plugin-source-reference";
import {
  AgentQueueCollection,
  ArchivedAgentHead,
  ArchivedWorkspaceHead,
  LiveHeartbeatCollection,
  serializeAgentStreamEvent,
  type AgentSnapshotPayload,
  type AgentAttachment,
  type FirstAgentContext,
  type QueuedProviderSwitch,
  type SessionInboundMessage,
  type SessionOutboundMessage,
  type ScriptStatusUpdateMessage,
  type StartWorkspaceScriptRequest,
  type WorkspaceScriptListRequest,
  type WorkspaceScriptStartRequest,
  type WorkspaceScriptStopRequest,
  type WorkspaceScriptTunnelCloseRequest,
  type WorkspaceScriptTunnelOpenRequest,
  type CloseItemsRequest,
  type DirectorySuggestionsRequest,
  type ProjectPlacementPayload,
  type WorkspaceSetupSnapshot,
  type WorkspaceDescriptorPayload,
} from "./messages.js";
import type {
  TerminalManager,
  TerminalWorkspaceContributionChangedEvent,
} from "../terminal/terminal-manager.js";
import type { TerminalSession } from "../terminal/terminal.js";
import { TerminalSessionController } from "../terminal/terminal-session-controller.js";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import {
  type BinaryFrame,
  encodePluginEventFrame,
  encodePluginOutputFrame,
} from "@getpaseo/protocol/binary-frames/index";
import { CursorError } from "./pagination/cursor.js";
import { type SortSpec } from "./pagination/sortable-pager.js";
import { prepareAgentHistoryQuery } from "./agent-history-search.js";
import type { SpeechToTextProvider, TextToSpeechProvider } from "./speech/speech-provider.js";
import type { TurnDetectionProvider } from "./speech/turn-detection-provider.js";
import {
  buildConfigOverrides,
  isStoredAgentProviderAvailable,
  resolveStoredAgentUpdatedAt,
  toAgentPersistenceHandle,
  withStoredClaudePromptSnapshot,
} from "./persistence-hooks.js";
import {
  ensureAgentLoaded,
  loadAgentCommands,
  loadAgentHistory,
  type AgentHistorySource,
} from "./agent/agent-loading.js";
import {
  resolveLocalSenderTitle,
  sendPromptToAgent,
  waitForAgentRunStartWithTimeout,
  unarchiveAgentState,
} from "./agent/agent-prompt.js";
import {
  resolveCreateAgentTitles,
  resolveFirstAgentPromptTitle,
} from "./agent/create-agent-title.js";
import { respondToAgentPermission } from "./agent/permission-response.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "./voice-types.js";
import type { ScriptHealthState } from "./script-health-monitor.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import {
  createWorkspaceScriptsService,
  type WorkspaceScriptsService,
} from "./session/workspace-scripts/workspace-scripts-service.js";
import { toWireDaemonConfig, type DaemonConfigStore } from "./daemon-config-store.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { getErrorMessage, getErrorMessageOr } from "@getpaseo/protocol/error-utils";
import { workspaceStatusForClient } from "./workspace-waiting-status-compat.js";
import { workspaceProjectlessForClient } from "./workspace-projectless-compat.js";
import {
  resolveManagedWorkspaceScope,
  resolveManagedWorkspaceScopeAsync,
} from "../utils/managed-workspace.js";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import { applyRecordPatch } from "./record-patch.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
  WorkspaceGitSnapshotOptions,
} from "./workspace-git-service.js";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import {
  CLIENT_SHUTDOWN_RPC_REASON,
  normalizeClientRestartRpcReason,
} from "./lifecycle-reasons.js";
import { DirectorySyncService } from "./directory-sync/index.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  clearWorkspaceAutomationBlock,
  formatWorkspaceAutomationBlockedMessage,
  isCheckoutUntrusted,
} from "./workspace-automation-gate.js";
import {
  WorkspaceLabelError,
  WorkspaceLabelStorageUncertainError,
  type WorkspaceLabelService,
} from "./workspace-labels/index.js";

import {
  AgentManager,
  AgentProviderSwitchStartError,
  AgentRunCancellationError,
} from "./agent/agent-manager.js";
import { buildTimelinePromptIndex } from "./agent/timeline-prompt-index.js";
import { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import type {
  AgentManagerEvent,
  AgentTimelineCursor,
  AgentTimelineFetchDirection,
  AgentTimelineFetchResult,
  ManagedAgent,
} from "./agent/agent-manager.js";
import { createAgentCommand } from "./agent/create-agent/create.js";
import {
  inheritAgentBackground,
  inheritWorkspaceBackground,
  resolveCreateAgentIntent,
  type CreateAgentIntent,
  type CreateAgentCaller,
} from "./agent/create-agent/intent.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  closeAgentCommand,
  detachAgentCommand,
  updateAgentCommand,
} from "./agent/lifecycle-command.js";
import {
  AgentProjector,
  dedupeSlashCommands,
  projectStoredAttention,
  toAgentPayload,
} from "./agent/agent-projections.js";
import {
  assertPluginTimelineDataSize,
  assertPluginTimelineKind,
} from "./agent/agent-timeline-content.js";
import { parsePluginClientId } from "./plugins/plugin-session-identity.js";
import { buildAgentForkContextAttachment } from "./agent/activity-curator.js";
import {
  buildAgentPrompt,
  resolveAgentPrompt,
  type ResolvedAgentPrompt,
  type WorkspaceNamingContext,
} from "./agent/prompt-attachments.js";
import type { StructuredGenerationDaemonConfig } from "./agent/structured-generation-providers.js";
import {
  getAgentStreamEventTurnId,
  type AgentPersistenceHandle,
  type AgentPermissionResponse,
  type AgentRunOptions,
  type AgentSessionConfig,
} from "./agent/agent-sdk-types.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import {
  ImportSessionsRequestError,
  importProviderSession,
  listImportableProviderSessions,
  normalizeImportAgentRequest,
} from "./agent/import-sessions.js";
import { resolvePaseoWorktreesBaseRoot } from "../utils/worktree.js";
import { listProjectSuggestions, ProjectSuggestionsRequestError } from "./project-suggestions.js";
import { DaemonStateGuard } from "./daemon-state-guard.js";
import { checkoutFromPersistedWorkspacePlacement } from "./workspace-registry-model.js";
import { findWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import {
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  resolveWorkspaceName,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectMutation,
  type ProjectRegistry,
  type WorkspaceMutation,
  type WorkspaceRegistry,
} from "./workspace-registry.js";
import { wrapSpokenInput } from "./voice-config.js";
import { ProjectIconReader, ProjectIconStore } from "../utils/project-custom-icon.js";
import { VoiceSessions } from "./session/voice/index.js";
import { CheckoutSession } from "./session/checkout/checkout-session.js";
import { createWorkspaceGitObserverService } from "./session/workspace-git-observer/workspace-git-observer-service.js";
import {
  createWorkspaceObservationCoordinator,
  type WorkspaceObservationCoordinator,
} from "./session/workspace-git-observer/workspace-observation-coordinator.js";
import {
  createAgentStructuredTextGeneration,
  createGitMetadataGenerator,
} from "./session/checkout/git-metadata-generator.js";
import { ScheduleSession } from "./session/schedule/schedule-session.js";
import { ProviderCatalogSession } from "./session/provider/provider-catalog-session.js";
import { UsageSession } from "./session/usage/usage-session.js";
import {
  SpeechModelsSession,
  type SpeechModelsSessionOptions,
} from "./session/speech/speech-models-session.js";
import type { FileObserver } from "./file-explorer/observer.js";
import type { ProjectConfigStore } from "../utils/paseo-config-file.js";
import { WorkspaceFilesSession } from "./session/files/workspace-files-session.js";
import { AgentConfigSession } from "./session/agent-config/agent-config-session.js";
import { ProjectConfigSession } from "./session/project-config/project-config-session.js";
import {
  DaemonSession,
  type DaemonPasswordChangeOutcome,
  type DaemonRuntimeConfig,
} from "./session/daemon/daemon-session.js";
import type { DaemonWebSocketRuntimeDiagnosticSnapshot } from "./session/daemon/diagnostics.js";
import type { HubRelationshipManagement } from "./hub/relationship-controller.js";
import { HubExecutionController } from "./hub/execution-controller.js";
import type { HubExecutionAgents } from "./hub/daemon-executions.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import type { PushNotifications } from "./push/index.js";
import {
  archivePersistedWorkspaceRecord,
  archiveWorkspaceContents,
  unarchiveWorkspaceAgents,
  type ArchiveDependencies,
} from "./workspace-archive-service.js";
import {
  createWorkspaceArchive,
  formatArchiveWarningsSummary,
  type WorkspaceArchive,
  type WorkspaceArchiveFactory,
} from "./workspace-archive/index.js";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import type { SyncCollectionDelta } from "@getpaseo/protocol/sync/descriptor";
import { createArchiveHeads, listArchivedWorkspaces, type ArchiveHeads } from "./archive/index.js";
import type { LiveHeartbeatsBackend } from "./schedule/live-heartbeats.js";
import { renameCurrentBranch as renameCurrentBranchDefault } from "../utils/checkout-git.js";
import { isValidCheckoutDirectoryName } from "../utils/checkout-directory-name.js";
import {
  createGitMutationService,
  type GitMutationService,
} from "./session/git-mutation/git-mutation-service.js";
import {
  createWorkspaceProvisioningService,
  type WorkspaceProvisioningService,
} from "./session/workspace-provisioning/workspace-provisioning-service.js";
import {
  createWorkspaceRecoveryService,
  type WorkspaceRecoveryService,
} from "./session/workspace-recovery/workspace-recovery-service.js";
import {
  createAgentUpdatesService,
  matchesAgentUpdatesFilter,
  type AgentUpdatesService,
} from "./session/agent-updates/agent-updates-service.js";
import { createRealpathAwarePathMatcher, expandTilde, isPathInsideRoot } from "../utils/path.js";
import {
  searchDirectoryEntries,
  WORKSPACE_SEARCH_HIDDEN_DIRECTORIES,
} from "../utils/directory-suggestions.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { Resolvable } from "./speech/provider-resolver.js";
import type { SpeechReadinessSnapshot } from "./speech/speech-runtime.js";
import type pino from "pino";
import { ScheduleService } from "./schedule/service.js";
import {
  createGitHubService,
  GitHubAuthenticationError,
  GitHubCliMissingError,
  GitHubCommandError,
  type GitHubService,
} from "../services/github-service.js";
import type { ForgeService } from "../services/forge-service.js";
import {
  projectWorkspaceDescriptorRecord,
  resolveWorkspaceDescriptorName,
  resolveWorkspaceRootAgent,
  summarizeFetchWorkspacesEntries,
  workspaceIdsOnCheckout,
  WorkspaceDirectory,
  type WorkspaceUpdatesFilter,
} from "./workspace-directory.js";
import {
  shouldEmitPendingBootstrapUpdate,
  type BootstrapUpdateSnapshot,
} from "./workspace-bootstrap-dedupe.js";
import {
  createPaseoWorktree,
  type CreatePaseoWorktreeInput,
  type CreatePaseoWorktreeResult,
} from "./paseo-worktree-service.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import {
  createPaseoWorktreeWorkflow as createWorktreeWorkflow,
  type CreatePaseoWorktreeWorkflowResult,
  handleCreatePaseoWorktreeRequest as handleCreateWorktreeRequest,
  handlePaseoWorktreeArchiveRequest as handleWorktreeArchiveRequest,
  handlePaseoWorktreeListRequest as handleWorktreeListRequest,
  handleWorkspaceSetupStatusRequest as handleWorkspaceSetupStatusRequestMessage,
  handleWorkspaceSetupRunRequest as handleWorkspaceSetupRunRequestMessage,
} from "./worktree-session.js";
import {
  resolveWorkspaceBackingPath,
  type ActiveWorkspaceRef,
} from "./workspace-archive-service.js";
import {
  WorkspaceArchiveOperations,
  type WorkspaceArchiveUndoInput,
} from "./workspace-archive-operations.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import {
  SessionAuthorization,
  type DaemonPermission,
  type ScopedLocationTarget,
  type SessionScope,
  type WorkspaceScopeTarget,
} from "./authorization/index.js";
import {
  allowsCreationSnapshot,
  checkInboundScope,
  createSessionScopeResolver,
  filterOutboundScope,
  type SessionScopeResolver,
} from "./session/session-scope-guard.js";
import type { PermissionRequirement } from "./authorization/operation-permissions.js";
import type { UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type { PluginAccessRequirement, PluginCallOrigin } from "@getpaseo/plugin/server";
import { PluginAccessDeniedError } from "./plugins/runtime.js";
import type { PluginRpcCaller } from "./plugins/index.js";
import { resolvePluginActorAccount } from "./plugins/access-audit.js";
import { EMPTY_PLUGIN_ORIGIN, type DaemonCaller } from "./authorization/index.js";
import {
  toQueuedSenderFromIdentity,
  type PromptCallerIdentity,
} from "./agent/agent-messages/index.js";

function resolveWorkspaceSetupRuntime(
  runtime: WorkspaceSetupRuntime | undefined,
): WorkspaceSetupRuntime {
  return runtime ?? new WorkspaceSetupRuntime();
}

function resolveWorkspaceArchiveOperations(
  operations: WorkspaceArchiveOperations | undefined,
): WorkspaceArchiveOperations {
  return operations ?? new WorkspaceArchiveOperations();
}

function resolveWorkspaceArchiveFactory(
  factory: WorkspaceArchiveFactory | undefined,
): WorkspaceArchiveFactory {
  return factory ?? createWorkspaceArchive;
}
import { WorktreeRequestError } from "./worktree-errors.js";
import { toWireError } from "./wire-error.js";
import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import {
  createProjectDirectory,
  ProjectDirectoryRequestError,
} from "./project-directory-service.js";
import { runGitCommand } from "../utils/run-git-command.js";
import { CreateAgentLifecycleDispatch } from "./agent/create-agent-lifecycle-dispatch.js";
import { resolveWorktreeSourceCwd } from "./workspace-source.js";

type ProviderSubagentManagerEvent = Extract<
  AgentManagerEvent,
  { type: "provider_subagent" }
>["event"];

// TODO: Remove once all app store clients are on >=0.1.45 and understand arbitrary provider strings.
// Clients before 0.1.45 validate providers with z.enum(["claude", "codex", "opencode"]) and reject
// the entire session message if they encounter an unknown provider.
const LEGACY_PROVIDER_IDS = new Set(["claude", "codex", "opencode"]);
const FULL_AGENT_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MIN_VERSION_ALL_PROVIDERS = "0.1.45";
const MIN_VERSION_EXPLICIT_WORKSPACE_RECOVERY = "0.1.105";
function errorToFriendlyMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}

function isAppVersionAtLeast(appVersion: string | null, minVersion: string): boolean {
  if (!appVersion) return false;
  // Strip prerelease suffix: "0.1.45-beta.4" -> "0.1.45"
  const base = appVersion.replace(/-.*$/, "");
  const parts = base.split(".").map(Number);
  const minParts = minVersion.split(".").map(Number);
  for (let i = 0; i < minParts.length; i++) {
    const a = parts[i] ?? 0;
    const b = minParts[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

function clientSupportsAllProviders(appVersion: string | null): boolean {
  return isAppVersionAtLeast(appVersion, MIN_VERSION_ALL_PROVIDERS);
}

function clientUsesLegacyWorkspaceRestore(appVersion: string | null): boolean {
  return (
    appVersion !== null && !isAppVersionAtLeast(appVersion, MIN_VERSION_EXPLICIT_WORKSPACE_RECOVERY)
  );
}

type DeleteFencedAgentStorage = AgentStorage & {
  beginDelete(agentId: string): void;
  abandonDelete(agentId: string): void;
};

function beginAgentDeleteIfSupported(agentStorage: AgentStorage, agentId: string): void {
  if ("beginDelete" in agentStorage && typeof agentStorage.beginDelete === "function") {
    (agentStorage as DeleteFencedAgentStorage).beginDelete(agentId);
  }
}

function abandonAgentDeleteIfSupported(agentStorage: AgentStorage, agentId: string): void {
  if ("abandonDelete" in agentStorage && typeof agentStorage.abandonDelete === "function") {
    (agentStorage as DeleteFencedAgentStorage).abandonDelete(agentId);
  }
}

export function resolveWaitForFinishError(options: {
  status: "permission" | "error" | "idle";
  final: AgentSnapshotPayload | null;
}): string | null {
  if (options.status !== "error") {
    return null;
  }
  const message = options.final?.lastError;
  return typeof message === "string" && message.trim().length > 0 ? message : "Agent failed";
}

export interface SessionRuntimeMetrics {
  terminalDirectorySubscriptionCount: number;
  terminalSubscriptionCount: number;
  workspaceGitWatchedDirectoryCount: number;
  workspaceGitWorkspaceRecordCount: number;
  workspaceGitSubscriptionCount: number;
  inflightRequests: number;
  peakInflightRequests: number;
}

type FetchAgentsRequestMessage = Extract<SessionInboundMessage, { type: "fetch_agents_request" }>;
type FetchAgentHistoryRequestMessage = Extract<
  SessionInboundMessage,
  { type: "fetch_agent_history_request" }
>;
type AgentDirectoryRequestMessage = FetchAgentsRequestMessage | FetchAgentHistoryRequestMessage;

/**
 * Only history carries a query. The active-agents directory filters on
 * structure and never ranks, so it always reads as no query at all.
 */
function agentDirectorySearchQuery(request: AgentDirectoryRequestMessage): string {
  if (request.type !== "fetch_agent_history_request") return "";
  return request.search?.trim() ?? "";
}
type FetchAgentsRequestFilter = NonNullable<FetchAgentsRequestMessage["filter"]>;
type FetchAgentsRequestSort = NonNullable<FetchAgentsRequestMessage["sort"]>[number];
type FetchAgentsResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"];
type FetchAgentsResponseEntry = FetchAgentsResponsePayload["entries"][number];
type FetchAgentsResponsePageInfo = FetchAgentsResponsePayload["pageInfo"];
type AgentUpdatesFilter = FetchAgentsRequestFilter;
type CreateAgentRequestMessage = Extract<SessionInboundMessage, { type: "create_agent_request" }>;

interface ResolvedSessionCreateAgentIntent {
  config: AgentSessionConfig;
  intent: CreateAgentIntent;
  background: boolean;
  createdDirectoryWorkspace: boolean;
}

type FetchWorkspacesRequestMessage = Extract<
  SessionInboundMessage,
  { type: "fetch_workspaces_request" }
>;
type FetchWorkspacesRequestFilter = NonNullable<FetchWorkspacesRequestMessage["filter"]>;
type FetchWorkspacesResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_workspaces_response" }
>["payload"];
type FetchWorkspacesResponseEntry = FetchWorkspacesResponsePayload["entries"][number];
type FetchWorkspacesResponsePageInfo = FetchWorkspacesResponsePayload["pageInfo"];
type WorkspaceProjectDescriptorPayload = FetchWorkspacesResponsePayload["emptyProjects"][number];
type WorkspaceGithubSearchRepositoriesResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace.github.search_repositories.response" }
>["payload"];
type WorkspaceUpdatePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace_update" }
>["payload"];
interface PendingWorkspaceFlush {
  optionsByWorkspaceId: Map<string, WorkspaceUpdateOptions | undefined>;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface TimelineSubscription {
  owner: OwnedSubscription;
  agentIds: ReadonlySet<string>;
  /** The chats this subscription has sent a message about. */
  sentAgentIds: Set<string>;
}

interface WorkspaceUpdatesSubscriptionState {
  subscriptionId: string;
  owner: OwnedSubscription;
  syncEnabled?: boolean;
  filter?: WorkspaceUpdatesFilter;
  isBootstrapping: boolean;
  pendingUpdatesByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  lastEmittedByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  visibleEmptyProjectIds?: Set<string>;
  activeFlush: Promise<void> | null;
  queuedFlush: PendingWorkspaceFlush | null;
  outboundPacedByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  outboundPump: Promise<void> | null;
}

class SessionRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SessionRequestError";
  }
}

export interface SessionFileSystem {
  isDirectory(path: string): Promise<boolean>;
  ensureDirectory(path: string): Promise<void>;
}

const nodeSessionFileSystem: SessionFileSystem = {
  async isDirectory(path) {
    const stats = await stat(path).catch(() => null);
    return stats?.isDirectory() ?? false;
  },
  ensureDirectory,
};

// Stub types for features under development (modules not yet available)
type AgentMcpTransportFactory = () => Promise<unknown>;

function resolveAgentProjector({
  agentProjector,
  agentManager,
  providerSnapshotManager,
}: Pick<SessionOptions, "agentProjector" | "agentManager" | "providerSnapshotManager">) {
  return agentProjector ?? new AgentProjector({ agentManager, providerSnapshotManager });
}

export interface SessionOptions {
  accessService?: AccessService;
  getAccessCallerContext?: () => Omit<AccessCallerContext, "permissions">;
  getAuditOrigin?: () => PluginCallOrigin;
  getPluginRpcCaller?: () => PluginRpcCaller;
  onAccessSessionEvict?: (
    caller: AccessCallerContext,
    target: import("./access/index.js").AccessSessionEvictTarget,
  ) => Promise<number> | number;
  onAccessSessionSetScope?: AccessSessionOptions["onSessionSetScope"];
  onAccessPolicyApplied?: (event: AccessPolicyAppliedEvent) => Promise<number> | number;
  beforeAccessPolicyChange?: AccessSessionOptions["beforePolicyChange"];
  beforeAccessInvitationCreate?: AccessSessionOptions["beforeInvitationCreate"];
  connectedHosts?: ConnectedHosts;
  tunnelManager?: TunnelManager;
  mcpServer?: PaseoMcpServer;
  sourceId?: string;
  routed?: boolean;
  principalId?: string;
  browserToolsBroker?: BrowserToolsBroker | null;
  clientId: string;
  pluginId?: string;
  permissions: readonly DaemonPermission[];
  scope?: SessionScope;
  appVersion?: string | null;
  clientCapabilities?: Record<string, unknown> | null;
  onMessage: (msg: SessionOutboundMessage) => void;
  onMessageToSource?: (source: object, msg: SessionOutboundMessage) => void | Promise<void>;
  onBinaryMessage?: (frame: Uint8Array) => void;
  onBinaryMessageToSource?: (source: object, frame: Uint8Array) => Promise<void>;
  getTransportBufferedAmount?: (source?: object) => number | null;
  onLifecycleIntent?: (intent: SessionLifecycleIntent) => void;
  publishWorkspaceArchiveUpdates?: (workspaceIds: Iterable<string>) => Promise<void>;
  onWorkspaceRecovered?: (workspace: PersistedWorkspaceRecord) => Promise<void>;
  publishScriptStatusUpdate?: (message: ScriptStatusUpdateMessage) => void;
  logger: pino.Logger;
  downloadTokenStore: DownloadTokenStore;
  createNetworkTunnelTicket?: (permissions: readonly DaemonPermission[]) => {
    ticket: string;
    expiresAtMs: number;
  };
  pushNotifications: PushNotifications;
  paseoHome: string;
  worktreesRoot?: string;
  agentManager: AgentManager;
  agentProjector?: Pick<AgentProjector, "projectStored">;
  agentStorage: AgentStorage;
  messageReceipts: Pick<MessageReceipts, "send" | "accept">;
  agentMessages: AgentMessageDelivery;
  agentQueue?: AgentQueueBackend;
  /** The daemon's archive heads, shared by every session. A session without them builds its own. */
  archiveHeads?: ArchiveHeads;
  /** The daemon's live heartbeats collection, owned by the WebSocket server and shared by every session. */
  liveHeartbeats: LiveHeartbeatsBackend;
  /** The daemon's file observer, owned by bootstrap and shared by every session. */
  workspaceFileObserver: FileObserver;
  /** The daemon's project config store, owned by bootstrap and shared by every session. */
  projectConfigStore: ProjectConfigStore;
  creationService: Pick<CreationService, "create" | "subscribe">;
  projectRegistry: ProjectRegistry;
  /** Daemon-scoped project icon store shared by every session. */
  projectIconStore: ProjectIconStore;
  workspaceRegistry: WorkspaceRegistry;
  workspaceBaseBranch?: WorkspaceBaseBranchService;
  directorySync?: DirectorySyncService;
  workspaceLabelService?: WorkspaceLabelService;
  filesystem?: SessionFileSystem;
  scheduleService: ScheduleService;
  checkoutDiffManager: CheckoutDiffManager;
  github?: ForgeService;
  createAgentMcpTransport?: AgentMcpTransportFactory;
  // Injected so tests can substitute the git branch rename without module mocks;
  // defaults to the real checkout-git implementation.
  renameCurrentBranch?: typeof renameCurrentBranchDefault;
  workspaceGitService: WorkspaceGitService;
  workspaceRuntimeStore: WorkspaceRuntimeStore;
  workspaceAutoName: WorkspaceAutoName;
  daemonConfigStore: DaemonConfigStore;
  pluginRuntime?: {
    wait: import("./plugins/lifecycle/index.js").PluginLifecycle["wait"];
    authentication?: import("./authentication/index.js").AuthenticationService;
    before: import("./plugins/lifecycle/index.js").PluginLifecycle["before"];
    emit: import("./plugins/lifecycle/index.js").PluginLifecycle["emit"];
    hasWorktreeManager: import("./plugins/runtime.js").PluginWorktreeManagerRuntime["hasWorktreeManager"];
    createWorktree: import("./plugins/runtime.js").PluginWorktreeManagerRuntime["createWorktree"];
    removeWorktree: import("./plugins/runtime.js").PluginWorktreeManagerRuntime["removeWorktree"];
    restoreWorktree: import("./plugins/runtime.js").PluginWorktreeManagerRuntime["restoreWorktree"];
    listPlugins(): Promise<import("@getpaseo/protocol/messages").PluginListItem[]>;
    getLogs(pluginId: string): import("@getpaseo/protocol/messages").PluginLogEntry[];
    installDirectory(input: {
      path: string;
      id?: string;
    }): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    inspectDirectory(path: string): Promise<{ id: string }>;
    installSource(input: {
      source: string;
      id?: string;
      ref?: string;
    }): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    statusSources(
      pluginId?: string,
    ): Promise<import("@getpaseo/protocol/messages").PluginSourceStatusItem[]>;
    listRegistry(): Promise<import("@getpaseo/protocol/plugin-registry").PluginRegistryIndex>;
    getRegistryPlugin(
      id: string,
    ): Promise<import("@getpaseo/protocol/plugin-registry").PublishedPluginDetail>;
    previewUpdates(input: {
      pluginId?: string;
      target?: import("@getpaseo/protocol/messages").PluginUpdateSelection;
    }): Promise<import("@getpaseo/protocol/messages").PluginUpdatePreview[]>;
    applyUpdates(
      proposals: import("@getpaseo/protocol/messages").PluginUpdateProposal[],
    ): Promise<import("@getpaseo/protocol/messages").PluginUpdateResult[]>;
    updateSources(
      pluginId?: string,
    ): Promise<import("@getpaseo/protocol/messages").PluginSourceUpdateItem[]>;
    reloadPlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    enablePlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    disablePlugin(pluginId: string): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    setPluginRequired?(
      pluginId: string,
      required: boolean,
    ): Promise<import("@getpaseo/protocol/messages").PluginListItem>;
    removePlugin(pluginId: string): Promise<void>;
    subscribe(listener: (pluginId: string) => void): () => void;
    subscribeSettings?(listener: (pluginId: string, settingsId: string) => void): () => void;
    subscribeUsageReports?(
      listener: (report: import("@getpaseo/protocol/messages").UsageReportEntry) => void,
    ): () => void;
    catalog(): Array<{ id: string; clientBundle: string; clientBundleHash?: string }>;
    invokePluginRpc: import("./plugins/index.js").PluginService["invokePluginRpc"];
    subscribePluginRpc: import("./plugins/index.js").PluginService["subscribePluginRpc"];
    listUsageReports(options?: {
      forceRefresh?: boolean;
      reportIds?: string[];
    }): Promise<UsageReportEntry[]>;
    listLegacyUsage(): Promise<{ fetchedAt: string; providers: ProviderUsage[] }>;
    hasHook?: (name: string) => boolean;
    checkAgentMessageBefore?: import("./plugins/lifecycle/index.js").PluginLifecycle["checkAgentMessageBefore"];
  };
  orchestrationSkills?: import("./orchestration-skills/index.js").OrchestrationSkills;
  mcpBaseUrl?: string | null;
  stt: Resolvable<SpeechToTextProvider | null>;
  sttLanguage?: string;
  tts: Resolvable<TextToSpeechProvider | null>;
  speechModels?: SpeechModelsSessionOptions["runtime"];
  terminalManager: TerminalManager | null;
  providerSnapshotManager: ProviderSnapshotManager;
  hubExecutionAgents?: HubExecutionAgents;
  hubRelationships?: HubRelationshipManagement;
  scriptRuntimeStore?: WorkspaceScriptRuntimeStore;
  workspaceSetupObservation?: WorkspaceSetupObservation;
  workspaceSetupRuntime?: WorkspaceSetupRuntime;
  /** Shared by every session so an undo from any connection reaches the archive it cancels. */
  workspaceArchiveOperations?: WorkspaceArchiveOperations;
  /** Centralized daemon WorkspaceArchive factory so plugin archive checks plug in at one place. */
  createWorkspaceArchive?: WorkspaceArchiveFactory;
  onBranchChanged?: (
    workspaceId: string,
    oldBranch: string | null,
    newBranch: string | null,
  ) => void;
  getDaemonTcpPort?: () => number | null;
  getDaemonTcpHost?: () => string | null;
  resolveScriptHealth?: (workspaceId: string, scriptName: string) => ScriptHealthState | null;
  voice?: {
    turnDetection?: Resolvable<TurnDetectionProvider | null>;
  };
  voiceBridge?: {
    registerVoiceSpeakHandler?: (agentId: string, handler: VoiceSpeakHandler) => void;
    unregisterVoiceSpeakHandler?: (agentId: string) => void;
    registerVoiceCallerContext?: (agentId: string, context: VoiceCallerContext) => void;
    unregisterVoiceCallerContext?: (agentId: string) => void;
  };
  dictation?: {
    finalTimeoutMs?: number;
    stt?: Resolvable<SpeechToTextProvider | null>;
    sttLanguage?: string;
    getSpeechReadiness?: () => SpeechReadinessSnapshot;
  };
  serverId?: string;
  daemonVersion?: string;
  daemonRuntimeConfig?: DaemonRuntimeConfig;
  getSourceLocalEndpoint?: (source: object) => string | undefined;
  isSourceLocalClient?: (source?: object) => boolean;
  getWebSocketRuntimeMetrics?: () => DaemonWebSocketRuntimeDiagnosticSnapshot | null;
  listConnectedClients?: (options?: {
    includeInternal?: boolean;
  }) => import("@getpaseo/protocol/messages").DaemonClientsSnapshot;
  observeConnectedClients?: (listener: () => void) => () => void;
  getPasswordStatus?: () => { configured: boolean; managedByEnv: boolean };
  setDaemonPassword?: (input: {
    password: string | null;
    currentPassword?: string;
  }) => Promise<DaemonPasswordChangeOutcome>;
}

export type SessionLifecycleIntent =
  | {
      type: "shutdown";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    }
  | {
      type: "restart";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    };

function parseClientCapabilities(
  capabilities: Record<string, unknown> | null | undefined,
): ReadonlySet<ClientCapability> {
  if (!capabilities) {
    return new Set();
  }
  const known = new Set<ClientCapability>(Object.values(CLIENT_CAPS));
  const result: ClientCapability[] = [];
  for (const [key, value] of Object.entries(capabilities)) {
    if (value === true && known.has(key as ClientCapability)) {
      result.push(key as ClientCapability);
    }
  }
  return new Set(result);
}

function sessionRequestId(message: SessionInboundMessage): string | null {
  if ("requestId" in message && typeof message.requestId === "string") {
    return message.requestId;
  }
  if (
    "payload" in message &&
    typeof message.payload === "object" &&
    message.payload !== null &&
    "requestId" in message.payload &&
    typeof message.payload.requestId === "string"
  ) {
    return message.payload.requestId;
  }
  return null;
}

type RegistryTransition = "created" | "unarchived" | "existing";

interface ArchivedRecordSnapshot {
  archivedAt?: string | null;
}

interface WorkspaceUpdateOptions {
  removedProjectId?: string;
  optimisticStatus?: WorkspaceDescriptorPayload["status"];
}

function resolveDirectorySync(service: DirectorySyncService | undefined): DirectorySyncService {
  return service ?? new DirectorySyncService();
}

function describeRegistryTransition(record: ArchivedRecordSnapshot | null): RegistryTransition {
  if (!record) {
    return "created";
  }
  return record.archivedAt ? "unarchived" : "existing";
}

/**
 * Session represents a single connected client session.
 * It owns all state management, orchestration logic, and message processing.
 * Session has no knowledge of WebSockets - it only emits and receives messages.
 */
function resolveWorkspaceLabelService(
  service: WorkspaceLabelService | undefined,
): WorkspaceLabelService | null {
  return service ?? null;
}

function withInlineImageCount(
  context: FirstAgentContext,
  images: AgentCreateRequest["images"],
): WorkspaceNamingContext {
  return images?.length ? { ...context, imageCount: images.length } : context;
}

function hasInitialCreationPrompt(
  request?: Pick<AgentCreateRequest, "initialPrompt" | "images" | "attachments">,
): boolean {
  return Boolean(
    request &&
    buildAgentPrompt(request.initialPrompt?.trim() ?? "", request.images, request.attachments)
      .length > 0,
  );
}

function workspaceLabelErrorCode(error: unknown): string {
  if (
    error instanceof WorkspaceLabelError ||
    error instanceof WorkspaceLabelStorageUncertainError ||
    error instanceof SessionRequestError
  ) {
    return error.code;
  }
  return "workspace_label_failed";
}

interface ClientActivity {
  deviceType: "web" | "mobile";
  focusedAgentId: string | null;
  focusedTerminalId: string | null;
  lastActivityAt: Date;
  appVisible: boolean;
  appVisibilityChangedAt: Date;
}

function resolveAgentSubscriptionSnapshotIds(
  synced: { snapshotAgentIds: Iterable<string> } | null,
  payload: { entries: ReadonlyArray<{ agent: { id: string } }>; pageInfo: { hasMore: boolean } },
  request: { page?: { cursor?: string } },
): Iterable<string> | null {
  if (synced) return synced.snapshotAgentIds;
  if (payload.pageInfo.hasMore || Boolean(request.page?.cursor)) return null;
  return payload.entries.map((entry) => entry.agent.id);
}

interface WorkspaceSyncPageCursor {
  mode: "workspace_sync_page";
  afterSeq: number;
  // Sync head the first page reported, pinned for the whole page walk.
  highWaterSeq: number;
}

function encodeWorkspaceSyncPageCursor(afterSeq: number, highWaterSeq: number): string {
  const payload: WorkspaceSyncPageCursor = { mode: "workspace_sync_page", afterSeq, highWaterSeq };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeWorkspaceSyncPageCursor(token: string): {
  afterSeq: number;
  highWaterSeq: number;
} {
  const invalid = new CursorError("Invalid fetch_workspaces cursor");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw invalid;
  }
  if (!parsed || typeof parsed !== "object") {
    throw invalid;
  }
  const candidate = parsed as Partial<WorkspaceSyncPageCursor>;
  if (
    candidate.mode !== "workspace_sync_page" ||
    typeof candidate.afterSeq !== "number" ||
    !Number.isInteger(candidate.afterSeq) ||
    candidate.afterSeq < 0 ||
    typeof candidate.highWaterSeq !== "number" ||
    !Number.isInteger(candidate.highWaterSeq) ||
    candidate.highWaterSeq < candidate.afterSeq
  ) {
    throw invalid;
  }
  return { afterSeq: candidate.afterSeq, highWaterSeq: candidate.highWaterSeq };
}

interface WorkspaceSyncPageSelection {
  entries: WorkspaceDescriptorPayload[];
  hasMore: boolean;
  nextCursor: string | null;
  headSeq: number;
}

// Continuation pages stay under the head the first page reported. Workspaces that change
// mid-walk get a larger `syncSeq` and leave the remaining set instead of re-entering it,
// and the reported head does not advance past entries or removals this walk has not
// delivered yet.
function selectWorkspaceSyncPage(
  visibleEntries: WorkspaceDescriptorPayload[],
  limit: number,
  pageCursor: { afterSeq: number; highWaterSeq: number } | null,
  liveHeadSeq: number | undefined,
): WorkspaceSyncPageSelection {
  const headSeq = pageCursor?.highWaterSeq ?? liveHeadSeq ?? Number.MAX_SAFE_INTEGER;
  const walkEntries = visibleEntries.filter(
    (entry) => entry.syncSeq === undefined || entry.syncSeq <= headSeq,
  );
  const remaining =
    pageCursor === null
      ? walkEntries
      : walkEntries.filter(
          (entry) => entry.syncSeq !== undefined && entry.syncSeq > pageCursor.afterSeq,
        );
  const entries = remaining.slice(0, limit);
  const hasMore = remaining.length > entries.length;
  const lastEntry = entries.at(-1);
  const nextCursor =
    hasMore && lastEntry?.syncSeq !== undefined
      ? encodeWorkspaceSyncPageCursor(lastEntry.syncSeq, headSeq)
      : null;
  return { entries, hasMore, nextCursor, headSeq };
}

// Connections on one daemon share refreshes; independent managers own independent agents.
const pendingAgentRefreshes = new WeakMap<
  AgentManager,
  Map<
    string,
    Promise<{
      snapshot: ManagedAgent;
      reconciled: Awaited<ReturnType<AgentManager["reconcileProviderHistory"]>> | null;
    }>
  >
>();

function toScopeTarget(record: PersistedWorkspaceRecord): WorkspaceScopeTarget {
  return {
    id: record.workspaceId,
    projectId: record.projectId,
    cwd: record.cwd,
    createdAt: record.createdAt,
  };
}

export class Session {
  private readonly connectedHostSession: ConnectedHostSession | null;
  private readonly tunnelSession: TunnelSession | null;
  private readonly mcpServerSession: McpServerSession | null;
  private readonly accessSession: AccessSession | null;
  private routed = false;
  isRouted(): boolean {
    return this.routed;
  }
  getHostSourceId(): string {
    return this.hostSourceId;
  }
  private hostSourceId: string;
  setHostSource(sourceId: string): void {
    this.hostSourceId = sourceId;
    this.connectedHostSession?.setSource(sourceId);
  }
  setRouted(routed: boolean): void {
    this.routed = routed;
  }
  readonly delivery = new SessionDelivery(
    (source, message) => {
      if (!this.authorization.allowsOutbound(message)) return;
      if (this.onMessageToSource) return this.onMessageToSource(source, message);
      this.onMessage(message);
    },
    (source, frame) => {
      if (this.onBinaryMessageToSource) {
        return this.onBinaryMessageToSource(source, frame);
      } else this.emitBinary(frame);
    },
    (source, message) => this.projectOutboundForSource(message, source),
    (request, message) =>
      this.sessionLogger.warn(
        {
          requestType: request.type,
          messageType: message.type,
          status: message.type === "status" ? message.payload.status : undefined,
        },
        "Unrecognized reply contract; application delivery denied",
      ),
  );
  private readonly browserToolsBroker: SessionOptions["browserToolsBroker"];
  private readonly createNetworkTunnelTicket: SessionOptions["createNetworkTunnelTicket"];
  private readonly clientId: string;
  private readonly pluginId: string | undefined;
  private readonly authorization: SessionAuthorization;
  private readonly scopeResolver: SessionScopeResolver;
  private readonly accessService: SessionOptions["accessService"];
  private readonly getAccessCallerContext: SessionOptions["getAccessCallerContext"];
  private readonly getAuditOrigin: SessionOptions["getAuditOrigin"];
  private readonly getPluginRpcCaller: SessionOptions["getPluginRpcCaller"];
  private appVersion: string | null;
  private clientCapabilities: ReadonlySet<ClientCapability>;
  private readonly sessionId: string;
  private readonly onMessage: (msg: SessionOutboundMessage) => void;
  private readonly onMessageToSource:
    | ((source: object, msg: SessionOutboundMessage) => void | Promise<void>)
    | null;
  private readonly onBinaryMessage: ((frame: Uint8Array) => void) | null;
  private readonly onBinaryMessageToSource:
    | ((source: object, frame: Uint8Array) => Promise<void>)
    | null;
  private readonly getTransportBufferedAmount: (source?: object) => number | null;
  private readonly onLifecycleIntent: ((intent: SessionLifecycleIntent) => void) | null;
  private readonly onWorkspaceArchiveUpdate: SessionOptions["publishWorkspaceArchiveUpdates"];
  private readonly onWorkspaceRecovered:
    | ((workspace: PersistedWorkspaceRecord) => Promise<void>)
    | null;
  private readonly sessionLogger: pino.Logger;
  private readonly paseoHome: string;
  private readonly projectIconStore: ProjectIconStore;
  private readonly projectIcons: ProjectIconReader;
  private readonly worktreesRoot: string | undefined;
  private readonly daemonState: DaemonStateGuard;
  private readonly rewindInitiators = new Map<string, object | undefined>();

  private agentManager: AgentManager;
  private readonly agentStorage: AgentStorage;
  private readonly projectRegistry: ProjectRegistry;
  private readonly workspaceRegistry: WorkspaceRegistry;
  private readonly agentDirectory: AgentDirectory;
  private readonly directorySync: DirectorySyncService;
  private readonly filesystem: SessionFileSystem;
  private readonly github: ForgeService;
  private readonly renameCurrentBranch: typeof renameCurrentBranchDefault;
  private readonly workspaceGitService: WorkspaceGitService;
  private readonly workspaceRuntimeStore: WorkspaceRuntimeStore;
  private readonly workspaceAutoName: WorkspaceAutoName;
  private readonly gitMutation: GitMutationService;
  private readonly workspaceProvisioning: WorkspaceProvisioningService;
  private readonly workspaceRecovery: WorkspaceRecoveryService;
  private workspaceBaseBranch: WorkspaceBaseBranchService | undefined;
  private readonly daemonConfigStore: DaemonConfigStore;
  private readonly pushNotifications: PushNotifications;
  private readonly pluginRuntime: SessionOptions["pluginRuntime"];
  // What worktree setup and teardown commands run through: the plugins' hooks, or none.
  private get commandLifecycle(): NonNullable<SessionOptions["pluginRuntime"]> | null {
    return this.pluginRuntime ?? null;
  }
  private readonly orchestrationSkills: SessionOptions["orchestrationSkills"];
  private unsubscribeAgentEvents: (() => void) | null = null;
  private unsubscribeProjectMutations: (() => void) | null = null;
  private unsubscribePluginChanges: (() => void) | null = null;
  private unsubscribeUsageReports: (() => void) | null = null;
  private unsubscribeWorkspaceMutations: (() => void) | null = null;
  private unsubscribeBeforeWorkspacePublish: (() => void) | null = null;
  private registryMutationQueue: Promise<void> = Promise.resolve();
  private projectUpdateQueue: Promise<void> = Promise.resolve();
  private isCleanedUp = false;
  private readonly timelineSubscriptions = new Map<string, TimelineSubscription>();
  private readonly clientSources = new Map<
    object,
    {
      capabilities: ReadonlySet<ClientCapability>;
      appVersion: string | null;
      activity: ClientActivity | null;
      pushToken: string | null;
    }
  >();
  private unsubscribeTerminalWorkspaceContributionEvents: (() => void) | null = null;
  private unsubscribeProjectConfigChanges: (() => void) | null = null;
  private readonly agentUpdates: AgentUpdatesService;
  // Per-workspace hold counts for close_items_request: enqueueWorkspaceUpdates drains
  // immediately on the first agent completion, so holding only the target workspaces stops
  // mid-batch flushes while letting unrelated workspaces and in-batch archive hooks proceed.
  private readonly heldWorkspaceUpdateCounts = new Map<string, number>();
  private readonly heldWorkspaceUpdatesPending = new Set<string>();
  private readonly workspaceUpdatesSubscriptions = new Map<
    string,
    WorkspaceUpdatesSubscriptionState
  >();
  private readonly workspaceLabelService: WorkspaceLabelService | null;
  private readonly eventSubscriptions = new Map<
    string,
    { owner: OwnedSubscription; events: Set<SessionEventSubscription>; notifications: boolean }
  >();
  private readonly terminalManager: TerminalManager | null;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private readonly agentProjector: Pick<AgentProjector, "projectStored">;
  private readonly tunnelManager: TunnelManager | null;
  private readonly scriptRuntimeStore: WorkspaceScriptRuntimeStore | null;
  private readonly getDaemonTcpPort: (() => number | null) | null;
  private readonly getDaemonTcpHost: (() => string | null) | null;
  private readonly resolveScriptHealth:
    | ((workspaceId: string, scriptName: string) => ScriptHealthState | null)
    | null;
  private readonly terminalController: TerminalSessionController;
  private inflightRequests = 0;
  private peakInflightRequests = 0;
  private readonly workspaceSetupObservation: WorkspaceSetupObservation;
  private readonly unsubscribeSetupObservation: () => void;
  private readonly workspaceSetupRuntime: WorkspaceSetupRuntime;
  private readonly workspaceArchiveOperations: WorkspaceArchiveOperations;
  private readonly workspaceArchiveFactory: WorkspaceArchiveFactory;
  private readonly workspaceObservation: WorkspaceObservationCoordinator;
  private readonly workspaceDirectory: WorkspaceDirectory;
  private readonly voiceSessions: VoiceSessions;
  private readonly checkoutSession: CheckoutSession;
  private readonly diffSession: DiffSession;
  private readonly scheduleSession: ScheduleSession;
  private readonly providerCatalogSession: ProviderCatalogSession;
  private readonly authenticationSession: AuthenticationSession;
  private readonly usageSession: UsageSession;
  private readonly speechModelsSession: SpeechModelsSession;
  private readonly workspaceFilesSession: WorkspaceFilesSession;
  private readonly agentConfigSession: AgentConfigSession;
  private readonly projectConfigSession: ProjectConfigSession;
  private readonly daemonSession: DaemonSession;
  private readonly getSourceLocalEndpoint?: (source: object) => string | undefined;
  private readonly hubExecutionController: HubExecutionController | null;
  private readonly workspaceScripts: WorkspaceScriptsService;
  private readonly messageReceipts: Pick<MessageReceipts, "send" | "accept">;
  private readonly agentMessages: AgentMessageDelivery;
  private readonly agentQueue: AgentQueueBackend;
  private readonly ownsAgentQueue: boolean;
  private readonly archiveHeads: ArchiveHeads;
  private readonly ownsArchiveHeads: boolean;
  private readonly liveHeartbeats: LiveHeartbeatsBackend;
  private readonly workspaceFileObserver: FileObserver;
  private readonly projectConfigStore: ProjectConfigStore;
  private readonly createAgentLifecycleDispatch: CreateAgentLifecycleDispatch;
  private readonly creationService: Pick<CreationService, "create" | "subscribe">;

  constructor(options: SessionOptions) {
    const {
      clientId,
      permissions,
      appVersion,
      clientCapabilities,
      onMessage,
      onMessageToSource,
      onBinaryMessage,
      onBinaryMessageToSource,
      getTransportBufferedAmount,
      onLifecycleIntent,
      onWorkspaceRecovered,
      publishScriptStatusUpdate,
      logger,
      downloadTokenStore,
      createNetworkTunnelTicket,
      pushNotifications,
      paseoHome,
      worktreesRoot,
      agentManager,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      directorySync,
      workspaceLabelService,
      filesystem,
      scheduleService,
      checkoutDiffManager,
      github,
      renameCurrentBranch,
      workspaceGitService,
      workspaceRuntimeStore,
      workspaceAutoName,
      daemonConfigStore,
      pluginRuntime,
      orchestrationSkills,
      stt,
      sttLanguage,
      tts,
      speechModels,
      terminalManager,
      providerSnapshotManager,
      tunnelManager,
      scriptRuntimeStore,
      workspaceSetupObservation,
      workspaceSetupRuntime,
      workspaceArchiveOperations,
      createWorkspaceArchive: workspaceArchiveFactory,
      onBranchChanged,
      getDaemonTcpPort,
      getDaemonTcpHost,
      resolveScriptHealth,
      voice,
      voiceBridge,
      dictation,
      serverId,
      daemonVersion,
      daemonRuntimeConfig,
      getWebSocketRuntimeMetrics,
    } = options;
    this.browserToolsBroker = options.browserToolsBroker;
    this.createNetworkTunnelTicket = createNetworkTunnelTicket;
    this.clientId = clientId;
    this.pluginId = options.pluginId;
    this.authorization = new SessionAuthorization(permissions, options.scope);
    this.scopeResolver = this.createScopeResolver();
    this.accessService = options.accessService;
    this.getAccessCallerContext = options.getAccessCallerContext;
    this.getAuditOrigin = options.getAuditOrigin;
    this.getPluginRpcCaller = options.getPluginRpcCaller;

    this.appVersion = appVersion ?? null;
    this.clientCapabilities = parseClientCapabilities(clientCapabilities);
    this.sessionId = uuidv4();
    this.hostSourceId = hostSource(options);
    this.connectedHostSession = createHostSession(options, this);
    this.tunnelSession = createTunnelSession(options, this);
    this.mcpServerSession = createMcpServerSession(options, this);
    this.accessSession = createAccessSession(options, this);
    this.onMessage = onMessage;
    this.onMessageToSource = onMessageToSource
      ? (source, message) => this.observeSourceSend(() => onMessageToSource(source, message))
      : null;
    this.onBinaryMessage = onBinaryMessage ?? null;
    this.onBinaryMessageToSource = onBinaryMessageToSource
      ? (source, frame) => this.observeSourceSend(() => onBinaryMessageToSource(source, frame))
      : null;
    this.getTransportBufferedAmount = getTransportBufferedAmount ?? (() => 0);
    this.onLifecycleIntent = onLifecycleIntent ?? null;
    this.onWorkspaceArchiveUpdate = options.publishWorkspaceArchiveUpdates;
    this.onWorkspaceRecovered = onWorkspaceRecovered ?? null;
    this.pushNotifications = pushNotifications;
    this.paseoHome = paseoHome;
    this.messageReceipts = options.messageReceipts;
    this.agentMessages = options.agentMessages;
    this.ownsAgentQueue = !options.agentQueue;
    this.agentQueue = this.resolveAgentQueue(options);
    this.ownsArchiveHeads = !options.archiveHeads;
    this.archiveHeads =
      options.archiveHeads ??
      createArchiveHeads({
        workspaceRegistry: options.workspaceRegistry,
        projectRegistry: options.projectRegistry,
        agentStorage: options.agentStorage,
        onError: (error, resource) =>
          this.sessionLogger.error({ err: error, resource }, "Failed to emit archive head update"),
      });
    this.liveHeartbeats = options.liveHeartbeats;
    this.creationService = options.creationService;
    this.worktreesRoot = worktreesRoot;
    const canAccessDaemonState = () =>
      this.authorization.allowsPermission("daemon.manage") &&
      this.authorization.allowsPermission("access.manage");
    this.daemonState = new DaemonStateGuard({
      paseoHome,
      worktreesRoot,
      canAccessDaemonState,
    });
    this.projectIconStore = options.projectIconStore;
    this.projectIcons = new ProjectIconReader(this.projectIconStore, {
      canAccessDaemonState,
    });
    this.pluginRuntime = pluginRuntime;
    this.orchestrationSkills = orchestrationSkills;
    this.sessionLogger = logger.child({
      module: "session",
      clientId: this.clientId,
      sessionId: this.sessionId,
    });
    this.workspaceFileObserver = options.workspaceFileObserver;
    this.projectConfigStore = options.projectConfigStore;
    this.workspaceFilesSession = new WorkspaceFilesSession({
      host: {
        emit: (msg, source) => this.emitForSource(msg, source),
        emitBinary: (frame, source) => this.emitBinaryReply(frame, source),
        hasBinaryChannel: () => this.onBinaryMessage !== null,
        retainWorkspaceDemand: (key, cwd) => this.workspaceObservation.retainCwdDemand(key, cwd),
        isFilePathAllowed: (cwd, relPath) =>
          !this.authorization.hasScope() ||
          this.scopeResolver.allowsCwdAndOptionalRelative(cwd, relPath),
      },
      downloadTokenStore,
      paseoHome,
      daemonState: this.daemonState,
      fileObserver: this.workspaceFileObserver,
      logger: this.sessionLogger,
    });
    this.agentManager = agentManager;
    this.agentStorage = agentStorage;
    this.projectRegistry = projectRegistry;
    this.workspaceRegistry = workspaceRegistry;
    this.directorySync = resolveDirectorySync(directorySync);
    this.workspaceLabelService = resolveWorkspaceLabelService(workspaceLabelService);
    this.filesystem = filesystem ?? nodeSessionFileSystem;
    this.github = github ?? createGitHubService();
    this.renameCurrentBranch = renameCurrentBranch ?? renameCurrentBranchDefault;
    this.workspaceGitService = workspaceGitService;
    this.workspaceRuntimeStore = workspaceRuntimeStore;
    this.workspaceBaseBranch =
      options.workspaceBaseBranch ??
      createWorkspaceBaseBranchService({
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        workspaceRegistry: this.workspaceRegistry,
        workspaceGitService: this.workspaceGitService,
      });

    this.gitMutation = createGitMutationService({
      workspaceGitService: this.workspaceGitService,
      logger: this.sessionLogger,
      paseoHome: this.paseoHome,
      onGitMutation: (cwd) => {
        void this.workspaceObservation.noteCwdDemand(cwd);
      },
    });
    this.workspaceAutoName = workspaceAutoName;
    this.workspaceProvisioning = createWorkspaceProvisioningService({
      getArchivingAt: (id) => this.workspaceArchiveOperations.getArchivingAt(id),
      paseoHome: this.paseoHome,
      unarchiveWorkspaceAgents: (request) =>
        unarchiveWorkspaceAgents({
          ...request,
          agentStorage: this.agentStorage,
          unarchiveAgent: (id) => unarchiveAgentState(this.agentStorage, this.agentManager, id),
          sessionLogger: this.sessionLogger,
        }),
      withCheckoutLock: this.workspaceBaseBranch.withCheckoutLock,
      lifecycle: this.pluginRuntime,
      serverId,
      workspaceRegistry: this.workspaceRegistry,
      projectRegistry: this.projectRegistry,
      workspaceGitService: this.workspaceGitService,
      isDirectory: (path) => this.filesystem.isDirectory(path),
      logger: this.sessionLogger,
    });
    this.workspaceRecovery = createWorkspaceRecoveryService({
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      worktreeManagers: this.pluginRuntime,
      getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
      getProject: (projectId) => this.projectRegistry.get(projectId),
      isDirectory: (path) => this.filesystem.isDirectory(path),
      unarchiveWorkspace: async (workspace) => {
        await this.workspaceProvisioning.ensureWorkspaceRecordUnarchived(workspace);
      },
      waitForDeferredPublication: (workspaceId) =>
        this.workspaceRegistry.waitForDeferredPublication?.(workspaceId) ?? Promise.resolve(false),
      isCheckoutUntrusted: (checkoutPath) =>
        isCheckoutUntrusted(this.workspaceRegistry, checkoutPath),
      syncCheckoutWorktreeManager: async ({
        worktreeRoot,
        worktreeManagerPluginId,
        excludeWorkspaceId,
      }) => {
        const matchesCheckout = createRealpathAwarePathMatcher(worktreeRoot);
        const timestamp = new Date().toISOString();
        for (const candidate of await listCheckoutCandidates(
          this.workspaceRegistry,
          worktreeRoot,
        )) {
          if (candidate.workspaceId === excludeWorkspaceId) continue;
          if (!matchesCheckout(candidate.worktreeRoot ?? candidate.cwd)) continue;
          if ((candidate.worktreeManagerPluginId ?? null) === worktreeManagerPluginId) continue;
          const { worktreeManagerPluginId: _previous, ...withoutManager } = candidate;
          const updated: PersistedWorkspaceRecord = worktreeManagerPluginId
            ? { ...withoutManager, worktreeManagerPluginId, updatedAt: timestamp }
            : { ...withoutManager, updatedAt: timestamp };
          await this.workspaceRegistry.upsert(updated);
        }
      },
    });
    this.diffSession = new DiffSession(checkoutDiffManager.streams, this.sessionLogger, {
      retainWorkspaceDemand: (key, cwd) => this.workspaceObservation.retainCwdDemand(key, cwd),
      isPathAllowed: (cwd) =>
        !this.authorization.hasScope() || this.scopeResolver.allowsRawPath(cwd),
    });
    this.checkoutSession = new CheckoutSession({
      host: {
        emit: (msg) => this.emit(msg),
        emitWorkspaceUpdateForCwd: (cwd) => this.emitWorkspaceUpdateForCwd(cwd),
        handleWorkspaceGitBranchSnapshot: (cwd, branchName) =>
          this.workspaceObservation.handleBranchSnapshot(cwd, branchName),
        isWorkspaceObserved: (cwd) => this.workspaceObservation.isObservingCwd(cwd),
        noteWorkspaceDemand: (cwd, demandOptions) =>
          this.workspaceObservation.noteCwdDemand(cwd, demandOptions),
        retainWorkspaceDemand: (key, cwd) => this.workspaceObservation.retainCwdDemand(key, cwd),
        isPathAllowed: (cwd) =>
          !this.authorization.hasScope() || this.scopeResolver.allowsRawPath(cwd),
        renameCurrentBranch: async (cwd, branch) =>
          (await resolveManagedWorkspaceScopeAsync(cwd, this.paseoHome))
            ? this.renameCurrentBranch(cwd, branch, {
                paseoHome: this.paseoHome,
                worktreesRoot: this.worktreesRoot,
              })
            : this.renameCurrentBranch(cwd, branch),
      },
      gitMutation: this.gitMutation,
      workspaceGitService: this.workspaceGitService,
      github: this.github,
      checkoutDiffManager,
      gitMetadataGenerator: createGitMetadataGenerator({
        workspaceGitService: this.workspaceGitService,
        projectConfigStore: this.projectConfigStore,
        readHostInstructions: () =>
          this.readStructuredGenerationDaemonConfig().metadataGeneration?.instructions,
        generation: createAgentStructuredTextGeneration({
          agentManager: this.agentManager,
          providerSnapshotManager,
          readDaemonConfig: () => this.readStructuredGenerationDaemonConfig(),
          getFocusedSelection: (cwd) => this.getFocusedAgentSelectionForCwd(cwd),
          logger: this.sessionLogger,
        }),
        logger: this.sessionLogger,
      }),
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      logger: this.sessionLogger,
    });
    const workspaceGitObserver = createWorkspaceGitObserverService({
      workspaceGitService: this.workspaceGitService,
      projectConfigStore: this.projectConfigStore,
      emitWorkspaceUpdateForCwd: (cwd) => this.emitWorkspaceUpdateForCwd(cwd),
      emitStatusUpdate: (cwd, snapshot) => this.checkoutSession.emitStatusUpdate(cwd, snapshot),
      onSnapshot: (cwd, snapshot) => this.workspaceObservation.onLiveSnapshot(cwd, snapshot),
      onBranchChanged,
      logger: this.sessionLogger,
    });
    this.workspaceObservation = createWorkspaceObservationCoordinator({
      observer: workspaceGitObserver,
      logger: this.sessionLogger,
      hasWorkspaceSubscriptions: () => this.workspaceUpdatesSubscriptions.size > 0,
      wantsCheckoutStatusUpdates: () => this.wantsEvent("checkout_status_update"),
      listSubscriptionDescriptors: () =>
        Array.from(this.workspaceUpdatesSubscriptions.values()).flatMap((subscription) =>
          Array.from(subscription.lastEmittedByWorkspaceId.values()).flatMap((update) =>
            update.kind === "upsert" ? [update.workspace] : [],
          ),
        ),
      listObservationTargets: () => this.workspaceDirectory.listObservationTargets(),
      listObservationStatusByWorkspaceId: (workspaceIds) =>
        this.workspaceDirectory.listObservationStatusByWorkspaceId(workspaceIds),
      listFocusedAgentIds: () => {
        const ids: string[] = [];
        for (const metadata of this.clientSources.values()) {
          if (metadata.activity?.focusedAgentId) {
            ids.push(metadata.activity.focusedAgentId);
          }
        }
        return ids;
      },
      listFocusedTerminals: () => {
        const terminals: Array<{ workspaceId?: string; cwd?: string }> = [];
        for (const metadata of this.clientSources.values()) {
          const terminalId = metadata.activity?.focusedTerminalId;
          if (!terminalId) {
            continue;
          }
          const terminal = this.terminalManager?.getTerminal?.(terminalId);
          if (terminal) {
            terminals.push({ workspaceId: terminal.workspaceId, cwd: terminal.cwd });
          }
        }
        return terminals;
      },
      listSubscribedTimelineAgentIds: () =>
        Array.from(this.timelineSubscriptions.values()).flatMap((subscription) =>
          Array.from(subscription.agentIds),
        ),
      resolveLiveAgentTarget: (agentId) => {
        const liveAgent = this.agentManager.getAgent(agentId);
        return liveAgent ? { workspaceId: liveAgent.workspaceId, cwd: liveAgent.cwd } : null;
      },
      resolveStoredAgentTarget: async (agentId) => {
        const stored = await this.agentStorage.get(agentId);
        if (!stored || stored.archivedAt) {
          return null;
        }
        return { workspaceId: stored.workspaceId, cwd: stored.cwd };
      },
      getRuntimeSnapshot: (cwd) => this.workspaceRuntimeStore.get(cwd),
      isRuntimeSnapshotStale: (cwd) => this.workspaceRuntimeStore.isStale(cwd),
      refreshWorkspaceSnapshot: (cwd, refreshOptions) => {
        const snapshotOptions: WorkspaceGitSnapshotOptions = refreshOptions?.force
          ? {
              includeForge: true,
              force: true,
              afterInFlight: true,
              priority: "background",
              reason: "live-watch-exit-hydration",
            }
          : {
              includeForge: true,
              priority: "background",
              reason: "ambient-hydration",
            };
        return this.workspaceGitService.getSnapshot(cwd, snapshotOptions);
      },
      onOneShotSnapshot: async (cwd) => {
        await this.emitWorkspaceUpdateForCwd(cwd);
      },
    });
    this.scheduleSession = new ScheduleSession({
      host: { emit: (msg) => this.emit(msg) },
      scheduleService,
      logger: this.sessionLogger,
      flushLiveHeartbeats: () => this.liveHeartbeats.flush({}),
    });
    this.providerCatalogSession = new ProviderCatalogSession({
      host: {
        emit: (msg) => this.emit(msg),
        isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
        supportsCustomModeIcons: () => this.supports(CLIENT_CAPS.customModeIcons),
        supportsCompactProviderSnapshots: () => this.supports(CLIENT_CAPS.compactProviderSnapshots),
        publishSnapshot: (project) => {
          const delivered = new Set<object>();
          for (const subscription of this.eventSubscriptions.values()) {
            if (!subscription.events.has("providers_snapshot_update")) continue;
            const message = this.delivery.forSource(subscription.owner.source, project);
            if (message) subscription.owner.emit(message);
            delivered.add(subscription.owner.source);
          }
          // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit provider delivery after 2027-03-09.
          for (const source of this.clientSources.keys()) {
            if (
              delivered.has(source) ||
              this.delivery.isModern(source) ||
              !this.wantsEvent("providers_snapshot_update", source)
            )
              continue;
            const message = this.delivery.forSource(source, project);
            if (message) this.onMessageToSource?.(source, message);
          }
        },
        supportsProviderSnapshotReferences: () =>
          this.supports(CLIENT_CAPS.providerSnapshotReferences),
        listProviderAvailability: () => this.agentManager.listProviderAvailability(),
        invalidateProviderAvailability: (provider) =>
          this.agentManager.invalidateProviderAvailability(provider),
        listDraftControls: (config) => this.agentManager.listDraftControls(config),
      },
      providerSnapshotManager,
      logger: this.sessionLogger,
    });
    this.authenticationSession = createAuthenticationSession({
      runtime: pluginRuntime,
      principalId: options.principalId,
      clientId,
      delivery: this.delivery,
      emit: (msg) => this.emit(msg),
      isSourceLocalClient: options.isSourceLocalClient,
    });
    this.usageSession = new UsageSession({
      isEnabled: () => daemonConfigStore.get().usage?.enabled !== false,
      emit: (msg) => this.emit(msg),
      runtime: pluginRuntime,
      logger: this.sessionLogger,
    });
    this.speechModelsSession = new SpeechModelsSession({
      emit: (msg) => this.emit(msg),
      runtime: speechModels,
    });
    this.agentConfigSession = new AgentConfigSession({
      host: {
        emit: (msg) => this.emit(msg),
        runAfterAgentUpdates: (agentId, action) =>
          this.agentUpdates.runAfterUpdates(agentId, () => {
            if (this.isCleanedUp) return;
            action();
          }),
      },
      operations: {
        applyConfig: (agentId, patch, mutationOptions) =>
          agentManager.applyAgentConfig(agentId, patch, mutationOptions),
      },
      logger: this.sessionLogger,
    });
    this.projectConfigSession = new ProjectConfigSession({
      host: {
        emit: (msg) => this.emit(msg),
      },
      projectRegistry: this.projectRegistry,
      projectConfigStore: this.projectConfigStore,
      logger: this.sessionLogger,
    });
    this.getSourceLocalEndpoint = options.getSourceLocalEndpoint;
    this.daemonSession = new DaemonSession({
      host: {
        emit: (msg) => this.emit(msg),
        emitLifecycleIntent: (intent) => this.emitLifecycleIntent(intent),
      },
      clientId: this.clientId,
      paseoHome: this.paseoHome,
      serverId,
      daemonVersion,
      daemonRuntimeConfig,
      getWebSocketRuntimeMetrics,
      listConnectedClients: options.listConnectedClients,
      observeConnectedClients: options.observeConnectedClients,
      getPasswordStatus: options.getPasswordStatus,
      setDaemonPassword: options.setDaemonPassword,
      getObservationMetrics: () => ({
        Registrations: this.delivery.registrationCount,
        "Source registrations": this.delivery.sourceRegistrationCount(),
        "Producer listeners": [
          this.unsubscribeAgentEvents,
          this.unsubscribeProjectMutations,
          this.unsubscribeWorkspaceMutations,
          this.unsubscribePluginChanges,
          this.unsubscribeUsageReports,
          this.unsubscribeTerminalWorkspaceContributionEvents,
          this.unsubscribeProjectConfigChanges,
          this.providerCatalogSession.isObserving,
          this.hubExecutionController?.isObserving,
        ].filter(Boolean).length,
        "Git observations": this.workspaceObservation.getMetrics().subscriptionCount,
        "Forge observations": this.workspaceObservation.getMetrics().forgeObservationCount,
        "Terminal directories": this.terminalController.getMetrics().directorySubscriptionCount,
        "Terminal output": this.terminalController.getMetrics().streamSubscriptionCount,
      }),
      listProviderAvailability: (availabilityOptions) =>
        this.agentManager.listProviderAvailability(availabilityOptions),
      getTerminalsUnavailable: () => terminalManager?.getUnavailableError?.()?.message ?? null,
      listAgents: () => this.agentManager.listAgents(),
      listProjects: () => this.projectRegistry.list(),
      countWorkspaces: () => this.workspaceRegistry.countAll(),
      listActiveWorkspaces: () => this.workspaceRegistry.listActive(),
      logger: this.sessionLogger,
      getPermissions: () => this.getPermissions(),
      hubRelationships: options.hubRelationships,
      reloadConfig: () => daemonConfigStore.reload(),
    });
    this.hubExecutionController = options.hubExecutionAgents
      ? new HubExecutionController({
          agents: options.hubExecutionAgents,
          validateAgentConfiguration: (input) =>
            providerSnapshotManager.validateAgentConfiguration(input),
          send: (message) => this.emit(message),
        })
      : null;
    this.daemonConfigStore = daemonConfigStore;
    this.terminalManager = terminalManager;
    this.terminalController = new TerminalSessionController({
      terminalManager,
      getCaller: () => this.currentCaller(),
      emit: (msg) => this.emit(msg),
      hasBinaryChannel: () => this.onBinaryMessage !== null,
      supportsChunkedReplay: (source) =>
        this.supportsForSource(CLIENT_CAPS.terminalChunkedReplay, source),
      isPathWithinRoot: (rootPath, candidatePath) => this.isPathWithinRoot(rootPath, candidatePath),
      isTerminalAllowed: (terminal) => this.isTerminalInScope(terminal),
      isDirectoryAllowed: (input) => this.isTerminalDirectoryInScope(input),
      sessionLogger: this.sessionLogger,
      listTerminalWorkspaceRefs: () => this.listActiveWorkspaceRefs(),
      isScriptTerminal: (terminal) =>
        this.scriptRuntimeStore
          ?.listForWorkspace(terminal.workspaceId)
          .some((script) => script.terminalId === terminal.id) ?? false,
      subscribeTerminalMetadata: (listener) =>
        this.scriptRuntimeStore?.subscribe(listener) ?? (() => {}),
      getClientBufferedAmount: (source) => this.getTransportBufferedAmount(source),
    });
    this.agentDirectory = new AgentDirectory({
      manager: this.agentManager,
      storage: this.agentStorage,
      workspaces: this.workspaceRegistry,
      listWorkspaceProjectKeys: (workspaceIds) => this.listWorkspaceProjectKeys(workspaceIds),
      resolveProjectPlacement: (workspaceId) =>
        this.buildProjectPlacementForWorkspaceId(workspaceId),
      projectLive: (agent) => this.buildAgentPayload(agent),
      projectStored: (record, providers) => this.buildStoredAgentPayload(record, providers),
      isProviderVisible: (provider) => this.isProviderVisibleToClient(provider),
      registeredProviders: () => this.providerSnapshotManager.listRegisteredProviderIds(),
    });
    this.agentUpdates = createAgentUpdatesService({
      includesWorkspace: (agent, backgroundVisibility) =>
        this.agentDirectory.includes(agent, backgroundVisibility),
      emit: (message) => this.emit(message),
      enrichAgentPayload: (payload) => this.enrichAgentPayload(payload),
      resolveLatestAgentPayload: async (agentId) => {
        const stored = await this.agentStorage.get(agentId);
        if (!stored) {
          return null;
        }
        if (!stored.archivedAt) {
          const live = this.agentManager.getAgent(agentId);
          if (live?.config) {
            return this.buildAgentPayload(live);
          }
        }
        return this.buildStoredAgentPayload(stored);
      },
      isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
      buildProjectPlacementForWorkspaceId: (workspaceId) =>
        this.buildProjectPlacementForWorkspaceId(workspaceId),
      resolveWorkspacePlacement: (workspaceId) => this.resolveWorkspacePlacementEntry(workspaceId),
      emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
        this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
      sequenceAgentUpdate: (payload, agent, project, agentId, includeSequence, includeBackground) =>
        this.directorySync.sequenceAgentUpdate(
          payload,
          agent ? { agent, project } : null,
          agentId,
          includeSequence,
          includeBackground,
        ),
      logger: this.sessionLogger,
    });
    this.workspaceArchiveOperations = resolveWorkspaceArchiveOperations(workspaceArchiveOperations);
    this.workspaceArchiveFactory = resolveWorkspaceArchiveFactory(workspaceArchiveFactory);
    this.createAgentLifecycleDispatch = new CreateAgentLifecycleDispatch({
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      agentManager: this.agentManager,
      workspaceArchive: this.createWorkspaceArchive(),
      createPaseoWorktreeWorkflow: (input) => this.createPaseoWorktreeWorkflow(input),
      archiveAgentForClose: (agentId) => this.archiveAgentForClose(agentId),
      emit: (message) => this.emit(message),
      emitAgentRemove: (agentId) => this.agentUpdates.removeAgent(agentId),
      logger: this.sessionLogger,
    });
    this.providerSnapshotManager = providerSnapshotManager;
    this.agentProjector = resolveAgentProjector(options);
    this.tunnelManager = tunnelManager ?? null;
    this.scriptRuntimeStore = scriptRuntimeStore ?? null;
    this.workspaceSetupObservation = workspaceSetupObservation ?? new WorkspaceSetupObservation();
    this.unsubscribeSetupObservation = this.workspaceSetupObservation.subscribe(
      (workspaceId, snapshot, statusChanged) => {
        if (statusChanged)
          void this.emitWorkspaceUpdateForWorkspaceId(workspaceId).catch((error) =>
            this.sessionLogger.warn({ err: error, workspaceId }, "Failed to publish setup status"),
          );
        this.emitSubscribedEvent({
          type: "workspace_setup_progress",
          payload: { workspaceId, ...snapshot },
        });
      },
    );
    this.workspaceSetupRuntime = resolveWorkspaceSetupRuntime(workspaceSetupRuntime);
    this.getDaemonTcpPort = getDaemonTcpPort ?? null;
    this.getDaemonTcpHost = getDaemonTcpHost ?? null;
    this.resolveScriptHealth = resolveScriptHealth ?? null;
    this.workspaceScripts = createWorkspaceScriptsService({
      scriptRuntimeStore: this.scriptRuntimeStore,
      terminalManager: this.terminalManager,
      tunnelManager: this.tunnelManager,
      projectConfigStore: this.projectConfigStore,
      workspaceRegistry: this.workspaceRegistry,
      workspaceRuntimeStore: this.workspaceRuntimeStore,
      getDaemonTcpHost: this.getDaemonTcpHost,
      resolveScriptHealth: this.resolveScriptHealth,
      logger: this.sessionLogger,
      emit: (message) => this.emit(message),
      publishStatusUpdate: (message) => {
        if (publishScriptStatusUpdate) publishScriptStatusUpdate(message);
        else this.emit(message);
      },
      spawnWorkspaceScript,
      assertAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
      getGlobalServicePorts: () => this.daemonConfigStore.readServicePorts(),
      lifecycle: this.commandLifecycle,
    });
    this.workspaceDirectory = new WorkspaceDirectory({
      getArchivingAt: (workspaceId) => this.workspaceArchiveOperations.getArchivingAt(workspaceId),
      logger: this.sessionLogger,
      projectRegistry: this.projectRegistry,
      workspaceRegistry: this.workspaceRegistry,
      listAgentPayloads: (workspaceIds) =>
        this.listAgentPayloads({ workspaceIds, includeBackground: true, includeAncestors: true }),
      workspaceLastUserMessageTimes: (workspaceIds) =>
        this.agentDirectory.workspaceLastUserMessageTimes(workspaceIds),
      listProviderSubagentActivity: async () => this.agentManager.listProviderSubagentActivity(),
      listTerminalActivityContributions: () => this.listTerminalActivityContributions(),
      isProviderVisibleToClient: (provider) => this.isProviderVisibleToClient(provider),
      resolveWorkspaceName: (workspace, nameOptions) =>
        this.resolveWorkspaceDescriptorName(workspace, nameOptions),
      resolveWorkspaceBranch: (workspace) =>
        this.workspaceRuntimeStore.get(workspace.cwd)?.git.currentBranch ??
        workspace.branch ??
        null,
      buildWorkspaceDescriptor: (input) => this.buildWorkspaceDescriptor(input),
    });

    this.voiceSessions = new VoiceSessions(
      {
        host: {
          emit: (msg) => this.emit(msg),
          loadAgent: (agentId) =>
            ensureAgentLoaded(agentId, {
              agentManager: this.agentManager,
              agentStorage: this.agentStorage,
              logger: this.sessionLogger,
            }),
          reloadAgentSession: (agentId, overrides, reloadOptions) =>
            this.agentManager.reloadAgentSession(agentId, overrides, reloadOptions),
          rewriteClosedAgentConfig: (rewrite) =>
            this.agentManager.rewriteClosedAgentConfig(rewrite),
          sendSpokenInput: async (agentId, text) => {
            await this.handleSendAgentMessage(
              agentId,
              text,
              undefined,
              undefined,
              undefined,
              undefined,
              { spokenInput: true },
            );
          },
          interruptAgentIfRunning: (agentId) => this.interruptAgentIfRunning(agentId),
          hasActiveAgentRun: (agentId) => this.hasActiveAgentRun(agentId),
        },
        logger: this.sessionLogger,
        sessionId: this.sessionId,
        sttLanguage,
        tts,
        stt,
        voice,
        voiceBridge,
        dictation,
      },
      this.delivery,
      () => this.refreshObservationProducers(),
    );

    this.sessionLogger.trace({}, "agent.session.lifecycle.created");
  }

  updateAppVersion(appVersion: string | null): void {
    if (appVersion && appVersion !== this.appVersion) {
      this.appVersion = appVersion;
    }
  }

  updateClientCapabilities(
    capabilities: Record<string, unknown> | null,
    source?: object,
    appVersion = this.appVersion,
  ): void {
    this.clientCapabilities = parseClientCapabilities(capabilities);
    if (source) {
      this.delivery.attach(source, capabilities?.[CLIENT_CAPS.ownedSubscriptions] === true);
      this.clientSources.set(source, {
        capabilities: this.clientCapabilities,
        appVersion,
        activity: this.clientSources.get(source)?.activity ?? null,
        pushToken: this.clientSources.get(source)?.pushToken ?? null,
      });
      this.refreshObservationProducers();
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove capability-driven legacy host registration after 2027-03-09.
      if (
        !this.delivery.isModern(source) &&
        this.authorization.allowsPermission("workspace.write")
      ) {
        const host = BrowserAutomationHostCapabilitySchema.safeParse(capabilities?.browser_host);
        if (host.success && this.browserToolsBroker) {
          const request = {
            type: "browser.host.register.request" as const,
            requestId: uuidv4(),
            hostKind: host.data.hostKind,
            label: host.data.label,
            instanceId: host.data.instanceId,
            supportedCommands: host.data.supportedCommands,
          };
          void this.delivery
            .request(source, request, () => this.registerBrowserHost(request, false))
            .catch((error) =>
              this.sessionLogger.warn({ err: error }, "Failed to register legacy browser host"),
            );
        }
      }
    }
  }

  clearAgentTimelineSubscription(source: object): void {
    void this.delivery
      .detach(source)
      .catch((err) => this.sessionLogger.error({ err }, "Failed to release source subscriptions"));
    this.clientSources.delete(source);
    this.refreshObservationProducers();
    this.workspaceObservation.scheduleReconcile();
  }

  private async compareTimelineCursors(
    agentIds: string[],
    cursors: Record<string, AgentTimelineCursor>,
    source?: object,
  ): Promise<Record<string, "current" | "behind">> {
    const timelines: Record<string, "current" | "behind"> = {};
    for (const agentId of agentIds) {
      const cursor = cursors[agentId];
      if (!cursor) continue;
      const head = await this.agentManager.getLoadedTimelineHead(agentId);
      // The client holds the epoch it was sent, which for a client that cannot apply rewinds
      // changes with every retirement.
      const epoch = head ? this.wireEpoch(head.epoch, head.retirementCount, source) : null;
      timelines[agentId] =
        head && epoch === cursor.epoch && head.seq === cursor.seq ? "current" : "behind";
    }
    return timelines;
  }

  private async answerTimelineFreshness(
    agentIds: string[],
    cursors: Record<string, AgentTimelineCursor>,
    source?: object,
  ): Promise<{
    timelines: Record<string, "current" | "behind">;
    agents: Record<string, AgentSnapshotPayload>;
  }> {
    const snapshots = await Promise.all(
      agentIds.flatMap((agentId) => {
        const agent = cursors[agentId] ? this.agentManager.getAgent(agentId) : null;
        return agent ? [this.buildAgentPayload(agent)] : [];
      }),
    );
    // Compared after the await, so a row appended while reading the snapshots answers behind.
    const timelines = await this.compareTimelineCursors(agentIds, cursors, source);
    const agents: Record<string, AgentSnapshotPayload> = {};
    for (const snapshot of snapshots) {
      if (timelines[snapshot.id] === "current") agents[snapshot.id] = snapshot;
    }
    return { timelines, agents };
  }

  private async handleAgentTimelineSubscription(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.set_subscription.request" }>,
    source?: object,
  ): Promise<void> {
    const agentIds = [...new Set(msg.agentIds)].sort();
    // Attach before comparing: a row appended after the answer reaches this owner live.
    const { owner, sentAgentIds } = this.subscribeAgentTimelines(agentIds);
    const freshness = msg.cursors
      ? await this.answerTimelineFreshness(agentIds, msg.cursors, source)
      : null;
    // The client drops messages for a subscription it has not been told about, so a chat sent
    // something before this answer has to fetch it. Nothing may await between here and the answer.
    for (const agentId of sentAgentIds) {
      if (freshness?.timelines[agentId] !== "current") continue;
      freshness.timelines[agentId] = "behind";
      delete freshness.agents[agentId];
    }
    this.emitForSource(
      {
        type: "agent.timeline.set_subscription.response",
        payload: {
          agentIds,
          requestId: msg.requestId,
          subscriptionId: owner.responseId,
          ...freshness,
        },
      },
      source,
    );
  }

  private subscribeAgentTimelines(agentIds: string[]): TimelineSubscription {
    const owner = this.delivery.begin(
      "timelines",
      undefined,
      (id) => {
        this.timelineSubscriptions.delete(id);
        this.refreshObservationProducers();
        this.workspaceObservation.scheduleReconcile();
      },
      "timelines",
      {
        allow: () =>
          !this.authorization.hasScope() ||
          agentIds.every((id) => this.scopeResolver.allowsAgentIdSync(id)),
      },
    );
    const subscription: TimelineSubscription = {
      owner,
      agentIds: new Set(agentIds),
      sentAgentIds: new Set(),
    };
    this.timelineSubscriptions.set(owner.id, subscription);
    this.refreshObservationProducers();
    this.workspaceObservation.scheduleReconcile({ immediate: true });
    return subscription;
  }

  private sendToTimelineSubscription(
    subscription: TimelineSubscription,
    agentId: string,
    message: SessionOutboundMessage,
  ): void {
    subscription.sentAgentIds.add(agentId);
    subscription.owner.emit(message);
  }

  // COMPAT(timelineItemCapabilities): plugin items added in v0.8.0, notifications in v0.7.2,
  // provider switches in v0.18.0. Remove each gate after its client floor advances.
  private supportsTimelineItem(item: { type: string }, source?: object): boolean {
    let capability: ClientCapability;
    if (item.type === "notification") capability = CLIENT_CAPS.timelineNotifications;
    else if (item.type === "plugin") capability = CLIENT_CAPS.pluginTimelineItems;
    else if (item.type === "provider_switch") capability = CLIENT_CAPS.timelineProviderSwitches;
    else return true;
    return source ? this.supportsForSource(capability, source) : this.supports(capability);
  }

  private forwardAgentStream(
    event: Extract<AgentManagerEvent, { type: "agent_stream" }>,
    serializedEvent: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"]["event"],
  ): void {
    const attention = serializedEvent.type === "attention_required";
    if (attention) {
      this.emit({
        type: "agent_attention_required",
        payload: {
          agentId: event.agentId,
          reason: serializedEvent.reason,
          timestamp: serializedEvent.timestamp,
          shouldNotify: serializedEvent.shouldNotify,
          ...(serializedEvent.notification ? { notification: serializedEvent.notification } : {}),
        },
      });
    }
    const payload = this.buildAgentStreamPayload(event, serializedEvent);
    const messageFor = (source?: object): SessionOutboundMessage => ({
      type: "agent_stream",
      payload:
        payload.epoch === undefined
          ? payload
          : {
              ...payload,
              epoch: this.wireEpoch(payload.epoch, event.retirementCount ?? 0, source),
            },
    });
    for (const subscription of this.timelineSubscriptions.values()) {
      const source = subscription.owner.source;
      if (!subscription.agentIds.has(event.agentId)) continue;
      if (
        attention &&
        (this.delivery.isModern(source) ||
          this.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, source))
      )
        continue;
      if (
        serializedEvent.type === "timeline" &&
        !this.supportsTimelineItem(serializedEvent.item, source)
      )
        continue;
      this.sendToTimelineSubscription(subscription, event.agentId, messageFor(source));
    }
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit timeline delivery after 2027-03-09.
    for (const [source, { capabilities }] of this.clientSources) {
      if (this.delivery.isModern(source) || capabilities.has(CLIENT_CAPS.selectiveAgentTimeline))
        continue;
      if (
        serializedEvent.type === "timeline" &&
        !this.supportsTimelineItem(serializedEvent.item, source)
      )
        continue;
      const alreadyDelivered = [...this.timelineSubscriptions.values()].some(
        (subscription) =>
          subscription.owner.source === source && subscription.agentIds.has(event.agentId),
      );
      if (!alreadyDelivered) this.onMessageToSource?.(source, messageFor(source));
    }
    if (
      this.clientSources.size === 0 &&
      !this.supports(CLIENT_CAPS.selectiveAgentTimeline) &&
      this.timelineSubscriptions.size === 0
    )
      this.emit(messageFor());
  }

  // COMPAT(timelineRewindOperations): added in v0.18.0, remove after 2027-05-25 with
  // ./session/legacy-rewind-epoch. A client that cannot apply rewinds sees each one as a new epoch.
  private appliesRewinds(source?: object): boolean {
    return source
      ? this.supportsForSource(CLIENT_CAPS.timelineRewindOperations, source)
      : this.supports(CLIENT_CAPS.timelineRewindOperations);
  }

  private wireEpoch(epoch: string, retirementCount: number, source?: object): string {
    return this.appliesRewinds(source) ? epoch : legacyWireEpoch(epoch, retirementCount);
  }

  private readWireCursor(
    cursor: { epoch: string; seq: number },
    source?: object,
  ): AgentTimelineCursor {
    return this.appliesRewinds(source) ? cursor : readLegacyWireCursor(cursor);
  }

  supports(capability: ClientCapability): boolean {
    const source = this.delivery.currentSource;
    return source
      ? this.supportsForSource(capability, source)
      : this.clientCapabilities.has(capability);
  }

  supportsForSource(capability: ClientCapability, source: object): boolean {
    return (
      this.clientSources.get(source)?.capabilities.has(capability) ??
      this.clientCapabilities.has(capability)
    );
  }

  emitProjectUpdate(update: ProjectUpdate): Promise<void> {
    if (!this.wantsEvent("project.update")) return Promise.resolve();
    const queued = this.projectUpdateQueue
      .catch(() => undefined)
      .then(() => this.publishProjectUpdate(update));
    this.projectUpdateQueue = queued;
    return queued;
  }

  private async publishProjectUpdate(update: ProjectUpdate): Promise<void> {
    if (!this.wantsEvent("project.update")) return;
    const projectedPayload =
      update.kind === "upsert"
        ? { kind: "upsert" as const, project: await this.buildProjectDescriptor(update.project) }
        : update;
    if (!this.wantsEvent("project.update")) return;
    const message: SessionOutboundMessage = {
      type: "project.update",
      payload: this.directorySync.sequenceProjectUpdate(projectedPayload, true),
    };
    this.emit(message);
  }

  async emitWorkspaceUpdateForWorkspaceId(workspaceId: string): Promise<void> {
    await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
  }

  private async emitCreatedWorkspaceUpdate(
    workspace: WorkspaceDescriptorPayload,
    optimisticStatus?: WorkspaceDescriptorPayload["status"],
  ): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.size > 0) {
      await this.emitWorkspaceUpdatesForWorkspaceIds(
        [workspace.id],
        optimisticStatus ? { optimisticStatus } : undefined,
      );
      return;
    }
    // COMPAT(workspaceCreateCausalUpdate): added in v0.1.106, remove after 2027-01-12.
    // Older clients create before subscribing and require the causal update beside the response.
    if (workspace.background) return;
    this.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: optimisticStatus ? { ...workspace, status: optimisticStatus } : workspace,
      },
    });
  }

  private readonly publishWorkspaceArchiveUpdates = (
    workspaceIds: Iterable<string>,
  ): Promise<void> =>
    this.onWorkspaceArchiveUpdate?.(workspaceIds) ??
    this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds);

  async emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void> {
    await this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds);
  }

  async syncWorkspaceGitObserversForExternalWorkspaceIds(
    workspaceIds: Iterable<string>,
  ): Promise<void> {
    if (!this.delivery.hasDemand("workspaces") && !this.wantsEvent("checkout_status_update"))
      return;
    await this.workspaceObservation.reconcileNow();
    await Promise.all(
      Array.from(new Set(workspaceIds)).map(async (workspaceId) => {
        const workspace = await this.workspaceRegistry.get(workspaceId);
        if (
          workspace &&
          !workspace.archivedAt &&
          this.workspaceObservation.isObservingGitCwd(workspace.cwd)
        ) {
          // Reconciliation read Git before this session started observing, so the observer has
          // no change to report. A directory that just became Git still needs its status.
          await this.publishCurrentCheckoutStatus(workspace, { force: false });
        }
      }),
    );
  }

  private async publishCurrentCheckoutStatus(
    workspace: PersistedWorkspaceRecord,
    options: { force: boolean },
  ): Promise<void> {
    if (workspace.kind === "directory" || !this.wantsEvent("checkout_status_update")) return;
    const snapshot = await this.workspaceGitService.getSnapshot(workspace.cwd, {
      includeForge: false,
    });
    this.checkoutSession.emitStatusUpdate(workspace.cwd, snapshot, options);
  }

  async warmWorkspaceGitDataForWorkspace(workspace: PersistedWorkspaceRecord): Promise<void> {
    if (!workspace.background) {
      this.workspaceObservation.touchWorkspace(workspace.workspaceId);
    }
    await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
    await this.workspaceObservation.reconcileNow();
  }

  async refreshRecoveredWorkspaceForExternalMutation(
    workspace: PersistedWorkspaceRecord,
  ): Promise<void> {
    try {
      await this.agentUpdates.flushPendingUpdates();
      if (!workspace.background) {
        this.workspaceObservation.touchWorkspace(workspace.workspaceId);
      }
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
      await this.workspaceObservation.reconcileNow();
      // Recovery can refresh Git before this session starts observing again.
      // Publish the current status to replace any read made while archived.
      if (this.workspaceObservation.isObservingGitCwd(workspace.cwd)) {
        await this.publishCurrentCheckoutStatus(workspace, { force: true });
      }
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: workspace.workspaceId },
        "Failed to warm git observer after workspace recovery",
      );
      try {
        await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
      } catch (emitError) {
        this.sessionLogger.warn(
          { err: emitError, workspaceId: workspace.workspaceId },
          "Failed to emit workspace update after recovery",
        );
      }
    }
  }

  /**
   * Get the client's current activity state
   */
  private currentClientMetadata() {
    const source = this.delivery.currentSource;
    if (!source) throw new Error("Client control has no source");
    let metadata = this.clientSources.get(source);
    if (!metadata) {
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove socketless legacy session adapter after 2027-03-09.
      metadata = {
        capabilities: this.clientCapabilities,
        appVersion: this.appVersion,
        activity: null,
        pushToken: null,
      };
      this.clientSources.set(source, metadata);
    }
    return metadata;
  }

  public getClientActivity(source = this.delivery.currentSource): ClientActivity | null {
    return source ? (this.clientSources.get(source)?.activity ?? null) : null;
  }

  private getFocusedAgentSelectionForCwd(cwd: string):
    | {
        provider?: string | null;
        model?: string | null;
        thinkingOptionId?: string | null;
      }
    | undefined {
    const focusedAgentId = this.getClientActivity()?.focusedAgentId;
    if (!focusedAgentId) {
      return undefined;
    }

    const agent = this.agentManager.getAgent(focusedAgentId);
    if (!agent || agent.cwd !== cwd) {
      return undefined;
    }

    return {
      provider: agent.provider,
      model: agent.runtimeInfo?.model ?? agent.config.model ?? null,
      thinkingOptionId:
        agent.runtimeInfo?.thinkingOptionId ?? agent.config.thinkingOptionId ?? null,
    };
  }

  private getFocusedOrFallbackAgentSelectionForCwd(
    cwd: string,
    fallback?: {
      provider?: string | null;
      model?: string | null;
      thinkingOptionId?: string | null;
    },
  ):
    | {
        provider?: string | null;
        model?: string | null;
        thinkingOptionId?: string | null;
      }
    | undefined {
    const focused = this.getFocusedAgentSelectionForCwd(cwd);
    if (focused) {
      return focused;
    }
    if (!fallback?.provider) {
      return undefined;
    }
    return {
      provider: fallback.provider,
      model: fallback.model ?? null,
      thinkingOptionId: fallback.thinkingOptionId ?? null,
    };
  }

  private getAgentSelectionFromSnapshot(
    config: {
      provider: string;
      model?: string | null;
      thinkingOptionId?: string | null;
    },
    runtimeInfo?: {
      model?: string | null;
      thinkingOptionId?: string | null;
    },
  ) {
    return {
      provider: config.provider,
      model: runtimeInfo?.model ?? config.model ?? null,
      thinkingOptionId: runtimeInfo?.thinkingOptionId ?? config.thinkingOptionId ?? null,
    };
  }

  private readStructuredGenerationDaemonConfig(): StructuredGenerationDaemonConfig {
    return {
      metadataGeneration: this.daemonConfigStore.get().metadataGeneration,
    };
  }

  public getRuntimeMetrics(): SessionRuntimeMetrics {
    const terminalMetrics = this.terminalController.getMetrics();
    const workspaceGitMetrics = this.workspaceObservation.getMetrics();
    return {
      terminalDirectorySubscriptionCount: terminalMetrics.directorySubscriptionCount,
      terminalSubscriptionCount: terminalMetrics.streamSubscriptionCount,
      workspaceGitWatchedDirectoryCount: workspaceGitMetrics.watchedDirectoryCount,
      workspaceGitWorkspaceRecordCount: workspaceGitMetrics.workspaceRecordCount,
      workspaceGitSubscriptionCount: workspaceGitMetrics.subscriptionCount,
      inflightRequests: this.inflightRequests,
      peakInflightRequests: this.peakInflightRequests,
    };
  }

  public emitServerMessage(message: SessionOutboundMessage): void {
    this.emit(message);
  }

  /**
   * Send initial state to client after connection
   */
  public async sendInitialState(): Promise<void> {
    // No unsolicited agent list hydration. Callers must use fetch_agents_request.
  }

  /**
   * Interrupt the agent's active run so the next prompt starts a fresh turn.
   * Returns once the manager confirms the stream has been cancelled.
   */
  private async interruptAgentIfRunning(agentId: string): Promise<void> {
    const snapshot = this.agentManager.getAgent(agentId);
    if (!snapshot) {
      this.sessionLogger.trace({ agentId }, "agent.session.interrupt.not_found");
      throw new Error(`Agent ${agentId} not found`);
    }

    const hasInFlightRun = this.agentManager.hasInFlightRun(agentId);
    if (!hasInFlightRun) {
      this.sessionLogger.trace(
        {
          agentId,
          provider: snapshot.provider,
          lifecycle: snapshot.lifecycle,
          hasInFlightRun,
        },
        "agent.session.interrupt.skip_not_running",
      );
      return;
    }

    this.sessionLogger.debug(
      { agentId, lifecycle: snapshot.lifecycle, hasInFlightRun },
      "interruptAgentIfRunning: interrupting",
    );

    const t0 = Date.now();
    const cancellation = await this.agentManager.cancelAgentRun(agentId);
    this.sessionLogger.debug(
      { agentId, cancellation: cancellation.status, durationMs: Date.now() - t0 },
      "interruptAgentIfRunning: cancelAgentRun completed",
    );
    if (cancellation.status === "refused") {
      this.sessionLogger.warn(
        { agentId },
        "interruptAgentIfRunning: reported running but no active run was cancelled",
      );
      throw new AgentRunCancellationError(agentId, "stop");
    }
  }

  private hasActiveAgentRun(agentId: string | null): boolean {
    if (!agentId) {
      return false;
    }
    return this.agentManager.hasInFlightRun(agentId);
  }

  private handleAgentRunError(agentId: string, error: unknown, context: string): void {
    const message = errorToFriendlyMessage(error);
    this.sessionLogger.error({ err: error, agentId, context }, `${context} for agent ${agentId}`);
    this.emit({
      type: "activity_log",
      payload: {
        id: uuidv4(),
        timestamp: new Date(),
        type: "error",
        content: `${context}: ${message}`,
      },
    });
  }

  /**
   * Subscribe to AgentManager events and forward them to the client
   */
  private refreshObservationProducers(): void {
    const legacy = this.delivery.hasLegacySources();
    const workspaces =
      legacy || this.delivery.hasDemand("workspaces") || this.wantsEvent("checkout_status_update");
    const agents =
      workspaces ||
      this.delivery.hasDemand("agents") ||
      this.delivery.hasDemand("timelines") ||
      this.voiceSessions.hasDemand ||
      this.wantsEvent("agent_attention_required") ||
      this.wantsEvent("agent_permission_request") ||
      this.wantsEvent("agent_permission_resolved") ||
      this.wantsEvent("agent.provider_subagents.update") ||
      this.wantsEvent("agent.background_work.update");
    if (agents && !this.unsubscribeAgentEvents) this.subscribeToAgentEvents();
    if (!agents) {
      this.unsubscribeAgentEvents?.();
      this.unsubscribeAgentEvents = null;
    }
    this.refreshWorkspaceProducers(workspaces);
    this.refreshCatalogProducers(legacy);
  }

  private refreshWorkspaceProducers(observing: boolean): void {
    if (observing) {
      this.subscribeWorkspaceProducers();
    } else {
      this.unsubscribeWorkspaceProducers();
    }
  }

  private subscribeWorkspaceProducers(): void {
    this.unsubscribeProjectMutations ??=
      this.projectRegistry.subscribeToMutations?.((mutation) =>
        this.enqueueRegistryMutation(() => this.handleProjectMutation(mutation)),
      ) ?? null;
    this.unsubscribeWorkspaceMutations ??=
      this.workspaceRegistry.subscribeToMutations?.((mutation) =>
        this.enqueueRegistryMutation(() => this.handleWorkspaceMutation(mutation)),
      ) ?? null;
    this.unsubscribeBeforeWorkspacePublish ??=
      this.workspaceRegistry.subscribeBeforePublish?.(() =>
        this.agentUpdates.flushPendingUpdates(),
      ) ?? null;
    this.unsubscribeTerminalWorkspaceContributionEvents ??=
      this.terminalManager?.subscribeTerminalWorkspaceContributionChanged((event) => {
        this.workspaceObservation.scheduleReconcile();
        void this.emitWorkspaceUpdateForTerminalContribution(event).catch((error) =>
          this.sessionLogger.warn(
            { err: error, terminalId: event.terminalId },
            "Failed to emit workspace terminal contribution",
          ),
        );
      }) ?? null;
    this.unsubscribeProjectConfigChanges ??= this.projectConfigStore.onChanged((repoRoot) => {
      if (this.workspaceObservation.isObservingCwd(repoRoot)) {
        return;
      }
      void this.emitWorkspaceUpdateForCwd(repoRoot).catch((error) =>
        this.sessionLogger.warn(
          { err: error, cwd: repoRoot },
          "Failed to emit workspace update after shared paseo.json change",
        ),
      );
    });
  }

  private unsubscribeWorkspaceProducers(): void {
    this.unsubscribeProjectMutations?.();
    this.unsubscribeProjectMutations = null;
    this.unsubscribeWorkspaceMutations?.();
    this.unsubscribeWorkspaceMutations = null;
    this.unsubscribeBeforeWorkspacePublish?.();
    this.unsubscribeBeforeWorkspacePublish = null;
    this.unsubscribeTerminalWorkspaceContributionEvents?.();
    this.unsubscribeTerminalWorkspaceContributionEvents = null;
    this.unsubscribeProjectConfigChanges?.();
    this.unsubscribeProjectConfigChanges = null;
  }

  private refreshCatalogProducers(legacy: boolean): void {
    this.hubExecutionController?.setObserving(
      legacy ||
        this.wantsEvent("hub.execution.agent.update") ||
        this.wantsEvent("hub.execution.agent.stream"),
    );
    if (this.wantsEvent("providers_snapshot_update")) this.providerCatalogSession.start();
    else this.providerCatalogSession.dispose();
    if (
      legacy ||
      this.wantsEvent("status.plugin_catalog_changed") ||
      this.wantsEvent("status.plugin_settings_changed")
    )
      this.unsubscribePluginChanges ??= this.subscribeToPluginChanges(this.pluginRuntime);
    else {
      this.unsubscribePluginChanges?.();
      this.unsubscribePluginChanges = null;
    }
    if (this.wantsEvent("status.usage_report_changed"))
      this.unsubscribeUsageReports ??=
        this.pluginRuntime?.subscribeUsageReports?.((report) => {
          this.emit({ type: "status", payload: { status: "usage_report_changed", report } });
        }) ?? null;
    else {
      this.unsubscribeUsageReports?.();
      this.unsubscribeUsageReports = null;
    }
  }

  private enqueueRegistryMutation(handleMutation: () => Promise<void>): Promise<void> {
    const next = this.registryMutationQueue.then(handleMutation);
    this.registryMutationQueue = next.catch(() => {});
    return next;
  }

  private async handleWorkspaceMutation(mutation: WorkspaceMutation): Promise<void> {
    try {
      if (this.isCleanedUp) {
        return;
      }
      const removedOrArchived =
        mutation.kind === "archive" ||
        mutation.kind === "remove" ||
        Boolean(mutation.workspace?.archivedAt);
      if (removedOrArchived) {
        this.workspaceObservation.forgetWorkspace(mutation.workspaceId);
      }
      if (this.isCleanedUp) {
        return;
      }
      await this.agentUpdates.flushPendingUpdates();
      await this.emitWorkspaceUpdatesForWorkspaceIds(
        [mutation.workspaceId],
        mutation.expectsInitialAgent ? { optimisticStatus: "running" } : undefined,
      );
      if (this.isCleanedUp) {
        return;
      }
      // Not awaited: the registry write resolves only after every session's listener, and clients
      // already have the update. An observation pass can take as long as its slowest read.
      this.workspaceObservation.scheduleReconcile({ immediate: true });
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: mutation.workspaceId, mutationKind: mutation.kind },
        "Failed to apply workspace mutation to session",
      );
    }
  }

  private async handleProjectMutation(mutation: ProjectMutation): Promise<void> {
    for (const subscription of this.workspaceUpdatesSubscriptions.values()) {
      await this.handleProjectMutationForSubscription(mutation, subscription);
    }
  }

  private async handleProjectMutationForSubscription(
    mutation: ProjectMutation,
    subscription: WorkspaceUpdatesSubscriptionState,
  ): Promise<void> {
    try {
      if (this.isCleanedUp) {
        return;
      }
      const projectWorkspaceIds = (await this.workspaceRegistry.listActive())
        .filter(
          (workspace) =>
            workspace.projectId === mutation.projectId &&
            !this.workspaceRegistry.isBroadcastDeferred?.(workspace.workspaceId),
        )
        .map((workspace) => workspace.workspaceId);

      if (mutation.kind === "remove") {
        // Archived workspaces can still represent an empty project in this subscription.
        for (const [workspaceId, update] of subscription.lastEmittedByWorkspaceId) {
          const projectId =
            update.kind === "upsert" ? update.workspace.projectId : update.emptyProject?.projectId;
          if (projectId === mutation.projectId && !projectWorkspaceIds.includes(workspaceId)) {
            projectWorkspaceIds.push(workspaceId);
          }
        }
        const visibleWorkspaceIds = projectWorkspaceIds.filter((workspaceId) => {
          const lastEmitted = subscription.lastEmittedByWorkspaceId.get(workspaceId);
          return (
            lastEmitted?.kind === "upsert" ||
            (lastEmitted?.kind === "remove" &&
              lastEmitted.emptyProject?.projectId === mutation.projectId)
          );
        });
        let updateIds = visibleWorkspaceIds;
        if (
          updateIds.length === 0 &&
          subscription.visibleEmptyProjectIds?.has(mutation.projectId)
        ) {
          updateIds = [mutation.projectId];
        }
        if (updateIds.length === 0) {
          return;
        }
        for (const workspaceId of projectWorkspaceIds) {
          this.workspaceObservation.forgetWorkspace(workspaceId);
        }
        await this.enqueueWorkspaceUpdates(new Set(updateIds), subscription, {
          removedProjectId: mutation.projectId,
        });
        return;
      }

      if (mutation.kind === "archive" || mutation.project?.archivedAt) {
        for (const workspaceId of projectWorkspaceIds) {
          this.workspaceObservation.forgetWorkspace(workspaceId);
        }
      }
      await this.enqueueWorkspaceUpdates(new Set(projectWorkspaceIds), subscription, undefined);
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, projectId: mutation.projectId, mutationKind: mutation.kind },
        "Failed to apply project mutation to session",
      );
    }
  }

  private supportsSubagentTimelineItem(
    item: AgentTimelineFetchResult["rows"][number]["item"],
    source?: object,
  ): boolean {
    // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove gate after 2027-03-14.
    const supportsProjection = source
      ? this.supportsForSource(CLIENT_CAPS.projectedSubagentTimeline, source)
      : this.supports(CLIENT_CAPS.projectedSubagentTimeline);
    return supportsProjection && this.supportsTimelineItem(item, source);
  }

  private forwardProviderSubagentUpdate(
    update: Extract<AgentManagerEvent, { type: "provider_subagent" }>["event"],
  ): void {
    let message: SessionOutboundMessage;
    if (update.type === "upsert") {
      message = {
        type: "agent.provider_subagents.update",
        payload: { kind: "upsert", subagent: update.subagent },
      };
    } else if (update.type === "timeline") {
      message = {
        type: "agent.provider_subagents.update",
        payload: {
          kind: "timeline",
          parentAgentId: update.parentAgentId,
          subagentId: update.subagentId,
          provider: update.provider,
          item: update.row.item,
          timestamp: update.row.timestamp,
          seq: update.row.seq,
          epoch: update.epoch,
        },
      };
    } else {
      message = {
        type: "agent.provider_subagents.update",
        payload: {
          kind: "remove",
          parentAgentId: update.parentAgentId,
          subagentId: update.subagentId,
        },
      };
    }

    const parentAgentId =
      update.type === "upsert" ? update.subagent.parentAgentId : update.parentAgentId;
    const projectlessState = this.resolveAgentWorkspaceProjectlessState(parentAgentId);
    if (projectlessState === "unknown" && this.hasAnyLegacyProjectlessSource()) {
      void this.emitProviderSubagentAfterLookup(parentAgentId, update, message);
      return;
    }
    this.deliverProviderSubagentUpdate(update, message, projectlessState === true);
  }

  private async emitProviderSubagentAfterLookup(
    parentAgentId: string,
    update: ProviderSubagentManagerEvent,
    message: SessionOutboundMessage,
  ): Promise<void> {
    const projectless = await this.resolveAgentWorkspaceProjectless(parentAgentId);
    if (!this.isCleanedUp) {
      this.deliverProviderSubagentUpdate(update, message, projectless);
    }
  }

  private shouldDeliverProviderSubagentToSource(
    update: ProviderSubagentManagerEvent,
    isProjectlessAgent: boolean,
    source?: object,
  ): boolean {
    const allowsProjectless = source
      ? this.supportsForSource(CLIENT_CAPS.projectlessWorkspaces, source)
      : this.supports(CLIENT_CAPS.projectlessWorkspaces);
    if (isProjectlessAgent && !allowsProjectless) return false;
    return update.type !== "timeline" || this.supportsSubagentTimelineItem(update.row.item, source);
  }

  private projectProviderSubagentMessageForSource(
    update: ProviderSubagentManagerEvent,
    message: SessionOutboundMessage,
    source?: object,
  ): SessionOutboundMessage {
    if (update.type !== "upsert" || update.subagent.archivedAt == null) {
      return message;
    }
    const supportsArchive = source
      ? this.supportsForSource(CLIENT_CAPS.providerSubagentArchive, source)
      : this.supports(CLIENT_CAPS.providerSubagentArchive);
    if (supportsArchive) {
      return message;
    }
    return {
      type: "agent.provider_subagents.update",
      payload: {
        kind: "remove",
        parentAgentId: update.subagent.parentAgentId,
        subagentId: update.subagent.id,
      },
    };
  }

  private deliverProviderSubagentUpdate(
    update: ProviderSubagentManagerEvent,
    message: SessionOutboundMessage,
    isProjectlessAgent: boolean,
  ): void {
    const delivered = new Set<object>();
    for (const subscription of this.eventSubscriptions.values()) {
      if (!subscription.events.has("agent.provider_subagents.update")) continue;
      if (
        !this.shouldDeliverProviderSubagentToSource(
          update,
          isProjectlessAgent,
          subscription.owner.source,
        )
      )
        continue;
      subscription.owner.emit(
        this.projectProviderSubagentMessageForSource(update, message, subscription.owner.source),
      );
      delivered.add(subscription.owner.source);
    }
    if (this.clientSources.size === 0 || !this.onMessageToSource) {
      if (
        this.supports(CLIENT_CAPS.providerSubagents) &&
        this.shouldDeliverProviderSubagentToSource(update, isProjectlessAgent)
      ) {
        this.emit(this.projectProviderSubagentMessageForSource(update, message));
      }
      return;
    }
    for (const [source, { capabilities }] of this.clientSources) {
      if (
        delivered.has(source) ||
        this.delivery.isModern(source) ||
        !capabilities.has(CLIENT_CAPS.providerSubagents) ||
        !this.shouldDeliverProviderSubagentToSource(update, isProjectlessAgent, source)
      )
        continue;
      this.onMessageToSource(
        source,
        this.projectProviderSubagentMessageForSource(update, message, source),
      );
    }
  }

  private subscribeToAgentEvents(): void {
    if (this.unsubscribeAgentEvents) {
      this.unsubscribeAgentEvents();
    }

    this.unsubscribeAgentEvents = this.agentManager.subscribe(
      (event) => {
        if (event.type === "timeline_retirement") {
          this.deliverTimelineRetirement(event, this.rewindInitiators.get(event.agentId)).catch(
            (error) => {
              this.sessionLogger.error(
                { err: error, agentId: event.agentId },
                "Failed to deliver timeline retirement",
              );
            },
          );
          return;
        }

        if (event.type === "agent_removed") {
          if (event.internal) return;
          this.workspaceObservation.onAgentRemoved(event.agentId);
          void this.agentUpdates
            .removeAgent(event.agentId)
            .then(() => {
              if (event.workspaceId)
                return this.emitWorkspaceUpdateForWorkspaceId(event.workspaceId);
              return undefined;
            })
            .catch((error) => {
              this.sessionLogger.error(
                { err: error, agentId: event.agentId },
                "Failed to emit agent removal",
              );
            });
          return;
        }

        if (event.type === "stored_agent_updated") {
          this.handleStoredAgentUpdated(event.record);
          return;
        }

        if (event.type === "agent_state") {
          this.sessionLogger.trace(
            {
              agentId: event.agent.id,
              provider: event.agent.provider,
              providerSessionId: event.agent.persistence?.sessionId ?? undefined,
              turnId: event.agent.activeForegroundTurnId ?? undefined,
              lifecycle: event.agent.lifecycle,
            },
            "agent.session.forward_update",
          );
          this.workspaceObservation.onAgentState({
            id: event.agent.id,
            workspaceId: event.agent.workspaceId,
            cwd: event.agent.cwd,
            internal: event.agent.internal,
            background: event.agent.background,
            lifecycle: event.agent.lifecycle,
            pendingPermissionCount: event.agent.pendingPermissions?.size ?? 0,
            requiresAttention: event.agent.attention?.requiresAttention === true,
            attentionReason: event.agent.attention?.requiresAttention
              ? event.agent.attention.attentionReason
              : null,
          });
          void this.agentUpdates.forwardLiveAgent(event.agent);
          return;
        }

        if (event.type === "provider_subagent") {
          this.workspaceObservation.scheduleReconcile();
          this.forwardProviderSubagent(event.event);
          return;
        }

        if (event.type === "background_work") {
          this.workspaceObservation.scheduleReconcile();
          void this.forwardBackgroundWork(event.agentId).catch((error) =>
            this.sessionLogger.error(
              { err: error, agentId: event.agentId },
              "Failed to emit background work update",
            ),
          );
          return;
        }

        if (event.type === "waiting_on") {
          this.workspaceObservation.scheduleReconcile();
          void this.forwardAgentUpdate(event.agentId).catch((error) =>
            this.sessionLogger.error(
              { err: error, agentId: event.agentId },
              "Failed to emit waiting-on update",
            ),
          );
          return;
        }

        const serializedEvent = serializeAgentStreamEvent(event.event);
        if (!serializedEvent) {
          return;
        }
        this.sessionLogger.trace(
          {
            agentId: event.agentId,
            provider: event.event.provider,
            turnId: getAgentStreamEventTurnId(event.event),
            seq: event.seq,
            epoch: event.epoch,
            event: event.event,
          },
          "agent.session.forward_stream",
        );

        // An internal agent streams only to clients subscribed to it by id;
        // session-wide prompts would surface it everywhere.
        const internal = this.agentManager.getAgent(event.agentId)?.internal === true;
        const streamEventWithTimestamp =
          event.timestamp !== undefined ? event : { ...event, timestamp: new Date().toISOString() };
        this.agentUpdates.runAfterUpdates(event.agentId, () => {
          if (this.isCleanedUp) return;
          this.forwardAgentStream(streamEventWithTimestamp, serializedEvent);

          if (event.event.type === "permission_requested" && !internal) {
            this.emit({
              type: "agent_permission_request",
              payload: {
                agentId: event.agentId,
                request: event.event.request,
              },
            });
          } else if (event.event.type === "permission_resolved") {
            // A provider event is not the outcome of whichever request is currently running.
            this.emitSubscribedEvent({
              type: "agent_permission_resolved",
              payload: {
                agentId: event.agentId,
                requestId: event.event.requestId,
                resolution: event.event.resolution,
              },
            });
          }
        });

        // Title updates may be applied asynchronously after agent creation.
      },
      // Internal agents flow through so exact-id subscribers and opted-in
      // listings see them; everything else above filters them out.
      { replayState: false, includeInternal: true },
    );
  }

  private handleStoredAgentUpdated(record: StoredAgentRecord): void {
    const attention = projectStoredAttention(record);
    this.workspaceObservation.onAgentState({
      id: record.id,
      workspaceId: record.workspaceId,
      cwd: record.cwd,
      internal: record.internal,
      background: record.background,
      lifecycle: record.archivedAt ? "closed" : record.lastStatus,
      pendingPermissionCount: 0,
      requiresAttention: attention.requiresAttention,
      attentionReason: attention.attentionReason,
    });
    void this.agentUpdates.forwardStoredAgent(record);
  }

  private forwardProviderSubagent(event: ProviderSubagentManagerEvent): void {
    const parentAgentId =
      event.type === "upsert" ? event.subagent.parentAgentId : event.parentAgentId;
    if (this.agentManager.getAgent(parentAgentId)?.internal) return;
    this.emitProviderSubagentWorkspaceUpdate(event);
    this.forwardProviderSubagentUpdate(event);
  }

  private async forwardAgentUpdate(agentId: string): Promise<void> {
    const target = await this.resolveVisibleAgent(agentId);
    if ("error" in target) return;
    const { agent, record } = target;
    if (agent) await this.agentUpdates.forwardLiveAgent(agent);
    else if (record) await this.agentUpdates.forwardStoredAgent(record);
  }

  private async forwardBackgroundWork(agentId: string): Promise<void> {
    const target = await this.resolveVisibleAgent(agentId);
    if ("error" in target) return;
    const { agent, record } = target;
    // The inventory may have changed while resolving a dormant agent.
    const items = this.agentManager.getAgentBackgroundWorkSummary(agentId)
      ? this.agentManager.listAgentBackgroundWork(agentId)
      : [];
    this.emit({
      type: "agent.background_work.update",
      payload: { agentId, items: this.projectBackgroundWorkItems(items) },
    });
    if (agent) await this.agentUpdates.forwardLiveAgent(agent);
    else if (record) await this.agentUpdates.forwardStoredAgent(record);
  }

  private projectBackgroundWorkItems(items: AgentBackgroundWorkItem[]): AgentBackgroundWorkItem[] {
    if (
      this.authorization.allowsPermission("automation.manage") &&
      this.authorization.allowsInbound({ type: "agent.background_work.stop.request" })
    ) {
      return items;
    }
    return items.map((item) => {
      if (!isDaemonBackgroundWorkItem(item)) return item;
      const { canStop: _canStop, stopToken: _stopToken, ...visible } = item;
      return visible;
    });
  }

  private emitProviderSubagentWorkspaceUpdate(event: ProviderSubagentManagerEvent): void {
    if (event.type === "timeline") {
      return;
    }
    const parentAgentId =
      event.type === "upsert" ? event.subagent.parentAgentId : event.parentAgentId;
    const parent = this.agentManager.getAgent(parentAgentId);
    if (!parent?.workspaceId) {
      return;
    }
    void this.emitWorkspaceUpdateForWorkspaceId(parent.workspaceId).catch((error) => {
      this.sessionLogger.error(
        { err: error, parentAgentId, workspaceId: parent.workspaceId },
        "Failed to emit provider subagent workspace update",
      );
    });
  }

  private buildAgentStreamPayload(
    event: Extract<AgentManagerEvent, { type: "agent_stream" }>,
    serializedEvent: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"]["event"],
  ): Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"] {
    return {
      agentId: event.agentId,
      event: serializedEvent,
      timestamp: event.timestamp ?? new Date().toISOString(),
      ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
      ...(typeof event.epoch === "string" ? { epoch: event.epoch } : {}),
    };
  }

  private async enrichAgentPayload(payload: AgentSnapshotPayload): Promise<AgentSnapshotPayload> {
    return this.withAgentRecord({
      payload,
      storedRecord: await this.agentStorage.get(payload.id),
    });
  }

  private withAgentRecord(input: {
    payload: AgentSnapshotPayload;
    storedRecord: StoredAgentRecord | null;
  }): AgentSnapshotPayload {
    const { payload, storedRecord } = input;
    payload.title = storedRecord?.title ?? null;
    payload.archivedAt = storedRecord?.archivedAt ?? null;
    if (!payload.internal && !storedRecord?.internal && !payload.archivedAt) {
      payload.backgroundWork = this.agentManager.getAgentBackgroundWorkSummary(payload.id);
      payload.waitingOn = this.agentManager.getAgentWaitingOn(payload.id);
      payload.localWaitingOn = this.agentManager.getAgentLocalWaitingOn(payload.id);
    }
    return payload;
  }

  private buildAgentPayload(agent: ManagedAgent): Promise<AgentSnapshotPayload> {
    return this.enrichAgentPayload(toAgentPayload(agent));
  }

  /** The agent whose history a read serves, without opening its provider when it is stored. */
  private resolveAgentHistorySource(agentId: string): Promise<AgentHistorySource> {
    return loadAgentHistory(agentId, {
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      logger: this.sessionLogger,
      purpose: "history",
    });
  }

  private async loadAgentHistoryPayload(agentId: string): Promise<AgentSnapshotPayload> {
    const source = await this.resolveAgentHistorySource(agentId);
    return source.kind === "live"
      ? await this.buildAgentPayload(source.agent)
      : this.buildStoredAgentPayload(source.record);
  }

  private projectTimelineAgent(input: {
    agentId: string;
    source: AgentHistorySource;
    record: StoredAgentRecord | null;
  }): AgentSnapshotPayload {
    const { agentId, source, record } = input;
    // Sample the live agent after the timeline and metadata reads. Usage can change
    // without advancing updatedAt, so a snapshot taken earlier can undo a live update.
    const live = this.agentManager.getAgent(agentId);
    if (live) return this.withAgentRecord({ payload: toAgentPayload(live), storedRecord: record });
    if (source.kind === "stored") return this.buildStoredAgentPayload(source.record);
    if (record) return this.buildStoredAgentPayload(record);
    return this.withAgentRecord({ payload: toAgentPayload(source.agent), storedRecord: null });
  }

  private buildStoredAgentPayload(
    record: StoredAgentRecord,
    registeredProviders?: ReadonlySet<string>,
  ): AgentSnapshotPayload {
    return this.agentProjector.projectStored(record, { registeredProviders });
  }

  private isProviderVisibleToClient(provider: string): boolean {
    if (
      this.supports(CLIENT_CAPS.allProviders) ||
      clientSupportsAllProviders(
        this.delivery.currentSource
          ? (this.clientSources.get(this.delivery.currentSource)?.appVersion ?? null)
          : this.appVersion,
      )
    ) {
      return true;
    }
    return LEGACY_PROVIDER_IDS.has(provider);
  }

  private async buildProjectPlacementForWorkspace(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<ProjectPlacementPayload> {
    const project =
      projectRecord ??
      (workspace.projectId ? await this.projectRegistry.get(workspace.projectId) : null);
    if (!project) {
      throw new Error(`Project not found for workspace ${workspace.workspaceId}`);
    }
    const snapshot = this.workspaceRuntimeStore.get(workspace.cwd);
    const checkout = checkoutFromPersistedWorkspacePlacement({
      workspace,
      // COMPAT(workspacePlacementBackfill): added in v0.1.107, remove after 2027-01-15.
      // Legacy records can lack branch and worktreeRoot because persisted registries
      // are not migrated in place.
      fallbackBranch: snapshot?.git.currentBranch ?? null,
      fallbackWorktreeRoot: snapshot?.git.repoRoot,
    });
    return {
      projectKey: project.projectId,
      projectName: resolveProjectDisplayName(project),
      workspaceName: resolveWorkspaceDisplayName(workspace),
      checkout,
    };
  }

  private async resolveWorkspacePlacementEntry(workspaceId: string): Promise<{
    project: ProjectPlacementPayload | null;
    workspace: PersistedWorkspaceRecord;
  } | null> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) return null;
    if (workspace.projectId === null) {
      return { project: null, workspace };
    }
    const project = await this.projectRegistry.get(workspace.projectId);
    if (!project) return null;
    return {
      project: await this.buildProjectPlacementForWorkspace(workspace, project),
      workspace,
    };
  }

  private async buildProjectPlacementForWorkspaceId(
    workspaceId: string,
  ): Promise<ProjectPlacementPayload | null> {
    return (await this.resolveWorkspacePlacementEntry(workspaceId))?.project ?? null;
  }

  private async listWorkspaceProjectKeys(
    workspaceIds: readonly string[],
  ): Promise<Map<string, string | null>> {
    const uniqueWorkspaceIds = [...new Set(workspaceIds)];
    const workspaces = await Promise.all(
      uniqueWorkspaceIds.map((workspaceId) => this.workspaceRegistry.get(workspaceId)),
    );
    const validWorkspaces = workspaces.filter(
      (workspace): workspace is PersistedWorkspaceRecord => workspace !== null,
    );
    const uniqueProjectIds = [
      ...new Set(
        validWorkspaces
          .map((workspace) => workspace.projectId)
          .filter((projectId): projectId is string => projectId !== null),
      ),
    ];
    const projects = await Promise.all(
      uniqueProjectIds.map((projectId) => this.projectRegistry.get(projectId)),
    );
    const validProjectIds = new Set(
      uniqueProjectIds.filter((_, index) => projects[index] !== null),
    );
    const keysByWorkspaceId = new Map<string, string | null>();
    for (const workspace of validWorkspaces) {
      if (workspace.projectId === null) {
        keysByWorkspaceId.set(workspace.workspaceId, null);
      } else if (validProjectIds.has(workspace.projectId)) {
        keysByWorkspaceId.set(workspace.workspaceId, workspace.projectId);
      }
    }
    return keysByWorkspaceId;
  }

  /**
   * Main entry point for processing session messages
   */
  public async handleMessage(msg: SessionInboundMessage, source?: object): Promise<void> {
    return this.delivery.request(source, msg, () => this.handleRequest(msg, source));
  }

  private async handleRequest(msg: SessionInboundMessage, source?: object): Promise<void> {
    this.inflightRequests++;
    if (this.inflightRequests > this.peakInflightRequests) {
      this.peakInflightRequests = this.inflightRequests;
    }
    try {
      // Stringifying a binary plugin input costs its size; test logger stubs lack isLevelEnabled.
      if (this.sessionLogger.isLevelEnabled?.("trace"))
        this.sessionLogger.trace(
          {
            messageType: msg.type,
            payloadBytes: JSON.stringify(msg).length,
          },
          "agent.session.inbound",
        );
      const accessCheck = this.authorization.checkInbound(msg);
      if (!accessCheck.allowed) {
        const requestId = sessionRequestId(msg);
        this.emitAccessDenied({
          operation: msg.type,
          requirement: requirementFromPermissionRequirement(accessCheck.requirement),
          reason: `Session is not authorized for ${msg.type}`,
        });
        if (requestId) {
          this.emit({
            type: "rpc_error",
            payload: {
              requestId,
              requestType: msg.type,
              error: `Session is not authorized for ${msg.type}`,
              code: msg.type.startsWith("hosts.") ? "permission_denied" : "access_denied",
            },
          });
        }
        return;
      }
      if (this.authorization.hasScope()) {
        await this.scopeResolver.refresh();
        const scopeCheck = await checkInboundScope(msg, this.scopeResolver);
        if (!scopeCheck.allowed) {
          this.emitAccessDenied({
            operation: msg.type,
            requirement: SCOPE_DENIAL_REQUIREMENT,
            reason: scopeCheck.reason,
          });
          const requestId = sessionRequestId(msg);
          if (requestId) {
            this.emit({
              type: "rpc_error",
              payload: {
                requestId,
                requestType: msg.type,
                error: scopeCheck.reason,
                code: "access_denied",
              },
            });
          }
          return;
        }
      }
      try {
        if (isAuthenticationRequest(msg)) await this.authenticationSession.handle(msg, source);
        else await this.dispatchInboundMessage(msg, source);
      } catch (error) {
        if (error instanceof PluginAccessDeniedError) {
          this.emitAccessDenied({
            operation: `plugin.rpc:${error.pluginId}.${error.method}`,
            requirement: { kind: "any_permission", permissions: error.requiredPermissions },
            reason: error.message,
          });
          const requestId = sessionRequestId(msg);
          if (requestId) {
            this.emit({
              type: "rpc_error",
              payload: {
                requestId,
                requestType: msg.type,
                error: error.message,
                code: error.code,
              },
            });
          }
          return;
        }
        const err = error instanceof Error ? error : new Error(String(error));
        this.sessionLogger.error({ err }, "Error handling message");

        const requestId =
          "requestId" in msg && typeof msg.requestId === "string" ? msg.requestId : undefined;
        if (typeof requestId === "string") {
          try {
            this.emit({
              type: "rpc_error",
              payload: {
                requestId,
                requestType: msg.type,
                error: `Request failed: ${err.message}`,
                code: "handler_error",
              },
            });
          } catch (emitError) {
            this.sessionLogger.error({ err: emitError }, "Failed to emit rpc_error");
          }
        }

        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "error",
            content: `Error: ${err.message}`,
          },
        });
      }
    } finally {
      this.inflightRequests--;
    }
  }

  public setPermissions(permissions: readonly DaemonPermission[]): void {
    this.authorization.replacePermissions(permissions);
    this.projectIcons.clear();
    this.connectedHostSession?.revoke();
    if (!this.authorization.allowsPermission("workspace.write")) {
      void this.delivery
        .releaseFamily("browser-host")
        .catch((error) =>
          this.sessionLogger.error({ err: error }, "Failed to release revoked browser hosting"),
        );
    }
    if (!this.authorization.allowsPermission("automation.manage")) {
      void this.delivery
        .releaseFamily(LiveHeartbeatCollection.prefix)
        .catch((error) =>
          this.sessionLogger.error({ err: error }, "Failed to release revoked live heartbeats"),
        );
    }
    // Binary plugin events skip outbound permission checks, so revocation ends disallowed streams.
    void this.delivery
      .releaseDisallowed({
        family: "plugin-rpc",
        onRevoke: (owner) => this.emitRevokedSubscription(owner),
      })
      .catch((error) =>
        this.sessionLogger.error({ err: error }, "Failed to release revoked plugin subscriptions"),
      );
  }

  public setScope(scope: SessionScope | null | undefined): void {
    void this.applyScope(scope).catch((error) =>
      this.sessionLogger.error({ err: error }, "Failed to apply session scope"),
    );
  }

  public async applyScope(scope: SessionScope | null | undefined): Promise<void> {
    // Mutate scope synchronously before the first await so in-flight checks observe it immediately.
    this.authorization.replaceScope(scope);
    this.projectIcons.clear();
    if (this.authorization.hasScope()) {
      await this.scopeResolver.refresh();
    }
    await this.delivery.releaseDisallowed({
      onRevoke: (owner) => this.emitRevokedSubscription(owner),
    });
  }

  private emitRevokedSubscription(owner: {
    family: string;
    responseId: string;
    emitTerminal: (message: Extract<SessionOutboundMessage, { type: "plugin.rpc.closed" }>) => void;
  }): void {
    if (owner.family === "plugin-rpc") {
      owner.emitTerminal({
        type: "plugin.rpc.closed",
        payload: {
          subscriptionId: owner.responseId,
          error: "Session is no longer authorized for this plugin subscription",
        },
      });
    }
  }

  public getScope(): SessionScope | undefined {
    return this.authorization.getScope();
  }

  private createScopeResolver(): SessionScopeResolver {
    return createSessionScopeResolver({
      authorization: this.authorization,
      listProjects: async () =>
        (await this.projectRegistry.list()).map((project) => ({
          id: project.projectId,
          path: project.rootPath,
        })),
      listWorkspaces: async () => {
        const granted = this.authorization.getScope()?.workspaceIds ?? [];
        const [active, named] = await Promise.all([
          this.workspaceRegistry.listActive(),
          Promise.all(granted.map((id) => this.workspaceRegistry.get(id))),
        ]);
        return [...active, ...named.filter((record) => record !== null)].map(toScopeTarget);
      },
      peekWorkspaceSync: (workspaceId) => {
        const live = this.workspaceRegistry.peekSync?.(workspaceId);
        return live ? toScopeTarget(live) : undefined;
      },
      peekWorkspacesAtSync: (directories) =>
        this.workspaceRegistry.peekNearDirectories(directories)?.map(toScopeTarget),
      getAgentSync: (agentId) => {
        const live = this.agentManager.getAgent(agentId);
        if (live) return { workspaceId: live.workspaceId, cwd: live.cwd };
        const stored = this.agentStorage.peekSync?.(agentId);
        return stored ? { workspaceId: stored.workspaceId, cwd: stored.cwd } : undefined;
      },
      getAgent: async (agentId) => {
        const live = this.agentManager.getAgent(agentId);
        if (live) return { workspaceId: live.workspaceId, cwd: live.cwd };
        const stored = await this.agentStorage.get(agentId);
        return stored ? { workspaceId: stored.workspaceId, cwd: stored.cwd } : undefined;
      },
      getAgentsByHandle: async (handle) => {
        const matches = (candidate: {
          provider: string;
          persistence?: { sessionId?: string; nativeHandle?: string } | null;
        }) =>
          candidate.provider === handle.provider &&
          (candidate.persistence?.sessionId === handle.sessionId ||
            candidate.persistence?.nativeHandle === handle.sessionId ||
            (handle.nativeHandle !== undefined &&
              candidate.persistence?.nativeHandle === handle.nativeHandle));
        const results: Array<{ workspaceId?: string | null; cwd: string }> = [];
        for (const live of this.agentManager.listAgents()) {
          if (matches(live)) results.push({ workspaceId: live.workspaceId, cwd: live.cwd });
        }
        // Match the exact storage lookup used by unarchiveAgentByHandle (including native aliases).
        for (const stored of await this.agentStorage.listByProviderSession(
          handle.provider,
          handle.sessionId,
        )) {
          results.push({ workspaceId: stored.workspaceId, cwd: stored.cwd });
        }
        if (handle.nativeHandle !== undefined && handle.nativeHandle !== handle.sessionId) {
          for (const stored of await this.agentStorage.listByProviderSession(
            handle.provider,
            handle.nativeHandle,
          )) {
            results.push({ workspaceId: stored.workspaceId, cwd: stored.cwd });
          }
        }
        return results;
      },
      listActiveWorkspaceIdsForProject: async (projectId) => {
        const project = await this.projectRegistry.get(projectId);
        const resolvedProjectId = project?.projectId ?? projectId;
        return (await this.workspaceRegistry.listActive())
          .filter((ws) => ws.projectId === resolvedProjectId && !ws.archivedAt)
          .map((ws) => ws.workspaceId);
      },
      getTerminal: (terminalId) => {
        const terminal = this.terminalManager?.getTerminal(terminalId);
        return terminal ? { workspaceId: terminal.workspaceId, cwd: terminal.cwd } : undefined;
      },
      getScheduleTarget: (scheduleId) => this.scheduleSession.inspectScheduleTarget(scheduleId),
    });
  }

  private isTerminalInScope(terminal: { workspaceId?: string; cwd?: string }): boolean {
    return !this.authorization.hasScope() || this.scopeResolver.allowsLocationSync(terminal);
  }

  private isTerminalDirectoryInScope(input: { workspaceId?: string; cwd?: string }): boolean {
    if (!this.authorization.hasScope()) return true;
    if (
      input.workspaceId !== undefined &&
      !this.scopeResolver.allowsWorkspaceId(input.workspaceId)
    ) {
      return false;
    }
    return input.cwd === undefined || this.scopeResolver.allowsRawPath(input.cwd);
  }

  private projectCaller(rpcCaller: PluginRpcCaller, originAgentId?: string): DaemonCaller {
    return {
      account: rpcCaller.account,
      origin: originAgentId ? { ...rpcCaller.origin, agentId: originAgentId } : rpcCaller.origin,
    };
  }

  private currentCaller(originAgentId?: string): DaemonCaller | undefined {
    const rpcCaller = this.getPluginRpcCaller?.();
    return rpcCaller ? this.projectCaller(rpcCaller, originAgentId) : undefined;
  }

  private promptIdentity(
    author: UserMessageAuthor | undefined,
    originAgentId?: string,
  ): PromptCallerIdentity | undefined {
    const rpcCaller = this.getPluginRpcCaller?.();
    if (!rpcCaller) {
      return author ? { author } : undefined;
    }
    return {
      caller: this.projectCaller(rpcCaller, originAgentId),
      author,
      permissionCeiling: rpcCaller.scopedSession.permissionCeiling,
    };
  }

  public emitAccessDenied(event: {
    operation: string;
    requirement: PluginAccessRequirement;
    reason: string;
  }): void {
    if (!this.pluginRuntime) return;
    const caller = this.getAccessCallerContext?.();
    const account = resolvePluginActorAccount(this.accessService, caller?.accountId);
    const origin =
      this.getAuditOrigin?.() ??
      (caller
        ? {
            ...(caller.sessionId !== undefined ? { sessionId: caller.sessionId } : {}),
            ...(caller.transport !== undefined ? { transport: caller.transport } : {}),
          }
        : EMPTY_PLUGIN_ORIGIN);
    this.pluginRuntime.emit("access.denied.after", event, { account, origin });
  }

  public getPermissions(): DaemonPermission[] {
    return this.authorization.listPermissions();
  }

  public allowsInbound(message: SessionInboundMessage): boolean {
    return this.authorization.allowsInbound(message);
  }

  public allowsPermission(permission: DaemonPermission): boolean {
    return this.authorization.allowsPermission(permission);
  }

  public async supportsAgentWorkspaceForSource(
    workspaceId: string | undefined,
    source: object,
  ): Promise<boolean> {
    if (!workspaceId || this.supportsForSource(CLIENT_CAPS.projectlessWorkspaces, source)) {
      return true;
    }
    const workspace =
      this.workspaceRegistry.peekSync?.(workspaceId) ??
      (await this.workspaceRegistry.get(workspaceId));
    return workspace?.projectId !== null;
  }

  public subscribesToAgent(agent: ManagedAgent, source: object): Promise<boolean> {
    return this.agentUpdates.includesLiveAgent(
      agent,
      new Set(this.delivery.subscriptionIds(source, "agents")),
    );
  }

  public subscribesToTerminalDirectory(
    input: {
      cwd: string;
      workspaceId?: string;
    },
    source: object,
  ): Promise<boolean> {
    return this.terminalController.hasDirectorySubscription(input, source);
  }

  public publishToSource(source: object, message: SessionOutboundMessage): void {
    if (!this.authorization.allowsOutbound(message)) return;
    this.emitSubscribedEvent(message, source);
  }

  public wantsSourceEvent(source: object, event: SessionEventSubscription): boolean {
    return this.wantsEvent(event, source);
  }

  public wantsSourceNotification(source: object, event: SessionEventSubscription): boolean {
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove legacy notification selection after 2027-03-09.
    if (!this.delivery.isModern(source)) return true;
    return [...this.eventSubscriptions.values()].some(
      (subscription) =>
        subscription.owner.source === source &&
        subscription.notifications &&
        subscription.events.has(event),
    );
  }

  public publish(message: SessionOutboundMessage): void {
    this.emit(message);
  }

  private async registerBrowserHost(
    request: Extract<SessionInboundMessage, { type: "browser.host.register.request" }>,
    respond = true,
  ): Promise<void> {
    if (!this.browserToolsBroker) throw new Error("Browser hosting is unavailable");
    let unregister: (() => void) | undefined;
    const owner = this.delivery.begin("browser-host", undefined, () => unregister?.());
    try {
      unregister = this.browserToolsBroker.registerClient({
        id: owner.id,
        hostKind: request.hostKind,
        label: request.label,
        instanceId: request.instanceId,
        supportedCommands: request.supportedCommands,
        sendBrowserAutomationRequest: (message) => owner.emit(message),
      });
      if (respond)
        this.emit({
          type: "browser.host.register.response",
          payload: { requestId: request.requestId, subscriptionId: owner.responseId },
        });
    } catch (error) {
      await owner.release();
      throw error;
    }
  }

  private async subscribeWorkspaceSetup(
    request: Extract<SessionInboundMessage, { type: "workspace.setup.subscribe.request" }>,
  ): Promise<void> {
    if (
      !this.supports(CLIENT_CAPS.workspaceSetupObservation) ||
      !this.delivery.isModern(this.delivery.currentSource)
    )
      throw new Error("Workspace setup observation requires owned subscriptions");
    // Resolve persisted blocked state first. Register and read the current cache in one
    // synchronous turn afterward, so a setup transition during this read cannot be lost.
    let initial: WorkspaceSetupSnapshot | null = null;
    await handleWorkspaceSetupStatusRequestMessage(
      {
        workspaceSetupSnapshots: this.workspaceSetupObservation,
        getWorkspace: (id) => this.workspaceRegistry.get(id),
        emit: (message) => {
          if (message.type === "workspace_setup_status_response")
            initial = message.payload.snapshot;
        },
      },
      { ...request, type: "workspace_setup_status_request" },
    );
    let stop: (() => void) | undefined;
    const owner = this.delivery.begin(
      "workspace-setup",
      undefined,
      () => stop?.(),
      "workspace-setup",
      {
        allow: () =>
          !this.authorization.hasScope() ||
          this.scopeResolver.allowsWorkspaceId(request.workspaceId),
      },
    );
    stop = this.workspaceSetupObservation.subscribe((workspaceId, snapshot) => {
      if (workspaceId === request.workspaceId)
        owner.emit({ type: "workspace_setup_progress", payload: { workspaceId, ...snapshot } });
    });
    this.emit({
      type: "workspace.setup.subscribe.response",
      payload: {
        requestId: request.requestId,
        subscriptionId: owner.responseId,
        workspaceId: request.workspaceId,
        snapshot: this.workspaceSetupObservation.get(request.workspaceId) ?? initial,
      },
    });
  }

  private async subscribeProviderUpdates(
    request: Extract<
      SessionInboundMessage,
      { type: "provider.installation.update.subscribe.request" }
    >,
  ): Promise<void> {
    if (!this.delivery.isModern(this.delivery.currentSource))
      throw new Error("Provider update observation requires owned subscriptions");
    const installations = this.providerSnapshotManager.installations;
    let stop: (() => void) | undefined;
    const owner = this.delivery.begin("provider-update", undefined, () => stop?.());
    // Register and read in one synchronous turn so no progress falls between them.
    stop = installations.observeUpdates(request.provider, (event) => owner.emit(event));
    this.emit({
      type: "provider.installation.update.subscribe.response",
      payload: {
        requestId: request.requestId,
        subscriptionId: owner.responseId,
        provider: request.provider,
        update: installations.getUpdate(request.provider),
        error: null,
      },
    });
  }

  private dispatchSubscriptionMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    if (msg.type === "workspace.setup.subscribe.request") return this.subscribeWorkspaceSetup(msg);
    if (msg.type === "browser.host.register.request") return this.registerBrowserHost(msg);
    if (msg.type === "provider.installation.update.subscribe.request")
      return this.subscribeProviderUpdates(msg);
    if (msg.type === "browser.automation.execute.response") {
      if (source)
        this.browserToolsBroker?.receiveResponse(
          msg,
          this.delivery.subscriptionIds(source, "browser-host"),
        );
      return Promise.resolve();
    }
    if (msg.type === "subscription.release.request") {
      return this.delivery.release(msg.subscriptionId).then(() => {
        this.emit({
          type: "subscription.release.response",
          payload: { requestId: msg.requestId, subscriptionId: msg.subscriptionId },
        });
        return undefined;
      });
    }
    return undefined;
  }

  private dispatchDomainSessionMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    return (
      this.connectedHostSession?.dispatch(msg) ??
      this.tunnelSession?.dispatch(msg) ??
      this.mcpServerSession?.dispatch(msg) ??
      this.accessSession?.dispatch(msg)
    );
  }

  private async dispatchInboundMessage(msg: SessionInboundMessage, source?: object): Promise<void> {
    const promise =
      this.dispatchDomainSessionMessage(msg) ??
      this.dispatchSubscriptionMessage(msg, source) ??
      this.dispatchVoiceAndControlMessage(msg) ??
      this.dispatchAgentObservationMessage(msg, source) ??
      this.dispatchHubExecutionMessage(msg) ??
      this.dispatchCreationMessage(msg, source) ??
      this.dispatchAgentDiscoveryMessage(msg) ??
      this.dispatchAgentLifecycleMessage(msg) ??
      this.dispatchConfigMessage(msg, source) ??
      this.dispatchCheckoutMessage(msg) ??
      this.dispatchWorkspaceLifecycleMessage(msg) ??
      this.dispatchWorkspaceFileMessage(msg, source) ??
      this.dispatchProviderMessage(msg) ??
      this.dispatchOrchestrationSkillsMessage(msg) ??
      this.dispatchPluginDirectoryMessage(msg) ??
      this.dispatchPluginMessage(msg) ??
      this.dispatchPluginRpcMessage(msg) ??
      this.dispatchHostServiceMessage(msg) ??
      this.dispatchMiscMessage(msg);
    if (promise) await promise;
  }

  private dispatchAgentObservationMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    return (
      this.dispatchAgentRewindMessage(msg, source) ??
      this.dispatchAgentRelationshipMessage(msg) ??
      this.dispatchAgentTimelineMessage(msg, source)
    );
  }

  private dispatchHostServiceMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    return (
      this.dispatchTerminalMessage(msg) ??
      this.dispatchScheduleMessage(msg) ??
      this.speechModelsSession.dispatch(msg)
    );
  }

  private dispatchWorkspaceLifecycleMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    return (
      this.dispatchWorkspaceStateMessage(msg) ??
      this.dispatchWorkspaceLabelMessage(msg) ??
      this.dispatchWorkspaceSetupMessage(msg) ??
      this.dispatchMetadataMessage(msg) ??
      this.dispatchWorkspaceAndProjectMessage(msg)
    );
  }

  private dispatchMetadataMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.metadata.update.request":
        return this.handleAgentMetadataUpdateRequest(msg);
      case "workspace.metadata.update.request":
        return this.handleWorkspaceMetadataUpdateRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchOrchestrationSkillsMessage(
    msg: SessionInboundMessage,
  ): Promise<void> | undefined {
    if (!this.orchestrationSkills || !msg.type.startsWith("agent.skills.")) return undefined;
    const emitStatus = (
      type:
        | "agent.skills.get_status.response"
        | "agent.skills.reconcile.response"
        | "agent.skills.uninstall.response",
      requestId: string,
      operation: Promise<import("./orchestration-skills/index.js").SkillsSnapshot>,
    ) =>
      operation.then((status) => {
        this.emit({ type, payload: { requestId, ...status } });
        return undefined;
      });
    switch (msg.type) {
      case "agent.skills.get_status.request":
        return emitStatus(
          "agent.skills.get_status.response",
          msg.requestId,
          this.orchestrationSkills.getStatus(),
        );
      case "agent.skills.reconcile.request":
        return emitStatus(
          "agent.skills.reconcile.response",
          msg.requestId,
          this.orchestrationSkills.reconcile(),
        );
      case "agent.skills.uninstall.request":
        return emitStatus(
          "agent.skills.uninstall.response",
          msg.requestId,
          this.orchestrationSkills.uninstall(),
        );
      case "agent.skills.save_selection.request":
        return this.orchestrationSkills
          .saveSelection(msg.selection, msg.confirmedRemovals)
          .then((result) => {
            this.emit({
              type: "agent.skills.save_selection.response",
              payload: { requestId: msg.requestId, ...result },
            });
            return undefined;
          });
      case "agent.skills.import_legacy_selection.request":
        return this.orchestrationSkills
          .importLegacySelectionIfUnset(msg.selection)
          .then((result) => {
            this.emit({
              type: "agent.skills.import_legacy_selection.response",
              payload: { requestId: msg.requestId, ...result },
            });
            return undefined;
          });
      default:
        return undefined;
    }
  }

  private requirePluginRuntime() {
    if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
    return this.pluginRuntime;
  }

  private dispatchPluginAction(
    type:
      | "plugin.reload.response"
      | "plugin.enable.response"
      | "plugin.disable.response"
      | "plugin.set_required.response",
    requestId: string,
    action: Promise<import("@getpaseo/protocol/messages").PluginListItem>,
  ): Promise<void> {
    return action.then((plugin) => {
      this.emit({ type, payload: { requestId, plugin } });
      return undefined;
    });
  }

  private dispatchPluginMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.list.request") {
      return (this.pluginRuntime?.listPlugins() ?? Promise.resolve([])).then((plugins) => {
        this.emit({
          type: "plugin.list.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.logs.get.request") {
      const runtime = this.requirePluginRuntime();
      this.emit({
        type: "plugin.logs.get.response",
        payload: {
          requestId: msg.requestId,
          pluginId: msg.pluginId,
          entries: runtime.getLogs(msg.pluginId),
        },
      });
      return undefined;
    }
    if (msg.type === "plugin.reload.request") {
      return this.dispatchPluginAction(
        "plugin.reload.response",
        msg.requestId,
        this.requirePluginRuntime().reloadPlugin(msg.pluginId),
      );
    }
    if (msg.type === "plugin.enable.request") {
      return this.dispatchPluginAction(
        "plugin.enable.response",
        msg.requestId,
        this.requirePluginRuntime().enablePlugin(msg.pluginId),
      );
    }
    if (msg.type === "plugin.disable.request") {
      return this.dispatchPluginAction(
        "plugin.disable.response",
        msg.requestId,
        this.requirePluginRuntime().disablePlugin(msg.pluginId),
      );
    }
    if (msg.type === "plugin.set_required.request") {
      const runtime = this.requirePluginRuntime();
      if (!runtime.setPluginRequired) throw new Error("Plugin service is unavailable");
      return this.dispatchPluginAction(
        "plugin.set_required.response",
        msg.requestId,
        runtime.setPluginRequired(msg.pluginId, msg.required),
      );
    }
    if (msg.type === "plugin.remove.request") {
      return this.requirePluginRuntime()
        .removePlugin(msg.pluginId)
        .then(() => {
          this.emit({ type: "plugin.remove.response", payload: { requestId: msg.requestId } });
          return undefined;
        });
    }
    if (msg.type === "plugin.catalog.get.request") {
      const cached = new Map(
        msg.cachedClientBundles?.map((entry) => [entry.id, entry.clientBundleHash]),
      );
      const plugins = (this.pluginRuntime?.catalog() ?? []).map(({ clientBundle, ...plugin }) =>
        plugin.clientBundleHash !== undefined && cached.get(plugin.id) === plugin.clientBundleHash
          ? plugin
          : Object.assign(plugin, { clientBundle }),
      );
      this.emit({
        type: "plugin.catalog.get.response",
        payload: { requestId: msg.requestId, plugins },
      });
      return undefined;
    }
    return undefined;
  }

  private dispatchPluginRpcMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.rpc.invoke.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      const caller = this.getPluginRpcCaller?.();
      if (!caller) throw new Error("Missing plugin RPC caller identity");
      return this.pluginRuntime
        .invokePluginRpc(msg.pluginId, msg.method, msg.input, caller)
        .then(({ output, requiredPermissions }) =>
          this.replyPluginRpc(msg, output, requiredPermissions),
        );
    }
    if (msg.type === "plugin.rpc.subscribe.request") return this.subscribePluginRpc(msg);
    return undefined;
  }

  /** A `Uint8Array` output is the binary form of `plugin.rpc.invoke.response`. */
  private async replyPluginRpc(
    request: Extract<SessionInboundMessage, { type: "plugin.rpc.invoke.request" }>,
    output: unknown,
    requiredPermissions: readonly DaemonPermission[],
  ): Promise<void> {
    if (!this.authorization.allows(requiredPermissions)) {
      throw new PluginAccessDeniedError(request.pluginId, request.method, requiredPermissions);
    }
    const response: SessionOutboundMessage = {
      type: "plugin.rpc.invoke.response",
      payload: { requestId: request.requestId, output },
    };
    if (!(output instanceof Uint8Array)) {
      this.emit(response);
      return;
    }
    // The frame is the binary form of the response, so it needs the response's permission.
    if (!this.authorization.allowsOutbound(response)) {
      throw new PluginAccessDeniedError(request.pluginId, request.method, requiredPermissions);
    }
    if (!this.supports(CLIENT_CAPS.pluginBinaryPayloads) || this.onBinaryMessage === null)
      throw new Error(
        `Update Paseo to receive the binary output of plugin RPC ${request.pluginId}.${request.method}`,
      );
    await this.emitBinaryReply(
      encodePluginOutputFrame(request.requestId, output),
      this.delivery.currentSource,
    );
  }

  private async subscribePluginRpc(
    request: Extract<SessionInboundMessage, { type: "plugin.rpc.subscribe.request" }>,
  ): Promise<void> {
    if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
    const caller = this.getPluginRpcCaller?.();
    if (!caller) throw new Error("Missing plugin RPC caller identity");
    const subscription = this.pluginRuntime.subscribePluginRpc(
      request.pluginId,
      request.method,
      request.input,
      caller,
    );
    const allow = () => this.authorization.allows(subscription.requiredPermissions);
    const owner = this.delivery.begin(
      "plugin-rpc",
      undefined,
      () => subscription.release(),
      undefined,
      { allow },
    );
    try {
      await subscription.ready;
    } catch (error) {
      await owner.release();
      throw error;
    }
    if (owner.signal.aborted) {
      if (!allow()) {
        throw new PluginAccessDeniedError(
          request.pluginId,
          request.method,
          subscription.requiredPermissions,
        );
      }
      return;
    }
    this.emit({
      type: "plugin.rpc.subscribe.response",
      payload: { requestId: request.requestId, subscriptionId: owner.responseId },
    });
    const close = (reason?: string) => {
      owner.emit({
        type: "plugin.rpc.closed",
        payload: {
          subscriptionId: owner.responseId,
          ...(reason === undefined ? {} : { error: reason }),
        },
      });
      void owner.release().catch(() => undefined);
    };
    subscription.attach({
      event: (event) => {
        const message: SessionOutboundMessage = {
          type: "plugin.rpc.event",
          payload: { subscriptionId: owner.responseId, event },
        };
        if (!(event instanceof Uint8Array)) {
          owner.emit(message);
          return;
        }
        if (!this.authorization.allowsOutbound(message)) return;
        if (this.onBinaryMessage === null) {
          subscription.release();
          close("This connection cannot carry binary plugin events");
          return;
        }
        owner.emitBinary(encodePluginEventFrame(owner.responseId, event));
      },
      closed: close,
    });
  }

  private dispatchPluginRegistryMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.registry.list.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.listRegistry().then((index) => {
        this.emit({
          type: "plugin.registry.list.response",
          payload: { requestId: msg.requestId, index },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.registry.get.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.getRegistryPlugin(msg.id).then((plugin) => {
        this.emit({
          type: "plugin.registry.get.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    return undefined;
  }

  private dispatchPluginDirectoryMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "plugin.source.install.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .installSource({
          // COMPAT(plugin-source-path): accepted for v0.7 clients; remove after 2027-09-01.
          source: formatPluginSourceReference(msg.source, msg.pluginPath),
          ...(msg.id ? { id: msg.id } : {}),
          ...(msg.ref ? { ref: msg.ref } : {}),
        })
        .then((plugin) => {
          this.emit({
            type: "plugin.source.install.response",
            payload: { requestId: msg.requestId, plugin },
          });
          return undefined;
        });
    }
    if (msg.type === "plugin.source.status.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.statusSources(msg.pluginId).then((plugins) => {
        this.emit({
          type: "plugin.source.status.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.source.update.preview.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime
        .previewUpdates({ pluginId: msg.pluginId, target: msg.target })
        .then((plugins) => {
          this.emit({
            type: "plugin.source.update.preview.response",
            payload: { requestId: msg.requestId, plugins },
          });
          return undefined;
        });
    }
    if (msg.type === "plugin.source.update.apply.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.applyUpdates(msg.proposals).then((plugins) => {
        this.emit({
          type: "plugin.source.update.apply.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.source.update.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.updateSources(msg.pluginId).then((plugins) => {
        this.emit({
          type: "plugin.source.update.response",
          payload: { requestId: msg.requestId, plugins },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.directory.install.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.installDirectory({ path: msg.path, id: msg.id }).then((plugin) => {
        this.emit({
          type: "plugin.directory.install.response",
          payload: { requestId: msg.requestId, plugin },
        });
        return undefined;
      });
    }
    if (msg.type === "plugin.directory.inspect.request") {
      if (!this.pluginRuntime) throw new Error("Plugin service is unavailable");
      return this.pluginRuntime.inspectDirectory(msg.path).then(({ id }) => {
        this.emit({
          type: "plugin.directory.inspect.response",
          payload: { requestId: msg.requestId, id },
        });
        return undefined;
      });
    }
    return this.dispatchPluginRegistryMessage(msg);
  }

  private subscribeToPluginChanges(
    pluginRuntime: SessionOptions["pluginRuntime"],
  ): (() => void) | null {
    if (!pluginRuntime) return null;
    const catalog = pluginRuntime.subscribe((pluginId) => {
      this.emit({ type: "status", payload: { status: "plugin_catalog_changed", pluginId } });
    });
    const settings = pluginRuntime.subscribeSettings?.((pluginId, settingsId) => {
      this.emit({
        type: "status",
        payload: { status: "plugin_settings_changed", pluginId, settingsId },
      });
    });
    return () => {
      catalog();
      settings?.();
    };
  }

  private dispatchVoiceAndControlMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "voice_audio_chunk":
      case "abort_request":
      case "audio_played":
      case "set_voice_mode":
      case "dictation_stream_start":
      case "dictation_stream_chunk":
      case "dictation_stream_finish":
      case "dictation_stream_cancel":
        return this.voiceSessions.handleMessage(msg);
      case "restart_server_request":
        return this.handleRestartServerRequest(msg.requestId, msg.reason, {
          keepTerminals: msg.killTerminals !== true,
        });
      case "shutdown_server_request":
        return this.handleShutdownServerRequest(msg.requestId, {
          keepTerminals: msg.keepTerminals === true,
        });
      case "client_heartbeat":
        this.handleClientHeartbeat(msg);
        return undefined;
      case "ping": {
        const now = Date.now();
        this.emit({
          type: "pong",
          payload: {
            requestId: msg.requestId,
            clientSentAt: msg.clientSentAt,
            serverReceivedAt: now,
            serverSentAt: now,
          },
        });
        return undefined;
      }
      default:
        return undefined;
    }
  }

  private dispatchAgentRewindMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.rewind.request":
        return this.handleAgentRewindRequest(msg, source);
      case "agent.provider.switch.request":
        return this.handleAgentProviderSwitchRequest(msg, source);
      default:
        return undefined;
    }
  }

  private dispatchAgentRelationshipMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.detach.request":
        return this.handleDetachAgentRequest(msg.agentId, msg.requestId);
      default:
        return undefined;
    }
  }

  private dispatchAgentTimelineMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_agent_timeline_request":
        return this.handleFetchAgentTimelineRequest(msg, source);
      case "agent.timeline.append.request":
        return this.handleAgentTimelineAppendRequest(msg);
      case "agent.timeline.search.request":
        return this.handleAgentTimelineSearchRequest(msg, source);
      case "agent.timeline.list_prompts.request":
        return this.handleAgentTimelineListPromptsRequest(msg, source);
      case "agent.provider_subagents.list.request":
        return this.handleProviderSubagentListRequest(msg);
      case "agent.provider_subagents.archive.request":
        return this.handleProviderSubagentArchiveRequest(msg);
      case "agent.background_work.list.request":
        return this.handleAgentBackgroundWorkListRequest(msg);
      case "agent.background_work.stop.request":
        return this.handleAgentBackgroundWorkStopRequest(msg);
      case "agent.queue.sync.request":
        return this.handleAgentQueueSyncRequest(msg, source);
      case "agent.archive.sync.request":
        return this.handleArchivedAgentHeadSyncRequest(msg, source);
      case "workspace.archive.sync.request":
        return this.handleArchivedWorkspaceHeadSyncRequest(msg, source);
      case "heartbeat.live.sync.request":
        return this.handleLiveHeartbeatsSyncRequest(msg, source);
      case "agent.queue.withdraw.request":
        return this.handleAgentQueueWithdrawRequest(msg);
      case "agent.queue.promote.request":
        return this.handleAgentQueuePromoteRequest(msg);
      case "agent.provider_subagents.timeline.get.request":
        return this.handleProviderSubagentTimelineRequest(msg, source);
      case "session.events.set_subscription.request": {
        const owner = this.delivery.begin("events", undefined, async (id) => {
          this.eventSubscriptions.delete(id);
          this.refreshObservationProducers();
          if (msg.events.includes("checkout_status_update"))
            await this.workspaceObservation.reconcileNow();
        });
        this.eventSubscriptions.set(owner.id, {
          owner,
          events: new Set(msg.events),
          notifications: msg.notifications === true,
        });
        this.emitForSource(
          {
            type: "session.events.set_subscription.response",
            payload: { requestId: msg.requestId, subscriptionId: owner.responseId },
          },
          source,
        );
        this.refreshObservationProducers();
        if (!msg.events.includes("checkout_status_update")) return undefined;
        return this.workspaceObservation.reconcileNow().catch(async (error) => {
          await owner.release();
          throw error;
        });
      }
      case "agent.timeline.set_subscription.request":
        return this.handleAgentTimelineSubscription(msg, source);
      case "agent.fork_context.request":
        return this.handleAgentForkContextRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchHubExecutionMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "hub.execution.agent.create.request") {
      return this.hubExecutionController?.createAgent(msg);
    }
    if (msg.type === "hub.execution.agent.validate.request") {
      return this.hubExecutionController?.validateAgent(msg);
    }
    if (msg.type === "hub.execution.control.request") {
      return this.hubExecutionController?.controlExecution(msg);
    }
    return undefined;
  }

  private dispatchCreationMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "agent.create.request":
        return this.handleAgentCreation(msg, source);
      case "creation.subscribe.request":
        return this.handleCreationSubscription(msg, source);
      case "workspace.create.request":
        return this.handleWorkspaceCreation(msg, source);
      default:
        return undefined;
    }
  }

  private dispatchAgentDiscoveryMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_agents_request":
        return this.handleFetchAgents(msg);
      case "fetch_agent_history_request":
        return this.handleFetchAgentHistory(msg);
      case "fetch_recent_provider_sessions_request":
        return this.handleFetchRecentProviderSessions(msg);
      case "fetch_agent_request":
        return this.handleFetchAgent(msg.agentId, msg.requestId);
      default:
        return undefined;
    }
  }

  private dispatchAgentLifecycleMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "delete_agent_request":
        return this.handleDeleteAgentRequest(msg.agentId, msg.requestId);
      case "archive_agent_request":
        return this.handleArchiveAgentRequest(msg.agentId, msg.requestId);
      case "agent.unarchive.request":
        return this.handleUnarchiveAgentRequest(msg.agentId, msg.requestId);
      case "close_items_request":
        return this.handleCloseItemsRequest(msg);
      case "update_agent_request":
        return this.handleUpdateAgentRequest(msg.agentId, msg.name, msg.labels, msg.requestId);
      case "project.rename.request":
        return this.handleProjectRenameRequest(msg.projectId, msg.customName, msg.requestId);
      case "project.icon.set.request":
        return this.handleProjectIconSetRequest(msg);
      case "send_agent_message_request":
        return this.handleSendAgentMessageRequest(msg);
      case "wait_for_finish_request":
        return this.handleWaitForFinish(msg.agentId, msg.requestId, msg.timeoutMs);
      case "create_agent_request":
        return this.handleCreateAgentRequest(msg);
      case "resume_agent_request":
        return this.handleResumeAgentRequest(msg);
      case "import_agent_request":
        return this.handleImportAgentRequest(msg);
      case "refresh_agent_request":
        return this.handleRefreshAgentRequest(msg);
      case "cancel_agent_request":
        return this.handleCancelAgentRequest(msg.agentId, msg.requestId);
      case "agent_permission_response":
        return this.handleAgentPermissionResponse(msg.agentId, msg.requestId, msg.response);
      case "clear_agent_attention":
        return this.handleClearAgentAttention(msg.agentId, msg.requestId);
      default:
        return undefined;
    }
  }

  private dispatchConfigMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "set_agent_mode_request":
        return this.agentConfigSession.handleSetAgentModeRequest(msg);
      case "set_agent_model_request":
        return this.agentConfigSession.handleSetAgentModelRequest(msg);
      case "set_agent_feature_request":
        return this.agentConfigSession.handleSetAgentFeatureRequest(msg);
      case "set_agent_thinking_request":
        return this.agentConfigSession.handleSetAgentThinkingRequest(msg);
      case "agent.config.apply.request":
        return this.agentConfigSession.handleAgentConfigApplyRequest(msg);
      case "get_daemon_config_request":
        this.emit({
          type: "get_daemon_config_response",
          payload: {
            requestId: msg.requestId,
            config: toWireDaemonConfig(this.daemonConfigStore.get()),
          },
        });
        return undefined;
      case "set_daemon_config_request":
        return this.daemonConfigStore
          .patch((current) => {
            assertNoExternalRequiredPluginMutation(current.plugins, msg.config.plugins);
            return msg.config;
          })
          .then((config) => {
            return this.emit({
              type: "set_daemon_config_response",
              payload: {
                requestId: msg.requestId,
                config: toWireDaemonConfig(config),
              },
            });
          });
      case "read_project_config_request":
        return this.projectConfigSession.handleReadProjectConfigRequest(msg);
      case "write_project_config_request":
        return this.projectConfigSession.handleWriteProjectConfigRequest(msg);
      default:
        return this.dispatchDaemonMessage(msg, source);
    }
  }

  private dispatchDaemonMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "daemon.get_status.request":
        return this.daemonSession.handleGetStatusRequest(
          msg,
          source && this.getSourceLocalEndpoint?.(source),
        );
      case "daemon.tailscale.set.request":
        return this.daemonSession.handleSetTailscaleRequest(
          msg,
          source && this.getSourceLocalEndpoint?.(source),
        );
      case "daemon.clients.list.request":
        return this.daemonSession.handleListClientsRequest(msg, this.delivery);
      case "daemon.get_pairing_offer.request":
        return this.daemonSession.handleGetPairingOfferRequest(msg);
      case "daemon.config.reload.request":
        return this.daemonSession.handleConfigReloadRequest(msg);
      case "daemon.auth.password.set.request":
        return this.daemonSession.handleSetPasswordRequest(msg);
      case "hub.management.daemon.connect.request":
      case "hub.management.daemon.get_status.request":
      case "hub.management.daemon.disconnect.request":
      case "hub.management.daemon.permissions.update.request":
        return this.daemonSession.handleHubRelationshipRequest(msg);
      case "diagnostics.request":
        return this.daemonSession.handleDiagnosticsRequest(msg);
      case "daemon.update.request":
        return this.daemonSession.handleUpdateRequest(msg);
      default:
        return undefined;
    }
  }

  // eslint-disable-next-line complexity
  private dispatchCheckoutMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "diff.subscribe.request":
        return this.diffSession.subscribe(msg, this.delivery, (reply) => this.emit(reply));
      case "diff.unsubscribe.request":
        return this.delivery.release(msg.subscriptionId);
      case "checkout_status_request":
        return this.checkoutSession.handleStatusRequest(msg);
      case "checkout.commits.list.request":
        return this.checkoutSession.handleCommitsListRequest(msg);
      case "checkout.worktrees.list.request":
        return this.checkoutSession.handleWorktreesListRequest(msg);
      case "checkout.commits.file_diff.request":
        return this.checkoutSession.handleCommitFileDiffRequest(msg, this.delivery.requestSignal);
      case "validate_branch_request":
        return this.checkoutSession.handleValidateBranchRequest(msg);
      case "branch_suggestions_request":
        return this.checkoutSession.handleBranchSuggestionsRequest(msg);
      case "directory_suggestions_request":
        return this.handleDirectorySuggestionsRequest(msg);
      case "checkout.diff.get.request":
        return this.checkoutSession.handleReadDiffRequest(msg);
      case "subscribe_checkout_diff_request":
        return this.checkoutSession.handleSubscribeDiffRequest(msg, this.delivery);
      case "unsubscribe_checkout_diff_request":
        return this.checkoutSession.handleUnsubscribeDiffRequest(msg, this.delivery);
      case "checkout_switch_branch_request":
        return this.checkoutSession.handleCheckoutSwitchBranchRequest(msg);
      case "checkout.rename_branch.request":
        return this.checkoutSession.handleCheckoutRenameBranchRequest(msg);
      case "checkout_commit_request":
        return this.checkoutSession.handleCheckoutCommitRequest(msg);
      case "checkout_merge_request":
        return this.checkoutSession.handleCheckoutMergeRequest(msg);
      case "checkout_merge_from_base_request":
        return this.checkoutSession.handleCheckoutMergeFromBaseRequest(msg);
      case "checkout_pull_request":
        return this.checkoutSession.handleCheckoutPullRequest(msg);
      case "checkout_push_request":
        return this.checkoutSession.handleCheckoutPushRequest(msg);
      case "checkout.refresh.request":
        return this.checkoutSession.handleRefreshRequest(msg);
      case "checkout.discard_changes.request":
        return this.checkoutSession.handleCheckoutDiscardChangesRequest(msg);
      case "checkout_pr_create_request":
        return this.checkoutSession.handleCheckoutPrCreateRequest(msg);
      case "checkout_pr_merge_request":
        return this.checkoutSession.handleCheckoutPrMergeRequest(msg);
      case "checkout.forge.set_auto_merge.request":
      case "checkout.github.set_auto_merge.request":
        return this.checkoutSession.handleCheckoutForgeSetAutoMergeRequest(msg);
      case "checkout.forge.get_check_details.request":
      case "checkout.github.get_check_details.request":
        return this.checkoutSession.handleCheckoutForgeGetCheckDetailsRequest(msg);
      case "checkout_pr_status_request":
        return this.checkoutSession.handleCheckoutPrStatusRequest(msg);
      case "pull_request_timeline_request":
        return this.checkoutSession.handlePullRequestTimelineRequest(msg);
      case "forge.search.request":
      case "github_search_request":
        return this.checkoutSession.handleForgeSearchRequest(msg);
      case "stash_save_request":
        return this.checkoutSession.handleStashSaveRequest(msg);
      case "stash_pop_request":
        return this.checkoutSession.handleStashPopRequest(msg);
      case "stash_list_request":
        return this.checkoutSession.handleStashListRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceAndProjectMessage(
    msg: SessionInboundMessage,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "fetch_workspaces_request":
        return this.handleFetchWorkspacesRequest(msg);
      case "fetch_workspace_request":
        return this.handleFetchWorkspaceRequest(msg);
      case "project.list.request":
        return this.handleProjectListRequest(msg);
      case "project.suggestions.request":
        return this.handleProjectSuggestionsRequest(msg);
      case "paseo_worktree_list_request":
        return this.handlePaseoWorktreeListRequest(msg);
      case "paseo_worktree_archive_request":
        return this.handlePaseoWorktreeArchiveRequest(msg);
      case "create_paseo_worktree_request":
        return this.handleCreatePaseoWorktreeRequest(msg);
      // COMPAT(desktopEditorBridge): added in v0.1.88, remove after 2026-12-03 once old clients no longer call daemon editor RPCs.
      case "list_available_editors_request":
        return this.handleLegacyListAvailableEditorsRequest(msg);
      case "open_in_editor_request":
        return this.handleLegacyOpenInEditorRequest(msg);
      case "open_project_request":
        return this.handleOpenProjectRequest(msg);
      case "project.add.request":
        return this.handleProjectAddRequest(msg);
      case "project.create_directory.request":
        return this.handleProjectCreateDirectoryRequest(msg);
      case "workspace.github.search_repositories.request":
        return this.handleWorkspaceGithubSearchRepositoriesRequest(msg);
      case "project.github.clone.request":
        return this.handleProjectGithubCloneRequest(msg);
      case "archive_workspace_request":
        return this.handleArchiveWorkspaceRequest(msg);
      case "project.remove.request":
        return this.handleProjectRemoveRequest(msg);
      case "workspace.title.set.request":
        return this.handleWorkspaceTitleSetRequest(msg.workspaceId, msg.title, msg.requestId);
      case "workspace.pin.set.request":
        return this.handleWorkspacePinSetRequest(msg.workspaceId, msg.pinned, msg.requestId);
      case "workspace.base_branch.set.request":
        return this.handleWorkspaceBaseBranchSetRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceSetupMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    if (msg.type === "workspace_setup_status_request") {
      return this.handleWorkspaceSetupStatusRequest(msg);
    }
    if (msg.type === "workspace.setup.run.request") {
      return this.handleWorkspaceSetupRunRequest(msg);
    }
    return undefined;
  }

  private dispatchWorkspaceLabelMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "workspace.label.list.request":
        return this.handleWorkspaceLabelList(msg);
      case "workspace.label.assignment.set.request":
        return this.handleWorkspaceLabelAssignment(msg);
      case "workspace.label.update.request":
        return this.handleWorkspaceLabelUpdate(msg);
      case "workspace.label.delete.request":
        return this.handleWorkspaceLabelDelete(msg);
      case "workspace.label.delete.inspect.request":
        return this.handleWorkspaceLabelDeleteInspection(msg);
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceFileMessage(
    msg: SessionInboundMessage,
    source?: object,
  ): Promise<void> | undefined {
    switch (msg.type) {
      case "file_explorer_request":
        return this.workspaceFilesSession.handleFileExplorerRequest(msg, source);
      case "fs.file.subscribe.request":
        return this.workspaceFilesSession.handleFileSubscribeRequest(msg, this.delivery);
      case "fs.file.unsubscribe.request":
        return this.workspaceFilesSession.handleFileUnsubscribeRequest(msg, this.delivery);
      case "fs.file.write.request":
        return this.workspaceFilesSession.handleFileWriteRequest(msg);
      case "fs.entry.create.request":
        return this.workspaceFilesSession.handleFileEntryCreateRequest(msg);
      case "fs.entry.rename.request":
        return this.workspaceFilesSession.handleFileEntryRenameRequest(msg);
      case "fs.entry.duplicate.request":
        return this.workspaceFilesSession.handleFileEntryDuplicateRequest(msg);
      case "fs.entry.delete.request":
        return this.workspaceFilesSession.handleFileEntryDeleteRequest(msg);
      case "project_icon_request":
        return this.workspaceFilesSession.handleProjectIconRequest(msg);
      case "project.icon.get.request":
        return this.handleProjectIconGetRequest(msg.projectId, msg.requestId);
      case "file_download_token_request":
        return this.workspaceFilesSession.handleFileDownloadTokenRequest(msg);
      case "file.upload.request":
        this.workspaceFilesSession.handleFileUploadRequest(msg, this.delivery);
        return undefined;
      default:
        return undefined;
    }
  }

  private dispatchWorkspaceStateMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "workspace.recovery.inspect.request":
        return this.handleWorkspaceRecoveryInspectRequest(msg);
      case "workspace.archive.inspect.request":
        return this.handleWorkspaceArchiveInspectRequest(msg);
      case "workspace.archive.list.request":
        return this.handleWorkspaceArchiveListRequest(msg);
      case "workspace.recovery.restore.request":
        return this.handleWorkspaceRecoveryRestoreRequest(msg);
      case "workspace.archive.undo.request":
        return this.handleWorkspaceArchiveUndoRequest(msg);
      case "workspace.clear_attention.request":
        return this.handleWorkspaceClearAttentionRequest(msg);
      case "workspace.mark_unread.request":
        return this.handleWorkspaceMarkUnreadRequest(msg);
      default:
        return undefined;
    }
  }

  private dispatchProviderMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "list_provider_models_request":
        return this.providerCatalogSession.handleListProviderModelsRequest(msg);
      case "list_provider_modes_request":
        return this.providerCatalogSession.handleListProviderModesRequest(msg);
      case "list_provider_features_request":
        return this.providerCatalogSession.handleListProviderFeaturesRequest(msg);
      case "provider.controls.list.request":
        return this.providerCatalogSession.handleProviderControlsListRequest(msg);
      case "list_available_providers_request":
        return this.providerCatalogSession.handleListAvailableProvidersRequest(msg);
      case "get_providers_snapshot_request":
        return this.providerCatalogSession.handleGetProvidersSnapshotRequest(msg);
      case "refresh_providers_snapshot_request":
        return this.providerCatalogSession.handleRefreshProvidersSnapshotRequest(msg);
      case "provider_diagnostic_request":
        return this.providerCatalogSession.handleProviderDiagnosticRequest(msg);
      case "provider.installation.inspect.request":
        return this.providerCatalogSession.handleInspectProviderInstallationRequest(msg);
      case "provider.installation.check_updates.request":
        return this.providerCatalogSession.handleCheckProviderUpdatesRequest(msg);
      case "provider.installation.update.request":
        return this.providerCatalogSession.handleUpdateProviderRequest(msg);
      case "provider.instance.secrets.set.request":
        return this.providerCatalogSession.handleProviderInstanceSecretsSetRequest(msg);
      case "provider.usage.list.request":
        return this.usageSession.handleLegacyList(msg);
      case "usage.list_reports.request":
        return this.usageSession.handleListReports(msg);
      default:
        return undefined;
    }
  }

  private dispatchTerminalMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "start_workspace_script_request":
        return this.handleStartWorkspaceScriptRequest(msg);
      case "workspace.script.list.request":
        return this.handleWorkspaceScriptListRequest(msg);
      case "workspace.script.start.request":
        return this.handleWorkspaceScriptStartRequest(msg);
      case "workspace.script.stop.request":
        return this.handleWorkspaceScriptStopRequest(msg);
      case "workspace.script.tunnel.open.request":
        return this.handleWorkspaceScriptTunnelOpenRequest(msg);
      case "workspace.script.tunnel.close.request":
        return this.handleWorkspaceScriptTunnelCloseRequest(msg);
      default:
        return this.terminalController.dispatch(msg, this.delivery);
    }
  }

  private dispatchScheduleMessage(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "schedule/create":
        return this.scheduleSession.handleScheduleCreateRequest(msg);
      case "schedule/list":
        return this.scheduleSession.handleScheduleListRequest(msg);
      case "schedule/inspect":
        return this.scheduleSession.handleScheduleInspectRequest(msg);
      case "schedule/logs":
        return this.scheduleSession.handleScheduleLogsRequest(msg);
      case "schedule/pause":
        return this.scheduleSession.handleSchedulePauseRequest(msg);
      case "schedule/resume":
        return this.scheduleSession.handleScheduleResumeRequest(msg);
      case "schedule/delete":
        return this.scheduleSession.handleScheduleDeleteRequest(msg);
      case "schedule/run-once":
        return this.scheduleSession.handleScheduleRunOnceRequest(msg);
      case "schedule/update":
        return this.scheduleSession.handleScheduleUpdateRequest(msg);
      default:
        return undefined;
    }
  }

  private async dispatchMiscMessage(msg: SessionInboundMessage): Promise<void> {
    switch (msg.type) {
      case "list_commands_request":
        await this.handleListCommandsRequest(msg);
        return;
      case "register_push_token":
        this.handleRegisterPushToken(msg.token, msg.preferences);
        return;
      case "push.unregister.request":
        this.pushNotifications.revoke(msg.token);
        if (this.currentClientMetadata().pushToken?.trim() === msg.token.trim()) {
          this.currentClientMetadata().pushToken = null;
        }
        this.emit({
          type: "push.unregister.response",
          payload: { requestId: msg.requestId },
        });
        return;
      case "network.tunnel.create_ticket.request": {
        if (!this.createNetworkTunnelTicket) {
          throw new Error("Network tunnel is not available on this session");
        }
        const issued = this.createNetworkTunnelTicket(this.getPermissions());
        this.emit({
          type: "network.tunnel.create_ticket.response",
          payload: {
            requestId: msg.requestId,
            ticket: issued.ticket,
            expiresAtMs: issued.expiresAtMs,
          },
        });
        return;
      }
    }
  }

  public resetPeakInflight(): void {
    this.peakInflightRequests = this.inflightRequests;
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public async handleBinaryFrame(
    binaryFrame: Exclude<BinaryFrame, { kind: "plugin" }>,
    source: object,
  ): Promise<void> {
    if (binaryFrame.kind === "host_route") {
      this.connectedHostSession?.binary(binaryFrame.frame, source);
      return;
    }
    if (!this.authorization.allowsPermission("workspace.write")) {
      return;
    }
    if (binaryFrame.kind === "file_transfer") {
      await this.workspaceFilesSession.handleFileTransferFrame(binaryFrame.frame, source);
      return;
    }
    if (binaryFrame.kind === "terminal") {
      this.terminalController.handleBinaryFrame(binaryFrame.frame, source);
    }
  }

  private async handleRestartServerRequest(
    requestId: string,
    reason: string | undefined,
    options: { keepTerminals: boolean },
  ): Promise<void> {
    const lifecycleReason = normalizeClientRestartRpcReason(reason);
    const payload: { status: string } & Record<string, unknown> = {
      status: "restart_requested",
      clientId: this.clientId,
    };
    if (reason && reason.trim().length > 0) {
      payload.reason = reason;
    }
    payload.requestId = requestId;

    this.sessionLogger.warn(
      { reason: lifecycleReason, keepTerminals: options.keepTerminals },
      "Restart requested via websocket",
    );
    this.emit({
      type: "status",
      payload,
    });

    this.emitLifecycleIntent({
      type: "restart",
      clientId: this.clientId,
      requestId,
      reason: lifecycleReason,
      keepTerminals: options.keepTerminals,
    });
  }

  private async handleShutdownServerRequest(
    requestId: string,
    options: { keepTerminals: boolean },
  ): Promise<void> {
    const reason = CLIENT_SHUTDOWN_RPC_REASON;
    this.sessionLogger.warn(
      { reason, keepTerminals: options.keepTerminals },
      "Shutdown requested via websocket",
    );
    this.emit({
      type: "status",
      payload: {
        status: "shutdown_requested",
        clientId: this.clientId,
        requestId,
      },
    });

    this.emitLifecycleIntent({
      type: "shutdown",
      clientId: this.clientId,
      requestId,
      reason,
      keepTerminals: options.keepTerminals,
    });
  }

  private emitLifecycleIntent(intent: SessionLifecycleIntent): void {
    if (!this.onLifecycleIntent) {
      return;
    }
    try {
      this.onLifecycleIntent(intent);
    } catch (error) {
      this.sessionLogger.error({ err: error, intent }, "Lifecycle intent handler failed");
    }
  }

  private async handleDeleteAgentRequest(agentId: string, requestId: string): Promise<void> {
    this.sessionLogger.info({ agentId }, `Deleting agent ${agentId} from registry`);

    const knownAgent =
      this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
    const preClosure = this.agentManager.capturePreClosureActiveState(agentId);
    const releaseTeardownGuard = this.agentManager.beginAgentArchive(agentId);

    // File-backed storage still needs an early delete fence before closeAgent().
    beginAgentDeleteIfSupported(this.agentStorage, agentId);

    try {
      try {
        await closeAgentCommand({ agentManager: this.agentManager }, agentId, {
          caller: this.currentCaller(),
        });
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, agentId },
          `Failed to close agent ${agentId} during delete`,
        );
      }

      // Drain queued persistence from the just-closed agent before removing its
      // durable snapshot, otherwise an in-flight background write can recreate it.
      await this.agentManager.flush();

      // History goes before the record: if it cannot be removed, the request fails and the record
      // stays, so the user still sees the agent, can keep using it, and can delete it again.
      try {
        await this.agentManager.deleteAgentState(agentId);
      } catch (error) {
        abandonAgentDeleteIfSupported(this.agentStorage, agentId);
        throw error;
      }
      await this.agentStorage.remove(agentId);
      // Directory removal is daemon-wide; agent_deleted below stays a source-scoped RPC reply.
      if (knownAgent) {
        const title =
          "lifecycle" in knownAgent
            ? (knownAgent.config.title ?? null)
            : (knownAgent.title ?? null);
        await this.agentManager.notifyAgentRemoved(
          {
            id: knownAgent.id,
            workspaceId: knownAgent.workspaceId,
            internal: knownAgent.internal,
            title,
          },
          preClosure,
        );
      }
    } finally {
      releaseTeardownGuard();
    }

    this.emit({
      type: "agent_deleted",
      payload: {
        agentId,
        requestId,
      },
    });
  }

  private async handleArchiveAgentRequest(agentId: string, requestId: string): Promise<void> {
    this.sessionLogger.info({ agentId }, `Archiving agent ${agentId}`);

    const { archivedAt } = await this.archiveAgentForClose(agentId);

    this.emit({
      type: "agent_archived",
      payload: {
        agentId,
        archivedAt,
        requestId,
      },
    });
  }

  private async archiveAgentForClose(
    agentId: string,
    options?: { emitWorkspaceUpdate?: boolean },
  ): Promise<{ agentId: string; archivedAt: string; workspaceId: string | null }> {
    const { archivedAt, record: archivedRecord } = await archiveAgentCommand(
      {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      },
      agentId,
      { caller: this.currentCaller() },
    );

    let workspaceId = archivedRecord?.workspaceId ?? null;
    if (archivedRecord && this.agentUpdates.hasSubscription()) {
      const payload = await this.agentUpdates.emitStoredRecord(archivedRecord);
      workspaceId = payload?.workspaceId ?? workspaceId;
    }
    if (options?.emitWorkspaceUpdate !== false && workspaceId) {
      await this.emitWorkspaceUpdateForWorkspaceId(workspaceId);
    }

    return { agentId, archivedAt, workspaceId };
  }

  private async handleUnarchiveAgentRequest(agentId: string, requestId: string): Promise<void> {
    this.sessionLogger.info({ agentId, requestId }, `Unarchiving agent ${agentId}`);

    try {
      const preRecord = await this.agentStorage.get(agentId);
      const preLiveAgent = this.agentManager.getAgent(agentId);
      if ((!preRecord && !preLiveAgent) || preLiveAgent?.internal || preRecord?.internal) {
        throw new Error(`Unknown agent '${agentId}'`);
      }

      await unarchiveAgentState(this.agentStorage, this.agentManager, agentId);
      const record = await this.agentStorage.get(agentId);
      const liveAgent = this.agentManager.getAgent(agentId);
      if ((!record && !liveAgent) || liveAgent?.internal || record?.internal) {
        throw new Error(`Unknown agent '${agentId}'`);
      }
      if (record && !record.internal) {
        // Wait for any queued agent_update (including from a concurrent unarchive) so
        // agent.unarchive.response lands after the upsert.
        await this.agentUpdates.flushAgentUpdates(agentId);
      }

      this.emit({
        type: "agent.unarchive.response",
        payload: {
          requestId,
          agentId,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to unarchive agent");
      this.sessionLogger.error({ err: error, agentId, requestId }, "Failed to unarchive agent");
      this.emit({
        type: "agent.unarchive.response",
        payload: {
          requestId,
          agentId,
          error: message,
        },
      });
    }
  }

  private async handleDetachAgentRequest(agentId: string, requestId: string): Promise<void> {
    this.sessionLogger.info({ agentId, requestId }, "Detaching agent from parent");

    try {
      const result = await detachAgentCommand({ agentManager: this.agentManager }, agentId);
      const affectedWorkspaceIds = new Set<string>();

      if (!result.live) {
        const payload = await this.agentUpdates.emitStoredRecord(result.record);
        if (payload?.workspaceId) {
          affectedWorkspaceIds.add(payload.workspaceId);
        }
      } else if (result.record.workspaceId) {
        affectedWorkspaceIds.add(result.record.workspaceId);
      }

      if (result.previousParentAgentId) {
        const rootWorkspaceId = await this.resolveDelegationRootWorkspaceId(
          result.previousParentAgentId,
        );
        if (rootWorkspaceId) {
          affectedWorkspaceIds.add(rootWorkspaceId);
        }
      }

      await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);

      this.emit({
        type: "agent.detach.response",
        payload: {
          requestId,
          agentId,
          accepted: true,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to detach agent");
      this.sessionLogger.error({ err: error, agentId, requestId }, "Failed to detach agent");
      this.emit({
        type: "agent.detach.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: message,
        },
      });
    }
  }

  private async handleCloseItemsRequest(msg: CloseItemsRequest): Promise<void> {
    const CLOSE_ITEMS_CONCURRENCY = 5;
    const agentIds = msg.agentIds;
    const limit = pLimit(CLOSE_ITEMS_CONCURRENCY);
    const targetWorkspaceIds = new Set<string>();
    await Promise.all(
      agentIds.map(async (agentId) => {
        const workspaceId =
          this.agentManager.getAgent(agentId)?.workspaceId ??
          (await this.agentStorage.get(agentId).catch(() => null))?.workspaceId ??
          null;
        if (workspaceId) {
          targetWorkspaceIds.add(workspaceId);
        }
      }),
    );

    let archiveResults: Array<
      PromiseSettledResult<{ agentId: string; archivedAt: string; workspaceId: string | null }>
    > = [];

    await this.withCoalescedWorkspaceUpdates(
      targetWorkspaceIds,
      agentIds,
      async (affectedWorkspaceIds) => {
        archiveResults = await Promise.allSettled(
          agentIds.map((agentId) =>
            limit(async () => {
              const result = await this.archiveAgentForClose(agentId, {
                emitWorkspaceUpdate: false,
              });
              if (result.workspaceId) {
                affectedWorkspaceIds.add(result.workspaceId);
              }
              return result;
            }),
          ),
        );
      },
    );

    const agents: Array<{ agentId: string; archivedAt: string }> = [];
    const failedAgents: Array<{ agentId: string; error: string }> = [];
    for (let i = 0; i < archiveResults.length; i += 1) {
      const result = archiveResults[i];
      if (result.status === "fulfilled") {
        agents.push({ agentId: result.value.agentId, archivedAt: result.value.archivedAt });
      } else {
        const agentId = agentIds[i];
        const error = getErrorMessageOr(result.reason, "Failed to archive agent");
        this.sessionLogger.warn(
          { err: result.reason, agentId, requestId: msg.requestId },
          "Failed to archive agent during close_items batch",
        );
        failedAgents.push({ agentId, error });
      }
    }

    const terminals = [];
    for (const terminalId of msg.terminalIds) {
      try {
        terminals.push(this.terminalController.killTerminalForClose(terminalId));
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, terminalId, requestId: msg.requestId },
          "Failed to kill terminal during close_items batch",
        );
        terminals.push({
          terminalId,
          success: false,
        });
      }
    }

    this.emit({
      type: "close_items_response",
      payload: {
        agents,
        ...(failedAgents.length > 0 ? { failedAgents } : {}),
        terminals,
        requestId: msg.requestId,
      },
    });
  }

  private async unarchiveAgentByHandle(handle: AgentPersistenceHandle): Promise<{
    record: StoredAgentRecord;
    didUnarchive: boolean;
    originalArchivedAt: string | null;
  } | null> {
    const records = await this.agentStorage.listByProviderSession(
      handle.provider,
      handle.sessionId,
    );
    const matched = records.reduce<StoredAgentRecord | null>((latest, candidate) => {
      if (!latest) {
        return candidate;
      }
      const updatedDelta =
        Date.parse(resolveStoredAgentUpdatedAt(candidate)) -
        Date.parse(resolveStoredAgentUpdatedAt(latest));
      if (updatedDelta !== 0) {
        return updatedDelta > 0 ? candidate : latest;
      }
      return Date.parse(candidate.createdAt) > Date.parse(latest.createdAt) ? candidate : latest;
    }, null);
    if (!matched) {
      return null;
    }
    const didUnarchive = await unarchiveAgentState(
      this.agentStorage,
      this.agentManager,
      matched.id,
    );
    return {
      record: matched,
      didUnarchive,
      originalArchivedAt: matched.archivedAt ?? null,
    };
  }

  private async handleUpdateAgentRequest(
    agentId: string,
    name: string | undefined,
    labels: Record<string, string> | undefined,
    requestId: string,
  ): Promise<void> {
    this.sessionLogger.info(
      {
        agentId,
        requestId,
        hasName: typeof name === "string",
        labelCount: labels ? Object.keys(labels).length : 0,
      },
      "session: update_agent_request",
    );

    try {
      const result = await updateAgentCommand(
        { agentManager: this.agentManager },
        { agentId, name, labels },
      );

      if (!result.accepted) {
        this.emit({
          type: "update_agent_response",
          payload: {
            requestId,
            agentId,
            accepted: false,
            error: result.error,
          },
        });
        return;
      }

      this.emit({
        type: "update_agent_response",
        payload: { requestId, agentId, accepted: true, error: null },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "session: update_agent_request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to update agent: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "update_agent_response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to update agent"),
        },
      });
    }
  }

  private async handleProjectRenameRequest(
    projectId: string,
    customName: string | null,
    requestId: string,
  ): Promise<void> {
    this.sessionLogger.info(
      { projectId, requestId, hasCustomName: typeof customName === "string" },
      "session: project.rename.request",
    );

    try {
      const existing = await this.projectRegistry.get(projectId);
      if (!existing) {
        this.emit({
          type: "project.rename.response",
          payload: {
            requestId,
            projectId,
            accepted: false,
            customName: null,
            error: "Project not found",
          },
        });
        return;
      }

      const trimmed = customName?.trim() ?? "";
      const nextCustomName = trimmed.length === 0 ? null : trimmed;

      const updated = {
        ...existing,
        customName: nextCustomName,
        updatedAt: new Date().toISOString(),
      };
      await this.projectRegistry.upsert(updated);

      this.emit({
        type: "project.rename.response",
        payload: {
          requestId,
          projectId,
          accepted: true,
          customName: nextCustomName,
          error: null,
        },
      });

      // Emit a project.update so clients that track the project as an empty
      // project (no workspaces yet) receive the resolved name immediately.
      await this.emitProjectUpdate({ kind: "upsert", project: updated });

      // Re-emit descriptors for every workspace under this project so the new
      // resolved name lands in the UI immediately.
      const workspaces = await this.workspaceRegistry.listActive();
      const affectedWorkspaceIds = workspaces
        .filter((workspace) => workspace.projectId === existing.projectId)
        .map((workspace) => workspace.workspaceId);
      if (affectedWorkspaceIds.length > 0) {
        await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);
      }
    } catch (error) {
      this.sessionLogger.error(
        { err: error, projectId, requestId },
        "session: project.rename.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to rename project: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "project.rename.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          customName: null,
          error: getErrorMessageOr(error, "Failed to rename project"),
        },
      });
    }
  }

  private async handleProjectIconSetRequest(
    request: Extract<SessionInboundMessage, { type: "project.icon.set.request" }>,
  ): Promise<void> {
    const { projectId, requestId } = request;
    try {
      const updated = await this.projectIconStore.setCustomIcon({
        projectId,
        source: request.source,
        projects: this.projectRegistry,
      });

      this.emit({
        type: "project.icon.set.response",
        payload: { requestId, projectId, accepted: true, error: null },
      });
      await this.emitProjectUpdate({ kind: "upsert", project: updated });

      const affectedWorkspaceIds = (await this.workspaceRegistry.listActive())
        .filter((workspace) => workspace.projectId === projectId)
        .map((workspace) => workspace.workspaceId);
      if (affectedWorkspaceIds.length > 0) {
        await this.emitWorkspaceUpdatesForWorkspaceIds(affectedWorkspaceIds);
      }
    } catch (error) {
      this.emit({
        type: "project.icon.set.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to update project icon"),
        },
      });
    }
  }

  private async handleProjectIconGetRequest(projectId: string, requestId: string): Promise<void> {
    try {
      const project = await this.projectRegistry.get(projectId);
      if (!project) throw new Error("Project not found");

      const icon = await this.projectIcons.read(project);
      this.emit({
        type: "project.icon.get.response",
        payload: { projectId, icon, error: null, requestId },
      });
    } catch (error) {
      this.emit({
        type: "project.icon.get.response",
        payload: { projectId, icon: null, error: getErrorMessage(error), requestId },
      });
    }
  }

  private async handleProjectRemoveRequest(
    request: Extract<SessionInboundMessage, { type: "project.remove.request" }>,
  ): Promise<void> {
    const { projectId, requestId } = request;
    const force = request.force === true;
    this.sessionLogger.info({ projectId, requestId, force }, "session: project.remove.request");

    let removedWorkspaceIds: string[] = [];
    try {
      const project = await this.projectRegistry.get(projectId);
      const resolvedProjectId = project?.projectId ?? projectId;
      const projectWorkspaces = (await this.workspaceRegistry.listActive()).filter(
        (workspace) => workspace.projectId === resolvedProjectId,
      );
      const activeWorkspaces = projectWorkspaces.filter((workspace) => !workspace.archivedAt);

      // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once client floor >= v0.22.0.
      // Clients without workspace_archive_warnings keep the legacy flow (records archived, directories untouched).
      if (!this.supports(CLIENT_CAPS.workspaceArchiveWarnings)) {
        await this.removeProjectLegacy({
          projectId,
          resolvedProjectId,
          projectWorkspaces,
          activeWorkspaceIds: activeWorkspaces.map((workspace) => workspace.workspaceId),
          removedWorkspaceIds,
          requestId,
        });
        return;
      }

      const archiveResult = await this.createWorkspaceArchive().archiveSet({
        workspaces: activeWorkspaces,
        force,
        requestId,
      });
      removedWorkspaceIds = archiveResult.archivedWorkspaceIds;

      if (archiveResult.status === "blocked") {
        this.emit({
          type: "project.remove.response",
          payload: {
            requestId,
            projectId,
            accepted: false,
            removedWorkspaceIds,
            error: formatArchiveWarningsSummary(
              archiveResult.blocked.flatMap((entry) => entry.warnings),
            ),
            blocked: archiveResult.blocked,
          },
        });
        return;
      }

      if (archiveResult.status === "directory_left_behind") {
        const { path: leftBehindPath, reason } = archiveResult.leftBehind;
        const message = `Couldn't delete ${leftBehindPath}: ${reason}. The project was kept.`;
        this.sessionLogger.warn(
          {
            projectId,
            requestId,
            workspaceId: archiveResult.leftBehind.workspaceId,
            path: leftBehindPath,
            reason,
          },
          "session: project.remove.request kept project after disposal left directory behind",
        );
        this.emit({
          type: "project.remove.response",
          payload: {
            requestId,
            projectId,
            accepted: false,
            removedWorkspaceIds,
            error: message,
          },
        });
        return;
      }

      if (archiveResult.status === "failed") {
        throw archiveResult.error;
      }

      await this.finalizeRemovedProject({
        projectId,
        resolvedProjectId,
        projectWorkspaces,
        removedWorkspaceIds,
      });

      this.emit({
        type: "project.remove.response",
        payload: {
          requestId,
          projectId,
          accepted: true,
          removedWorkspaceIds,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, projectId, requestId },
        "session: project.remove.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to remove project: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "project.remove.response",
        payload: {
          requestId,
          projectId,
          accepted: false,
          removedWorkspaceIds,
          error: getErrorMessageOr(error, "Failed to remove project"),
        },
      });
    }
  }

  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once client floor >= v0.22.0.
  private async removeProjectLegacy(input: {
    projectId: string;
    resolvedProjectId: string;
    projectWorkspaces: readonly PersistedWorkspaceRecord[];
    activeWorkspaceIds: string[];
    removedWorkspaceIds: string[];
    requestId: string;
  }): Promise<void> {
    const {
      projectId,
      resolvedProjectId,
      projectWorkspaces,
      activeWorkspaceIds,
      removedWorkspaceIds,
      requestId,
    } = input;

    this.markWorkspaceArchiving(activeWorkspaceIds, new Date().toISOString());
    try {
      if (activeWorkspaceIds.length > 0) {
        await this.publishWorkspaceArchiveUpdates(activeWorkspaceIds);
      }
      for (const workspaceId of activeWorkspaceIds) {
        const archivedAt = new Date().toISOString();
        await archiveWorkspaceContents(
          {
            agentManager: this.agentManager,
            agentStorage: this.agentStorage,
            killTerminalsForWorkspace: (id) =>
              this.terminalController.killTerminalsForWorkspace(id),
            sessionLogger: this.sessionLogger,
          },
          workspaceId,
          archivedAt,
        );
        await this.archiveWorkspaceRecord(workspaceId, archivedAt);
        removedWorkspaceIds.push(workspaceId);
      }

      await this.finalizeRemovedProject({
        projectId,
        resolvedProjectId,
        projectWorkspaces,
        removedWorkspaceIds,
      });
    } finally {
      this.clearWorkspaceArchiving(activeWorkspaceIds);
      if (activeWorkspaceIds.length > 0) {
        await this.publishWorkspaceArchiveUpdates(activeWorkspaceIds);
      }
    }

    this.emit({
      type: "project.remove.response",
      payload: {
        requestId,
        projectId,
        accepted: true,
        removedWorkspaceIds,
        error: null,
      },
    });
  }

  private async finalizeRemovedProject(input: {
    projectId: string;
    resolvedProjectId: string;
    projectWorkspaces: readonly PersistedWorkspaceRecord[];
    removedWorkspaceIds: readonly string[];
  }): Promise<void> {
    const { projectId, resolvedProjectId, projectWorkspaces, removedWorkspaceIds } = input;
    await this.projectRegistry.remove(resolvedProjectId);
    await this.projectIconStore.removeCustomIcon(resolvedProjectId).catch((error) => {
      this.sessionLogger.warn(
        { err: error, projectId: resolvedProjectId },
        "Failed to clean up removed project icon",
      );
    });

    const updateIds =
      removedWorkspaceIds.length > 0
        ? removedWorkspaceIds
        : [projectWorkspaces[0]?.workspaceId ?? projectId];
    await this.emitWorkspaceUpdatesForWorkspaceIds(updateIds, { removedProjectId: projectId });
  }

  private async handleWorkspaceTitleSetRequest(
    workspaceId: string,
    title: string | null,
    requestId: string,
  ): Promise<void> {
    this.sessionLogger.info(
      { workspaceId, requestId, hasTitle: typeof title === "string" },
      "session: workspace.title.set.request",
    );

    try {
      const trimmed = title?.trim() ?? "";
      const nextTitle = trimmed.length === 0 ? null : trimmed;
      const updatedAt = new Date().toISOString();
      const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
        ...existing,
        title: nextTitle,
        updatedAt,
      }));
      if (!updated) {
        this.emit({
          type: "workspace.title.set.response",
          payload: {
            requestId,
            workspaceId,
            accepted: false,
            title: null,
            error: "Workspace not found",
          },
        });
        return;
      }

      this.emit({
        type: "workspace.title.set.response",
        payload: {
          requestId,
          workspaceId,
          accepted: true,
          title: nextTitle,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, workspaceId, requestId },
        "session: workspace.title.set.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to set workspace title: ${getErrorMessage(error)}`,
        },
      });
      this.emit({
        type: "workspace.title.set.response",
        payload: {
          requestId,
          workspaceId,
          accepted: false,
          title: null,
          error: getErrorMessageOr(error, "Failed to set workspace title"),
        },
      });
    }
  }

  private async handleAgentMetadataUpdateRequest(
    request: Extract<SessionInboundMessage, { type: "agent.metadata.update.request" }>,
  ): Promise<void> {
    const { agentId, patch, requestId } = request;
    this.sessionLogger.info({ agentId, requestId }, "session: agent.metadata.update.request");
    try {
      const metadata = await this.agentManager.setMetadata(agentId, patch);
      this.emit({
        type: "agent.metadata.update.response",
        payload: { requestId, agentId, accepted: true, metadata, error: null },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "session: agent.metadata.update.request error",
      );
      this.emit({
        type: "agent.metadata.update.response",
        payload: {
          requestId,
          agentId,
          accepted: false,
          metadata: null,
          error: getErrorMessageOr(error, "Failed to update agent metadata"),
        },
      });
    }
  }

  private async handleWorkspaceMetadataUpdateRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.metadata.update.request" }>,
  ): Promise<void> {
    const { workspaceId, patch, requestId } = request;
    this.sessionLogger.info(
      { workspaceId, requestId },
      "session: workspace.metadata.update.request",
    );
    const reject = (error: string) =>
      this.emit({
        type: "workspace.metadata.update.response",
        payload: { requestId, workspaceId, accepted: false, metadata: null, error },
      });
    try {
      const updatedAt = new Date().toISOString();
      const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
        ...existing,
        metadata: applyRecordPatch(existing.metadata, patch),
        updatedAt,
      }));
      if (!updated) {
        reject("Workspace not found");
        return;
      }
      this.emit({
        type: "workspace.metadata.update.response",
        payload: {
          requestId,
          workspaceId,
          accepted: true,
          metadata: updated.metadata,
          error: null,
        },
      });
      await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
    } catch (error) {
      this.sessionLogger.error(
        { err: error, workspaceId, requestId },
        "session: workspace.metadata.update.request error",
      );
      reject(getErrorMessageOr(error, "Failed to update workspace metadata"));
    }
  }

  private async handleWorkspaceBaseBranchSetRequest(
    msg: WorkspaceBaseBranchSetRequest,
  ): Promise<void> {
    try {
      this.workspaceBaseBranch ??= createWorkspaceBaseBranchService({
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        workspaceRegistry: this.workspaceRegistry,
        workspaceGitService: this.workspaceGitService,
      });
      const baseRef = await this.workspaceBaseBranch.setBaseBranch(msg);
      this.emit({
        type: "workspace.base_branch.set.response",
        payload: {
          requestId: msg.requestId,
          workspaceId: msg.workspaceId,
          accepted: true,
          baseRef,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.base_branch.set.response",
        payload: {
          requestId: msg.requestId,
          workspaceId: msg.workspaceId,
          accepted: false,
          baseRef: null,
          error: getErrorMessage(error),
        },
      });
    }
  }

  private async handleWorkspacePinSetRequest(
    workspaceId: string,
    pinned: boolean,
    requestId: string,
  ): Promise<void> {
    const logContext = { workspaceId, pinned, requestId };
    this.sessionLogger.info(logContext, "session: workspace.pin.set.request");
    const emitResponse = (accepted: boolean, pinnedAt: string | null, error: string | null) => {
      this.emit({
        type: "workspace.pin.set.response",
        payload: { requestId, workspaceId, accepted, pinnedAt, error },
      });
    };

    try {
      const nextPinnedAt = pinned ? new Date().toISOString() : null;
      const updatedAt = new Date().toISOString();
      const updated = await this.workspaceRegistry.update(workspaceId, (existing) => ({
        ...existing,
        pinnedAt: nextPinnedAt,
        updatedAt,
      }));
      if (!updated) {
        emitResponse(false, null, "Workspace not found");
        return;
      }
      emitResponse(true, nextPinnedAt, null);
      await this.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);
    } catch (error) {
      this.sessionLogger.error(
        { ...logContext, err: error },
        "session: workspace.pin.set.request error",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to pin workspace: ${getErrorMessage(error)}`,
        },
      });
      emitResponse(false, null, getErrorMessageOr(error, "Failed to pin workspace"));
    }
  }

  private async handleWorkspaceArchiveListRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.archive.list.request" }>,
  ): Promise<void> {
    const listed = await listArchivedWorkspaces({
      dependencies: {
        workspaceRegistry: this.workspaceRegistry,
        listProjects: () => this.projectRegistry.list(),
        agentStorage: this.agentStorage,
      },
      request: {
        ...request,
        includeProjectless: this.supports(CLIENT_CAPS.projectlessWorkspaces),
      },
    });
    this.emit({
      type: "workspace.archive.list.response",
      payload: { requestId: request.requestId, ...listed },
    });
  }

  private async handleWorkspaceRecoveryInspectRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.recovery.inspect.request" }>,
  ): Promise<void> {
    const state = await this.workspaceRecovery.inspect(request.workspaceId);
    this.emit({
      type: "workspace.recovery.inspect.response",
      payload: {
        requestId: request.requestId,
        state,
      },
    });
  }

  private async handleWorkspaceRecoveryRestoreRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.recovery.restore.request" }>,
  ): Promise<void> {
    try {
      await this.restoreWorkspaceAndEmit(request.workspaceId);
      this.emit({
        type: "workspace.recovery.restore.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: true,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to recover workspace");
      this.sessionLogger.warn(
        { err: error, workspaceId: request.workspaceId, requestId: request.requestId },
        "session: workspace.recovery.restore.request rejected",
      );
      this.emit({
        type: "workspace.recovery.restore.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: false,
          error: message,
        },
      });
    }
  }

  /**
   * Handle text message to agent (with optional image attachments)
   */
  private async handleSendAgentMessage(
    agentId: string,
    text: string,
    messageId?: string,
    images?: Array<{ data: string; mimeType: string }>,
    attachments?: AgentAttachment[],
    runOptions?: AgentRunOptions,
    options?: { spokenInput?: boolean },
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    this.sessionLogger.info(
      {
        agentId,
        textPreview: text.substring(0, 50),
        imageCount: images?.length ?? 0,
        attachmentCount: attachments?.length ?? 0,
      },
      `Sending text to agent ${agentId}${
        images && images.length > 0 ? ` with ${images.length} image attachment(s)` : ""
      }${
        attachments && attachments.length > 0
          ? ` and ${attachments.length} structured attachment(s)`
          : ""
      }`,
    );

    const promptText = options?.spokenInput ? wrapSpokenInput(text) : text;
    const prompt = buildAgentPrompt(promptText, images, attachments);

    try {
      const identity = this.promptIdentity(this.accessSession?.promptAuthor());
      await sendPromptToAgent({
        agentMessages: this.agentMessages,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        agentId,
        prompt,
        identity,
        messageId,
        runOptions,
        // A typed or spoken message from the human answers any permission the
        // agent is blocked on.
        clearPendingPermissions: true,
        logger: this.sessionLogger,
      });
      return { ok: true };
    } catch (error) {
      this.handleAgentRunError(agentId, error, "Failed to send agent message");
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Handle create agent request
   */
  private creationUpdate(snapshot: CreationSnapshot): SessionOutboundMessage {
    return {
      type: snapshot.kind === "workspace" ? "workspace.create.update" : "agent.create.update",
      payload: snapshot,
    };
  }

  private async handleCreationSubscription(
    request: Extract<SessionInboundMessage, { type: "creation.subscribe.request" }>,
    source?: object,
  ): Promise<void> {
    let unsubscribe = () => {};
    let latestSnapshot: CreationSnapshot | null = null;
    const owner =
      request.subscribe === false
        ? undefined
        : this.delivery.begin(
            "creation",
            undefined,
            () => unsubscribe(),
            JSON.stringify([request.kind, request.idempotencyKey]),
            {
              allow: () =>
                !this.authorization.hasScope() ||
                latestSnapshot === null ||
                allowsCreationSnapshot(latestSnapshot, this.scopeResolver),
            },
          );
    try {
      const observation = await this.creationService.subscribe(
        request.kind,
        request.idempotencyKey,
        (snapshot) => {
          latestSnapshot = snapshot;
          if (
            this.authorization.hasScope() &&
            !allowsCreationSnapshot(snapshot, this.scopeResolver)
          ) {
            return;
          }
          owner?.emit(this.creationUpdate(snapshot));
        },
      );
      unsubscribe = observation.unsubscribe;
      latestSnapshot = observation.snapshot;
      if (
        this.authorization.hasScope() &&
        observation.snapshot !== null &&
        !allowsCreationSnapshot(observation.snapshot, this.scopeResolver)
      ) {
        unsubscribe();
        await owner?.release();
        const reason = `Creation ${request.idempotencyKey} is outside session scope`;
        this.emitAccessDenied({
          operation: request.type,
          requirement: SCOPE_DENIAL_REQUIREMENT,
          reason,
        });
        this.emitForSource(
          {
            type: "rpc_error",
            payload: {
              requestId: request.requestId,
              requestType: request.type,
              error: reason,
              code: "access_denied",
            },
          },
          source,
        );
        return;
      }
      if (!owner || owner.signal.aborted) unsubscribe();
      this.emitForSource(
        {
          type: "creation.subscribe.response",
          payload: {
            requestId: request.requestId,
            subscriptionId: owner?.responseId,
            snapshot: observation.snapshot,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      await owner?.release();
      this.emitForSource(
        {
          type: "creation.subscribe.response",
          payload: {
            requestId: request.requestId,
            snapshot: null,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private creationResourceExists = async (
    kind: "workspace" | "agent",
    id: string,
  ): Promise<boolean> =>
    kind === "workspace"
      ? (await this.workspaceRegistry.get(id)) !== null
      : this.agentManager.getAgent(id) != null || (await this.agentStorage.get(id)) !== null;

  private createRequestedAgent(
    request: AgentCreateRequest,
    observer?: (snapshot: CreationSnapshot) => void,
  ): Promise<CreationSnapshot> {
    const { requestId, type: _type, subscribe: _subscribe, idempotencyKey, ...intent } = request;
    return this.creationService.create(
      {
        kind: "agent",
        key: idempotencyKey ?? requestId,
        request: intent,
        workspaceId: request.workspaceId,
        agentId: request.agentId,
        hasAgent: true,
        hasPrompt: hasInitialCreationPrompt(request),
        exists: this.creationResourceExists,
        readAgent: async (id) => {
          const record = await this.agentStorage.get(id);
          return record ? this.buildStoredAgentPayload(record) : null;
        },
        createAgent: (id, _workspace, onReady) =>
          this.createSessionAgent({ ...request, type: "create_agent_request" }, id, onReady),
      },
      observer,
    );
  }

  private async handleAgentCreation(request: AgentCreateRequest, source?: object): Promise<void> {
    const { requestId, subscribe } = request;
    const progress = subscribe
      ? this.delivery.operation(
          (message) =>
            message.type === "workspace.create.update" || message.type === "agent.create.update",
          () => {},
        )
      : undefined;
    try {
      const creation = await this.createRequestedAgent(
        request,
        progress ? (snapshot) => progress.emit(this.creationUpdate(snapshot)) : undefined,
      );
      this.emitForSource(
        {
          type: "agent.create.response",
          payload: { requestId, agent: creation.agent ?? null, error: creation.error, creation },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.create.response",
          payload: {
            requestId,
            agent: null,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    } finally {
      await progress?.release();
    }
  }

  private async handleWorkspaceCreation(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    source?: object,
  ): Promise<void> {
    const { requestId, subscribe, type: _type, idempotencyKey, ...intent } = request;
    const progress = subscribe
      ? this.delivery.operation(
          (message) =>
            message.type === "workspace.create.update" || message.type === "agent.create.update",
          () => {},
        )
      : undefined;
    try {
      if (
        request.agent &&
        !this.authorization.allowsPermission("workspace.write") &&
        !this.authorization.allowsPermission("hub.execute")
      ) {
        throw new Error("Session is not authorized to create an agent");
      }
      const agentInput = request.agent;
      const preResolvedAgentPrompt = agentInput
        ? await resolveAgentPrompt({
            paseoHome: this.paseoHome,
            text: agentInput.initialPrompt?.trim() ?? "",
            images: agentInput.images,
            attachments: agentInput.attachments,
            logger: this.sessionLogger,
          })
        : undefined;
      const creation = await this.creationService.create(
        {
          kind: "workspace",
          key: idempotencyKey ?? requestId,
          request: intent,
          workspaceId: request.workspaceId,
          agentId: agentInput?.agentId,
          hasAgent: Boolean(agentInput),
          hasPrompt: hasInitialCreationPrompt(agentInput),
          exists: this.creationResourceExists,
          provision: async (id) => {
            const descriptor = await this.createRequestedWorkspace(
              {
                ...request,
                firstAgentContext: agentInput
                  ? {
                      prompt: agentInput.initialPrompt?.trim() || undefined,
                      attachments: agentInput.attachments,
                    }
                  : request.firstAgentContext,
              },
              id,
            );
            const workspace = await this.workspaceRegistry.get(descriptor.id);
            return {
              workspace: descriptor,
              setupSkippedReason: workspace?.untrustedSource
                ? formatWorkspaceAutomationBlockedMessage(workspace.untrustedSource)
                : undefined,
            };
          },
          createAgent: agentInput
            ? async (id, workspace, onReady) => {
                if (!workspace?.workspaceDirectory)
                  throw new Error("Created workspace has no directory");
                let relativeCwd = ".";
                if (request.source.kind === "managed_directory") {
                  const trimmedCwd = agentInput.config.cwd.trim();
                  if (
                    trimmedCwd.length > 0 &&
                    resolve(trimmedCwd) !== resolve(workspace.workspaceDirectory)
                  ) {
                    throw new Error("Agent directory must be inside the workspace source");
                  }
                } else {
                  const sourceCwd =
                    request.source.kind === "directory"
                      ? request.source.path
                      : await resolveWorktreeSourceCwd(request.source, this.projectRegistry);
                  relativeCwd = relative(resolve(sourceCwd), resolve(agentInput.config.cwd));
                  if (
                    relativeCwd === ".." ||
                    relativeCwd.startsWith(`..${sep}`) ||
                    isAbsolute(relativeCwd)
                  )
                    throw new Error("Agent directory must be inside the workspace source");
                }
                return this.createSessionAgent(
                  {
                    ...agentInput,
                    type: "create_agent_request",
                    requestId,
                    config: {
                      ...agentInput.config,
                      cwd: resolve(workspace.workspaceDirectory, relativeCwd),
                    },
                    workspaceId: workspace.id,
                  },
                  id,
                  onReady,
                  preResolvedAgentPrompt,
                );
              }
            : undefined,
        },
        progress ? (snapshot) => progress.emit(this.creationUpdate(snapshot)) : undefined,
      );
      this.emitForSource(
        {
          type: "workspace.create.response",
          payload: {
            requestId,
            workspace: creation.workspace ?? null,
            agent: creation.agent,
            creation,
            setupSkippedReason: creation.setupSkippedReason,
            error: creation.error,
            errorCode: creation.errorCode,
            setupTerminalId: null,
          },
        },
        source,
      );
    } catch (error) {
      const { code, message } = toWireError(error);
      this.emitForSource(
        {
          type: "workspace.create.response",
          payload: {
            requestId,
            workspace: null,
            error: message,
            errorCode: code,
            setupTerminalId: null,
          },
        },
        source,
      );
    } finally {
      await progress?.release();
    }
  }

  private async handleCreateAgentRequest(msg: CreateAgentRequestMessage): Promise<void> {
    try {
      let agent: AgentSnapshotPayload;
      if (msg.idempotencyKey !== undefined) {
        if (msg.initialPrompt !== undefined) {
          throw new Error("Idempotent creation requires sending the initial prompt separately");
        }
        const creation = await this.createRequestedAgent({ ...msg, type: "agent.create.request" });
        if (creation.error || !creation.agent)
          throw new SessionRequestError(
            creation.errorCode ?? "unknown",
            creation.error ?? "Agent creation failed",
          );
        const record = await this.agentStorage.get(creation.agent.id);
        if (!record) throw new Error("Previously created agent no longer exists");
        agent = this.buildStoredAgentPayload(record);
      } else {
        ({ agent } = await this.createSessionAgent(msg));
      }
      this.emit({
        type: "status",
        payload: {
          status: "agent_created",
          agentId: agent.id,
          requestId: msg.requestId,
          agent,
        },
      });
    } catch (error) {
      const wireError = toWireError(error);
      this.sessionLogger.error({ err: error }, "Failed to create agent");
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: msg.requestId,
          error: wireError.message,
          errorCode: wireError.code,
        },
      });
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to create agent: ${wireError.message}`,
        },
      });
    }
  }

  private validatePublicAgentWorkspaceIntent(request: CreateAgentRequestMessage): void {
    if (request.git !== undefined || request.worktreeName !== undefined) {
      throw new Error(
        "Legacy git/worktreeName agent placement was removed. Use createWorkspace({ source, agent, idempotencyKey }) to create a workspace with an agent, or create the workspace first and pass workspaceId.",
      );
    }
    if (request.internal)
      throw new Error(
        "Public internal agents were removed; create a background workspace instead.",
      );
  }

  private async createSessionAgent(
    msg: CreateAgentRequestMessage,
    agentId?: string,
    onAgentReady?: (agent: AgentSnapshotPayload) => Promise<void>,
    preResolvedPrompt?: ResolvedAgentPrompt,
  ): Promise<CreatedAgent> {
    const {
      config,
      worktreeName,
      initialPrompt,
      clientMessageId,
      outputSchema,
      worktree,
      autoArchive,
      images,
      attachments,
      env,
    } = msg;
    this.sessionLogger.info(
      { cwd: config.cwd, provider: config.provider, worktreeName },
      `Creating agent in ${config.cwd} (${config.provider})${
        worktreeName ? ` with worktree ${worktreeName}` : ""
      }`,
    );

    let createdWorktreeForCleanup: CreatePaseoWorktreeWorkflowResult | null = null;
    let createdAgentId: string | null = null;
    try {
      const requestedCwd = resolve(config.cwd);
      const needsRequestedDirectory = Boolean(worktree) || (!msg.workspaceId && !msg.callerAgentId);
      if (needsRequestedDirectory && !(await this.filesystem.isDirectory(requestedCwd))) {
        throw new Error(`Working directory does not exist or is not a directory: ${requestedCwd}`);
      }
      this.validatePublicAgentWorkspaceIntent(msg);
      const trimmedPrompt = initialPrompt?.trim();
      const effectiveAgentId = agentId ?? (hasInitialCreationPrompt(msg) ? uuidv4() : undefined);
      await this.enforceInitialPromptPolicy(msg, effectiveAgentId, trimmedPrompt, requestedCwd);
      // Reject attachments before provisioning a workspace or worktree.
      const resolvedPrompt =
        preResolvedPrompt ??
        (await resolveAgentPrompt({
          paseoHome: this.paseoHome,
          text: trimmedPrompt ?? "",
          images,
          attachments,
          logger: this.sessionLogger,
        }));
      const { provisionalTitle } = resolveCreateAgentTitles({
        configTitle: config.title,
        initialPrompt: trimmedPrompt,
      });

      const firstAgentContext = withInlineImageCount(
        { prompt: trimmedPrompt || undefined, attachments },
        images,
      );
      const workspacePromptTitle = resolveFirstAgentPromptTitle(firstAgentContext);
      const createdWorktree = await this.createAgentLifecycleDispatch.createWorktreeForRequest({
        cwd: config.cwd,
        target: worktree,
        firstAgentContext,
        firstAgentSelection: config,
        ...(await this.workspaceBackgroundIntent(msg.background, msg.callerAgentId)),
      });
      createdWorktreeForCleanup = createdWorktree;
      const resolvedIntent = await this.resolveSessionCreateAgentIntent({
        request: msg,
        createdWorktree,
        workspacePromptTitle,
      });
      const resolvedCwd = resolve(resolvedIntent.config.cwd);
      if (!(await this.filesystem.isDirectory(resolvedCwd))) {
        throw new Error(`Working directory does not exist or is not a directory: ${resolvedCwd}`);
      }

      const { snapshot, liveSnapshot, initialPromptStarted } = await createAgentCommand(
        {
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          logger: this.sessionLogger,
          paseoHome: this.paseoHome,
          worktreesRoot: this.worktreesRoot,
          providerSnapshotManager: this.providerSnapshotManager,
        },
        {
          kind: "session",
          onAgentReady: async (agent) => {
            createdAgentId = agent.id;
            await onAgentReady?.(await this.buildAgentPayload(agent));
          },
          agentId: effectiveAgentId,
          config: resolvedIntent.config,
          workspaceId: resolvedIntent.intent.workspaceId,
          background: resolvedIntent.background,
          initialPrompt,
          source: msg.callerAgentId
            ? { kind: "agent-message", agentId: msg.callerAgentId }
            : undefined,
          author: msg.callerAgentId ? undefined : this.accessSession?.promptAuthor(),
          caller: this.currentCaller(msg.callerAgentId),
          clientMessageId,
          outputSchema,
          images,
          attachments,
          resolvedPrompt,
          labels: resolvedIntent.intent.labels,
          metadata: msg.metadata,
          env,
          provisionalTitle,
          firstAgentContext,
        },
      );
      createdAgentId = snapshot.id;
      // `snapshot` predates the initial prompt; subscribers keep the last state they receive.
      await this.agentUpdates.forwardLiveAgent(
        this.agentManager.getAgent(snapshot.id) ?? liveSnapshot,
      );
      if (resolvedIntent.createdDirectoryWorkspace && hasInitialCreationPrompt(msg)) {
        this.workspaceAutoName.scheduleForDirectory(
          {
            workspaceId: resolvedIntent.intent.workspaceId,
            cwd: resolvedIntent.config.cwd,
            firstAgentContext,
          },
          {
            currentSelection: this.getFocusedOrFallbackAgentSelectionForCwd(
              resolvedIntent.config.cwd,
              this.getAgentSelectionFromSnapshot(liveSnapshot.config, liveSnapshot.runtimeInfo),
            ),
          },
        );
      }
      this.createAgentLifecycleDispatch.registerAutoArchiveIfRequested({
        autoArchive,
        agentId: snapshot.id,
        createdWorktree,
      });
      this.sessionLogger.info(
        { agentId: snapshot.id, provider: snapshot.provider },
        "Created agent",
      );
      return { agent: await this.buildAgentPayload(liveSnapshot), initialPromptStarted };
    } catch (error) {
      await this.createAgentLifecycleDispatch.cleanupCreatedWorktreeAfterFailedAgentCreate({
        createdWorktree: createdWorktreeForCleanup,
        createdAgentId,
      });
      throw error;
    }
  }

  private async resolveSessionCreateAgentIntent(input: {
    request: CreateAgentRequestMessage;
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
    workspacePromptTitle: string | null;
  }): Promise<ResolvedSessionCreateAgentIntent> {
    const { request, createdWorktree } = input;
    const callerAgent = await this.resolveCreationCaller(request.callerAgentId);

    let config = request.config;

    const intent = await resolveCreateAgentIntent({
      explicitWorkspaceId: createdWorktree?.workspace.workspaceId ?? request.workspaceId,
      caller: callerAgent,
      labels: request.labels,
      resolveWorkspace: async (workspaceId) => {
        if (createdWorktree?.workspace.workspaceId === workspaceId) {
          return { workspaceId, cwd: createdWorktree.workspace.cwd };
        }
        const workspace = await this.workspaceRegistry.get(workspaceId);
        if (!workspace || workspace.archivedAt) {
          throw new Error(`Workspace ${workspaceId} not found`);
        }
        return { workspaceId, cwd: workspace.cwd };
      },
      createWorkspace: async () => ({
        workspaceId: await this.workspaceProvisioning.resolveOrCreateWorkspaceIdForCreateAgent({
          createdWorktree: null,
          cwd: config.cwd,
          initialTitle: input.workspacePromptTitle,
          background: inheritWorkspaceBackground(request.background, callerAgent),
          callerWorkspaceId: callerAgent?.workspaceId,
        }),
        cwd: config.cwd,
      }),
    });
    config = { ...config, cwd: intent.cwd };

    return {
      config,
      intent,
      background: inheritAgentBackground(request.background, callerAgent),
      createdDirectoryWorkspace: !createdWorktree && !request.workspaceId && !callerAgent,
    };
  }

  private async handleResumeAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "resume_agent_request" }>,
  ): Promise<void> {
    const { handle, overrides, requestId } = msg;
    if (!handle) {
      this.sessionLogger.warn("Resume request missing persistence handle");
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: "Unable to resume agent: missing persistence handle",
            code: "agent_resume_failed",
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: "Unable to resume agent: missing persistence handle",
        },
      });
      return;
    }
    this.sessionLogger.info(
      { sessionId: handle.sessionId, provider: handle.provider },
      `Resuming agent ${handle.sessionId} (${handle.provider})`,
    );
    try {
      const matched = await this.unarchiveAgentByHandle(handle);
      const effectiveOverrides = matched
        ? { ...buildConfigOverrides(matched.record), ...overrides }
        : overrides;
      let snapshot: ManagedAgent;
      try {
        snapshot = await this.agentManager.resumeAgentFromPersistence(
          withStoredClaudePromptSnapshot(handle, matched?.record.persistence),
          effectiveOverrides,
          undefined,
          {
            workspaceId: matched?.record.workspaceId,
            internal: matched?.record.internal,
            approveProjectResources: true,
          },
          { purpose: "interactive" },
        );
      } catch (error) {
        if (matched?.didUnarchive && matched.originalArchivedAt) {
          await this.agentManager.archiveSnapshot(matched.record.id, matched.originalArchivedAt);
        }
        throw error;
      }
      await unarchiveAgentState(this.agentStorage, this.agentManager, snapshot.id);
      await this.agentUpdates.forwardLiveAgent(snapshot);
      const { size: timelineSize } = await this.agentManager.describeTimeline(snapshot.id);
      if (requestId) {
        const agentPayload = await this.buildAgentPayload(snapshot);
        this.emit({
          type: "status",
          payload: {
            status: "agent_resumed",
            agentId: snapshot.id,
            requestId,
            timelineSize,
            agent: agentPayload,
          },
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error }, "Failed to resume agent");
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: message,
            code: "agent_resume_failed",
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to resume agent: ${message}`,
        },
      });
    }
  }

  private async handleImportAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "import_agent_request" }>,
  ): Promise<void> {
    const normalized = normalizeImportAgentRequest(msg);
    if ("error" in normalized) {
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: msg.requestId,
          error: normalized.error,
        },
      });
      return;
    }
    const { provider, providerHandleId, requestId } = normalized;
    this.sessionLogger.info(
      { providerHandleId, provider },
      `Importing agent ${providerHandleId} (${provider})`,
    );

    try {
      if (!normalized.cwd) {
        throw new Error("Import requires cwd from the selected provider session");
      }
      const { snapshot, timelineSize, createdWorkspace } = await importProviderSession({
        request: normalized,
        workspaceProvisioning: this.workspaceProvisioning,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
      if (createdWorkspace) {
        await this.registerWorkspaceForImportedAgent(createdWorkspace);
      }
      const agentPayload = await this.buildAgentPayload(snapshot);
      this.emit({
        type: "status",
        payload: {
          status: "agent_resumed",
          agentId: snapshot.id,
          requestId,
          timelineSize,
          agent: agentPayload,
        },
      });
    } catch (error) {
      const { code, message } = toWireError(error);
      this.sessionLogger.error({ err: error }, "Failed to import agent");
      this.emit({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId,
          error: message,
          errorCode: code,
        },
      });
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to import agent: ${message}`,
        },
      });
    }
  }

  private async handleRefreshAgentRequest(
    msg: Extract<SessionInboundMessage, { type: "refresh_agent_request" }>,
  ): Promise<void> {
    const { agentId, requestId } = msg;
    this.sessionLogger.info({ agentId }, `Refreshing agent ${agentId} from persistence`);

    try {
      await this.restoreOwningWorkspaceForLegacyAgentRefresh(agentId);
      // Runtime replacement is serialized, but the reply also reconciles provider history.
      // Share the whole reload and reconciliation across connections, including failures.
      const refreshes =
        pendingAgentRefreshes.get(this.agentManager) ??
        new Map<
          string,
          Promise<{
            snapshot: ManagedAgent;
            reconciled: Awaited<ReturnType<AgentManager["reconcileProviderHistory"]>> | null;
          }>
        >();
      pendingAgentRefreshes.set(this.agentManager, refreshes);
      let refresh = refreshes.get(agentId);
      if (!refresh) {
        const started = this.refreshAgentFromPersistence(agentId);
        refresh = started;
        refreshes.set(agentId, started);
        void started
          .catch(() => undefined)
          .finally(() => {
            if (refreshes.get(agentId) === started) refreshes.delete(agentId);
          });
      }
      const { reconciled } = await refresh;
      const liveAgent = this.agentManager.getAgent(agentId);
      const storedRecord = await this.agentStorage.get(agentId);
      if (liveAgent && !storedRecord?.archivedAt) {
        await this.agentUpdates.forwardLiveAgent(liveAgent);
      } else if (!liveAgent && storedRecord && !storedRecord.archivedAt) {
        await this.agentUpdates.forwardStoredAgent(storedRecord);
      }
      const { size: timelineSize } = await this.agentManager.describeTimeline(agentId);
      if (requestId) {
        this.emit({
          type: "status",
          payload: {
            status: "agent_refreshed",
            agentId,
            requestId,
            timelineSize,
            ...(reconciled?.kind === "diverged" ? { historyDiverged: true } : {}),
          },
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error, agentId }, `Failed to refresh agent ${agentId}`);
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: msg.type,
            error: message,
            code: error instanceof WorktreeRequestError ? error.code : "agent_refresh_failed",
          },
        });
      }
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to refresh agent: ${message}`,
        },
      });
    }
  }

  private async refreshAgentFromPersistence(agentId: string): Promise<{
    snapshot: ManagedAgent;
    reconciled: Awaited<ReturnType<AgentManager["reconcileProviderHistory"]>> | null;
  }> {
    await unarchiveAgentState(this.agentStorage, this.agentManager, agentId);
    // Without stored history, loading the agent imports the provider's; with it, Reload agent
    // keeps the history and brings in what the provider added.
    const historyPresent = await this.agentManager.hasStoredHistory(agentId);
    let snapshot: ManagedAgent;
    const existing = this.agentManager.getAgent(agentId);
    if (existing) {
      await this.interruptAgentIfRunning(agentId);
      snapshot = await this.agentManager.reloadAgentSession(agentId, undefined, {
        rehydrateFromDisk: true,
      });
    } else {
      const record = await this.agentStorage.get(agentId);
      if (!record) {
        throw new Error(`Agent not found: ${agentId}`);
      }
      const registeredProviderIds = this.providerSnapshotManager.listRegisteredProviderIds();
      if (!isStoredAgentProviderAvailable(record, registeredProviderIds)) {
        throw new Error(`Agent ${agentId} references unavailable provider '${record.provider}'`);
      }
      if (!toAgentPersistenceHandle(registeredProviderIds, record.persistence)) {
        throw new Error(`Agent ${agentId} cannot be refreshed because it lacks persistence`);
      }
      // Share the loader's per-agent in-flight operation with timeline fetches.
      // Unarchiving publishes the record before provider resume finishes, so
      // the agent pane can otherwise race this request and resume it twice.
      snapshot = await ensureAgentLoaded(agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });
    }
    const reconciled = historyPresent
      ? await this.agentManager.reconcileProviderHistory(agentId)
      : null;
    return { snapshot, reconciled };
  }

  private async handleCancelAgentRequest(agentId: string, requestId?: string): Promise<void> {
    this.sessionLogger.info({ agentId }, `Cancel request received for agent ${agentId}`);

    try {
      await cancelAgentRunCommand(
        {
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          logger: this.sessionLogger,
        },
        agentId,
      );
      if (requestId) {
        const agent = this.agentManager.getAgent(agentId);
        const payload = agent ? await this.buildAgentPayload(agent) : null;
        this.emit({
          type: "cancel_agent_response",
          payload: {
            requestId,
            agentId,
            agent: payload,
            error: null,
          },
        });
      }
    } catch (error) {
      if (requestId) {
        this.sessionLogger.error(
          { err: error, agentId },
          `Failed to cancel running agent on request for agent ${agentId}`,
        );
        const agent = this.agentManager.getAgent(agentId);
        const payload = agent ? await this.buildAgentPayload(agent) : null;
        this.emit({
          type: "cancel_agent_response",
          payload: {
            requestId,
            agentId,
            agent: payload,
            error: errorToFriendlyMessage(error),
          },
        });
      } else {
        this.handleAgentRunError(agentId, error, "Failed to cancel running agent on request");
      }
    }
  }

  private async handleAgentRewindRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.rewind.request" }>,
    source?: object,
  ): Promise<void> {
    try {
      this.rewindInitiators.set(msg.agentId, source);
      await this.agentManager.rewind(msg.agentId, msg.messageId, msg.mode);
      this.emitForSource(
        {
          type: "agent.rewind.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ok: true,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.rewind.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ok: false,
            error: error instanceof Error ? error.message : "Failed to rewind agent",
          },
        },
        source,
      );
    } finally {
      this.rewindInitiators.delete(msg.agentId);
    }
  }

  private async deliverTimelineRetirement(
    retirement: Extract<AgentManagerEvent, { type: "timeline_retirement" }>,
    initiatingSource?: object,
  ): Promise<void> {
    const { agentId, epoch, seq, retireFromSeq, retirementCount } = retirement;
    const agent = this.agentManager.getAgent(agentId);
    if (!agent) return;
    const rewind: SessionOutboundMessage = {
      type: "agent.timeline.rewind",
      payload: { agentId, epoch, seq, retireFromSeq },
    };
    const legacyEpoch = legacyWireEpoch(epoch, retirementCount);
    const replacement: SessionOutboundMessage = {
      type: "agent.timeline.replacement",
      payload: { agentId, epoch: legacyEpoch },
    };
    const readActiveRows = async () =>
      (await this.agentManager.fetchTimeline(agentId, { limit: 0 })).rows;

    if (this.clientSources.size === 0 || !this.onMessageToSource) {
      if (this.appliesRewinds()) this.emit(rewind);
      else if (this.supports(CLIENT_CAPS.timelineReplacementInvalidation)) this.emit(replacement);
      else {
        this.emitReconstructedTimelineRows(
          agentId,
          agent.provider,
          await readActiveRows(),
          legacyEpoch,
        );
      }
      return;
    }

    for (const subscription of this.timelineSubscriptions.values()) {
      const source = subscription.owner.source;
      if (!subscription.agentIds.has(agentId)) continue;
      if (this.appliesRewinds(source)) {
        this.sendToTimelineSubscription(subscription, agentId, rewind);
        continue;
      }
      // COMPAT(timelineRewindOperations): added in v0.18.0, remove after 2027-05-25. An older
      // client that started the rewind refetches its history when the rewind response arrives.
      if (
        this.delivery.isModern(source) ||
        (source !== initiatingSource &&
          this.supportsForSource(CLIENT_CAPS.timelineReplacementInvalidation, source))
      ) {
        this.sendToTimelineSubscription(subscription, agentId, replacement);
      }
    }
    // COMPAT(timelineReplacementInvalidation): added in v0.5.0, remove reconstructed replay after 2027-02-21.
    const replaySources = [...this.clientSources]
      .filter(
        ([source, { capabilities }]) =>
          !this.delivery.isModern(source) &&
          !capabilities.has(CLIENT_CAPS.timelineReplacementInvalidation),
      )
      .map(([source]) => source);
    if (replaySources.length === 0) return;
    const rows = await readActiveRows();
    for (const source of replaySources) {
      this.emitReconstructedTimelineRows(agentId, agent.provider, rows, legacyEpoch, source);
    }
  }

  private emitReconstructedTimelineRows(
    agentId: string,
    provider: ManagedAgent["provider"],
    rows: AgentTimelineFetchResult["rows"],
    epoch: string,
    source?: object,
  ): void {
    for (const row of rows) {
      if (!this.supportsTimelineItem(row.item, source)) {
        continue;
      }
      const event = serializeAgentStreamEvent({
        type: "timeline",
        provider: row.provider ?? provider,
        item: row.item,
        ...(row.turnId ? { turnId: row.turnId } : {}),
        timestamp: row.timestamp,
      });
      if (!event) continue;
      this.emitForSource(
        {
          type: "agent_stream",
          payload: { agentId, event, timestamp: row.timestamp, seq: row.seq, epoch },
        },
        source,
      );
    }
  }

  private isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(candidatePath);
    if (resolvedCandidate === resolvedRoot) {
      return true;
    }
    return resolvedCandidate.startsWith(resolvedRoot + sep);
  }

  /**
   * Handle clearing agent attention flag
   */
  private async handleClearAgentAttention(
    agentId: string | string[],
    requestId?: string,
  ): Promise<void> {
    const agentIds = Array.isArray(agentId) ? agentId : [agentId];

    try {
      for (const id of agentIds) {
        if (!this.agentManager.getAgent(id) && !(await this.agentStorage.get(id))) {
          throw new Error(`Agent not found: ${id}`);
        }
      }
      await Promise.all(agentIds.map((id) => this.agentManager.clearAgentAttention(id)));
      if (requestId) {
        const agents = (
          await Promise.all(
            agentIds.map(async (id) => {
              const agent = this.agentManager.getAgent(id);
              return agent ? this.buildAgentPayload(agent) : null;
            }),
          )
        ).filter((payload): payload is NonNullable<typeof payload> => payload !== null);
        this.emit({
          type: "clear_agent_attention_response",
          payload: {
            requestId,
            agentId,
            agents,
          },
        });
      }
    } catch (error) {
      this.sessionLogger.error({ err: error, agentIds }, "Failed to clear agent attention");
      // Don't throw - this is not critical
    }
  }

  /**
   * Handle client heartbeat for activity tracking
   */
  private handleClientHeartbeat(msg: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    focusedTerminalId?: string | null;
    lastActivityAt: string;
    appVisible: boolean;
    appVisibilityChangedAt?: string;
  }): void {
    const focusedTerminalId = msg.focusedTerminalId?.trim() || null;
    const appVisibilityChangedAt = msg.appVisibilityChangedAt
      ? new Date(msg.appVisibilityChangedAt)
      : new Date(msg.lastActivityAt);
    const metadata = this.currentClientMetadata();
    const previousFocusedAgentId = metadata.activity?.focusedAgentId ?? null;
    const previousFocusedTerminalId = metadata.activity?.focusedTerminalId ?? null;
    metadata.activity = {
      deviceType: msg.deviceType,
      focusedAgentId: msg.focusedAgentId,
      focusedTerminalId,
      lastActivityAt: new Date(msg.lastActivityAt),
      appVisible: msg.appVisible,
      appVisibilityChangedAt,
    };
    if (
      previousFocusedAgentId !== msg.focusedAgentId ||
      previousFocusedTerminalId !== focusedTerminalId
    ) {
      this.workspaceObservation.scheduleReconcile({ immediate: true });
    }
    if (msg.appVisible && focusedTerminalId) {
      void this.clearFocusedTerminalAttention(focusedTerminalId);
    }
    if (metadata.pushToken) {
      this.pushNotifications.renew(metadata.pushToken);
    }
  }

  private async clearFocusedTerminalAttention(terminalId: string): Promise<void> {
    const terminalManager = this.terminalManager;
    if (!terminalManager) {
      return;
    }
    try {
      await terminalManager.clearTerminalAttention(terminalId);
    } catch (error) {
      this.sessionLogger.warn({ err: error, terminalId }, "Failed to clear terminal attention");
    }
  }

  /**
   * Handle push token registration
   */
  private handleRegisterPushToken(
    token: string,
    preferences?: Parameters<PushNotifications["renew"]>[1],
  ): void {
    this.currentClientMetadata().pushToken = token;
    this.pushNotifications.renew(token, preferences);
    this.sessionLogger.info("Registered push token");
  }

  /**
   * Handle list commands request for an agent
   */
  private async handleListCommandsRequest(
    msg: Extract<SessionInboundMessage, { type: "list_commands_request" }>,
  ): Promise<void> {
    const { agentId, requestId, draftConfig } = msg;
    this.sessionLogger.debug(
      { agentId, draftConfig },
      `Handling list commands request for agent ${agentId}`,
    );

    try {
      const result = await loadAgentCommands(agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.sessionLogger,
      });

      if (result.kind === "commands") {
        this.emit({
          type: "list_commands_response",
          payload: { agentId, commands: result.commands, error: null, requestId },
        });
        return;
      }

      if (result.kind === "unsupported") {
        this.emit({
          type: "list_commands_response",
          payload: {
            agentId,
            commands: [],
            error: "Agent does not support listing commands",
            requestId,
          },
        });
        return;
      }

      if (draftConfig) {
        const sessionConfig: AgentSessionConfig = {
          provider: draftConfig.provider,
          cwd: expandTilde(draftConfig.cwd),
          ...(draftConfig.modeId ? { modeId: draftConfig.modeId } : {}),
          ...(draftConfig.model ? { model: draftConfig.model } : {}),
          ...(draftConfig.thinkingOptionId
            ? { thinkingOptionId: draftConfig.thinkingOptionId }
            : {}),
        };

        const commands = dedupeSlashCommands(
          await this.agentManager.listDraftCommands(sessionConfig),
        );
        this.emit({
          type: "list_commands_response",
          payload: {
            agentId,
            commands,
            error: null,
            requestId,
          },
        });
        return;
      }

      this.emit({
        type: "list_commands_response",
        payload: {
          agentId,
          commands: [],
          error: `Agent not found: ${agentId}`,
          requestId,
        },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error, agentId, draftConfig }, "Failed to list commands");
      this.emit({
        type: "list_commands_response",
        payload: {
          agentId,
          commands: [],
          error: getErrorMessage(error),
          requestId,
        },
      });
    }
  }

  /**
   * Handle agent permission response from user
   */
  private async handleAgentPermissionResponse(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<void> {
    try {
      await respondToAgentPermission({
        agentManager: this.agentManager,
        agentId,
        requestId,
        response,
        caller: this.currentCaller(),
        logger: this.sessionLogger,
      });
      // COMPAT(ownedSubscriptions): added in v0.8.0, remove after 2027-03-09.
      // Legacy clients consume the single domain resolution; modern request outcomes
      // are independent of whether this socket (or its logical Session) observes it.
      if (this.delivery.isModern(this.delivery.currentSource)) {
        this.delivery.reply({
          type: "agent_permission_resolved",
          payload: { agentId, requestId, resolution: response },
        });
      }
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId, requestId },
        "Failed to respond to permission",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Failed to respond to permission: ${getErrorMessage(error)}`,
        },
      });
      throw error;
    }
  }

  private async handleDirectorySuggestionsRequest(msg: DirectorySuggestionsRequest): Promise<void> {
    const { query, limit, requestId, cwd, includeFiles, includeDirectories, matchMode } = msg;

    try {
      const workspaceCwd = cwd?.trim();
      const searchesWorkspace = Boolean(workspaceCwd);
      const homeRoot = process.env.HOME ?? homedir();
      // readdir on TCC-protected folders under ~/Library blocks forever for a process that cannot
      // show a consent prompt, so discovery never starts one.
      const excludedDiscoveryPaths =
        !searchesWorkspace && process.platform === "darwin" ? [join(homeRoot, "Library")] : [];
      const searchRoot = workspaceCwd ? expandTilde(workspaceCwd) : homeRoot;
      const foundEntries = await searchDirectoryEntries({
        root: searchRoot,
        query,
        pathFormat: searchesWorkspace ? "relative" : "absolute",
        pathQueryPolicy: searchesWorkspace ? "slashes" : "rooted",
        blankQueryBehavior: searchesWorkspace ? "children" : "none",
        rootAliases: searchesWorkspace ? [] : ["~"],
        traversableHiddenDirectoryNames: searchesWorkspace
          ? WORKSPACE_SEARCH_HIDDEN_DIRECTORIES
          : [],
        confidentResultScanThreshold: searchesWorkspace ? undefined : 5_000,
        respectGitIgnore: searchesWorkspace,
        excludedDiscoveryPaths,
        includeFiles,
        includeDirectories,
        matchMode,
        limit,
      });
      const entries = foundEntries.filter(
        (entry) =>
          !this.daemonState.reachesDaemonState({ cwd: searchRoot, relativePath: entry.path }) &&
          (!this.authorization.hasScope() ||
            this.scopeResolver.allowsCwdAndOptionalRelative(searchRoot, entry.path)),
      );
      const directories = entries
        .filter((entry) => entry.kind === "directory")
        .map((entry) => entry.path);
      this.emit({
        type: "directory_suggestions_response",
        payload: {
          directories,
          entries,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.emit({
        type: "directory_suggestions_response",
        payload: {
          directories: [],
          entries: [],
          error: error instanceof Error ? error.message : String(error),
          requestId,
        },
      });
    }
  }

  private async handlePaseoWorktreeListRequest(
    msg: Extract<SessionInboundMessage, { type: "paseo_worktree_list_request" }>,
  ): Promise<void> {
    return handleWorktreeListRequest(
      {
        emit: (message) => this.emit(message),
        paseoHome: this.paseoHome,
        workspaceGitService: this.workspaceGitService,
      },
      msg,
    );
  }

  private async handlePaseoWorktreeArchiveRequest(
    msg: Extract<SessionInboundMessage, { type: "paseo_worktree_archive_request" }>,
  ): Promise<void> {
    return handleWorktreeArchiveRequest(
      {
        ...this.buildWorkspaceArchiveDependencies(),
        workspaceGitService: this.workspaceGitService,
        workspaceArchive: this.createWorkspaceArchive(),
        emit: (message) => this.emit(message),
        // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once client floor >= v0.22.0.
        skipBuiltInChecks: !this.supports(CLIENT_CAPS.workspaceArchiveWarnings),
      },
      msg,
    );
  }

  private async listAllTerminals(): Promise<TerminalSession[]> {
    const terminalManager = this.terminalManager;
    if (!terminalManager) {
      return [];
    }
    const directories = terminalManager.listDirectories();
    const terminalsByDirectory = await Promise.all(
      directories.map((cwd) => terminalManager.getTerminals(cwd)),
    );
    return terminalsByDirectory.flat();
  }

  // A terminal belongs to the workspace it carries, whatever its cwd. Needs-input stays: the
  // terminal is still waiting on the user, like an agent's pending permission.
  private async clearWorkspaceTerminalAttention(workspaceId: string): Promise<void> {
    const terminalManager = this.terminalManager;
    if (!terminalManager) {
      return;
    }
    const finishedTerminals = (await this.listAllTerminals()).filter(
      (terminal) =>
        terminal.workspaceId === workspaceId &&
        terminal.getActivity()?.attentionReason === "finished",
    );
    for (const terminal of finishedTerminals) {
      await terminalManager.clearTerminalAttention(terminal.id);
    }
  }

  private async listTerminalActivityContributions(): Promise<
    Array<{ cwd: string; workspaceId?: string; activity: TerminalActivity | null }>
  > {
    return (await this.listAllTerminals()).map((session) => {
      const contribution: { cwd: string; workspaceId?: string; activity: TerminalActivity | null } =
        {
          cwd: session.cwd,
          activity: session.getActivity(),
        };
      if (session.workspaceId) {
        contribution.workspaceId = session.workspaceId;
      }
      return contribution;
    });
  }

  /**
   * Build the current agent list payload (live + persisted), optionally filtered by labels.
   */
  private listAgentPayloads(
    filter?: Parameters<AgentDirectory["list"]>[0],
  ): Promise<AgentSnapshotPayload[]> {
    return this.agentDirectory.list(filter);
  }

  private async resolveAgentIdentifier(
    identifier: string,
  ): Promise<{ ok: true; agentId: string } | { ok: false; notFound: boolean; error: string }> {
    const trimmed = identifier.trim();
    if (!trimmed) {
      return { ok: false, notFound: false, error: "Agent identifier cannot be empty" };
    }

    // An internal agent, live or recently archived, is addressable by its exact
    // id and nothing else: the caller that created it holds the id, and no
    // listing ever includes it.
    if (this.agentManager.getAgent(trimmed) || this.agentManager.getRetiredInternalAgent(trimmed)) {
      return { ok: true, agentId: trimmed };
    }

    // A complete agent ID names one agent. When none has it, no prefix or
    // title answers for it, so a command never acts on a different agent.
    if (FULL_AGENT_ID_PATTERN.test(trimmed)) {
      const record = await this.agentStorage.get(trimmed);
      if (record && !record.internal) return { ok: true, agentId: trimmed };
      return { ok: false, notFound: true, error: `Agent not found: ${trimmed}` };
    }

    // Explicit identifier resolution admits archived agents by ID prefix.
    const knownIds = new Set(await this.agentStorage.listIdsByPrefix(trimmed));
    for (const agent of this.agentManager.listAgents()) {
      if (agent.id.startsWith(trimmed)) knownIds.add(agent.id);
    }

    if (knownIds.has(trimmed)) {
      return { ok: true, agentId: trimmed };
    }

    const prefixMatches = Array.from(knownIds);
    if (prefixMatches.length === 1) {
      return { ok: true, agentId: prefixMatches[0] };
    }
    if (prefixMatches.length > 1) {
      return {
        ok: false,
        notFound: false,
        error: `Agent identifier "${trimmed}" is ambiguous (${prefixMatches
          .slice(0, 5)
          .map((id) => id.slice(0, 8))
          .join(", ")}${prefixMatches.length > 5 ? ", …" : ""})`,
      };
    }

    const titleMatches = await this.agentStorage.listIdsByTitle(trimmed);
    if (titleMatches.length === 1) {
      return { ok: true, agentId: titleMatches[0] };
    }
    if (titleMatches.length > 1) {
      return {
        ok: false,
        notFound: false,
        error: `Agent title "${trimmed}" is ambiguous (${titleMatches
          .slice(0, 5)
          .map((id) => id.slice(0, 8))
          .join(", ")}${titleMatches.length > 5 ? ", …" : ""})`,
      };
    }

    return { ok: false, notFound: true, error: `Agent not found: ${trimmed}` };
  }

  /**
   * An agent that is no longer live, in its settled form: the retained snapshot
   * of a recently archived internal agent, else its stored record. Null when
   * neither exists, and for a stored internal record, which is never served.
   */
  private async readSettledAgent(
    agentId: string,
  ): Promise<{ record: StoredAgentRecord; lastMessage: string | null } | null> {
    const retired = this.agentManager.getRetiredInternalAgent(agentId);
    if (retired) {
      return { record: retired.record, lastMessage: retired.lastMessage };
    }
    const record = await this.agentStorage.get(agentId);
    if (!record || record.internal) {
      return null;
    }
    return { record, lastMessage: await this.agentManager.getLastAssistantMessage(agentId) };
  }

  private async getAgentPayloadById(agentId: string): Promise<AgentSnapshotPayload | null> {
    const live = this.agentManager.getAgent(agentId);
    if (live) {
      const payload = await this.buildAgentPayload(live);
      return this.isProviderVisibleToClient(payload.provider) ? payload : null;
    }

    const settled = await this.readSettledAgent(agentId);
    if (!settled) {
      return null;
    }
    const payload = this.buildStoredAgentPayload(settled.record);
    return this.isProviderVisibleToClient(payload.provider) ? payload : null;
  }

  private async resolveDelegationRootWorkspaceId(agentId: string): Promise<string | null> {
    const seen = new Set<string>();
    let currentAgentId = agentId;

    while (true) {
      if (seen.has(currentAgentId)) {
        return null;
      }
      seen.add(currentAgentId);

      const live = this.agentManager.getAgent(currentAgentId);
      const source = live ?? (await this.agentStorage.get(currentAgentId));
      if (!source) {
        return null;
      }
      if ("archivedAt" in source && source.archivedAt) {
        return null;
      }

      const parentAgentId = getParentAgentIdFromLabels(source.labels);
      if (!parentAgentId) {
        return source.workspaceId ?? null;
      }
      currentAgentId = parentAgentId;
    }
  }

  private async buildActiveProjectPlacementsByWorkspaceId(
    includeProjectless = true,
  ): Promise<Map<string, ProjectPlacementPayload | null>> {
    const [persistedWorkspaces, persistedProjects] = await Promise.all([
      this.workspaceRegistry.listActive(),
      this.projectRegistry.list(),
    ]);
    const activeProjects = new Map(
      persistedProjects
        .filter((project) => !project.archivedAt)
        .map((project) => [project.projectId, project] as const),
    );
    const placementsByWorkspaceId = new Map<string, ProjectPlacementPayload | null>();

    const pairs = persistedWorkspaces.flatMap((workspace) => {
      if (workspace.archivedAt) return [];
      if (workspace.projectId === null) {
        if (includeProjectless) {
          placementsByWorkspaceId.set(workspace.workspaceId, null);
        }
        return [];
      }
      const project = activeProjects.get(workspace.projectId);
      if (!project) return [];
      return [{ workspace, project }];
    });
    const placements = await Promise.all(
      pairs.map(({ workspace, project }) =>
        this.buildProjectPlacementForWorkspace(workspace, project),
      ),
    );
    for (let i = 0; i < pairs.length; i += 1) {
      placementsByWorkspaceId.set(pairs[i].workspace.workspaceId, placements[i]);
    }

    return placementsByWorkspaceId;
  }

  private async collectFetchAgentsEntries(params: {
    candidates: ListedAgent[];
    limit: number;
    getPlacement: (workspaceId: string | undefined) => Promise<{
      project: ProjectPlacementPayload | null;
      workspace: PersistedWorkspaceRecord | null;
    } | null>;
    filter: AgentUpdatesFilter | undefined;
    includeProjectless: boolean;
    search?: string;
  }): Promise<FetchAgentsResponseEntry[]> {
    const { candidates, limit, getPlacement, filter, includeProjectless, search } = params;
    const matchesSearch = search
      ? prepareAgentHistoryQuery(search, { oneWorkspace: Boolean(filter?.workspaceId) })
      : null;
    const matchedEntries: FetchAgentsResponseEntry[] = [];
    let start = 0;
    while (start < candidates.length && matchedEntries.length <= limit) {
      // No more than the page still needs, so records past it stay unread.
      const batch = candidates.slice(
        start,
        start + Math.min(25, limit + 1 - matchedEntries.length),
      );
      start += batch.length;
      const batchEntries = await Promise.all(
        batch.map(async (candidate) => {
          const resolved = await getPlacement(candidate.workspaceId);
          if (!resolved || (!includeProjectless && !resolved.project)) return null;
          // Search reads names only, so it rules an agent out before its record is read.
          if (matchesSearch) {
            const workspace = await this.workspaceForAgentSearch(candidate.workspaceId, resolved);
            const named = { title: candidate.title ?? null };
            if (!matchesSearch({ agent: named, project: resolved.project, workspace })) return null;
          }
          const agent = await candidate.load();
          return agent && { agent, project: resolved.project };
        }),
      );
      for (const entry of batchEntries) {
        if (!entry) {
          continue;
        }
        if (
          !matchesAgentUpdatesFilter({
            agent: entry.agent,
            project: entry.project,
            filter,
          })
        ) {
          continue;
        }
        matchedEntries.push(entry);
        if (matchedEntries.length > limit) {
          break;
        }
      }
    }
    return matchedEntries;
  }

  /**
   * Inclusive discovery for the requesting source. Exact-ID reads never pass through this.
   * COMPAT(backgroundAgents): added in v0.15.0, remove after 2027-05-03 once client floor
   * >= v0.15.0. Sources without the capability see background workspaces' agents only.
   */
  private resolveBackgroundVisibility(
    includeBackground: boolean | undefined,
  ): BackgroundVisibility {
    if (!includeBackground) return false;
    return this.supports(CLIENT_CAPS.backgroundAgents) ? true : "workspaces";
  }

  private async listFetchAgentsEntries(
    request: AgentDirectoryRequestMessage,
    backgroundVisibility: BackgroundVisibility,
    options?: { includeProjectless?: boolean },
  ): Promise<{
    entries: FetchAgentsResponseEntry[];
    pageInfo: FetchAgentsResponsePageInfo;
    searchTruncated?: boolean;
  }> {
    const includeProjectless =
      options?.includeProjectless ?? this.supports(CLIENT_CAPS.projectlessWorkspaces);
    const filter = this.resolveFetchAgentsFilter(request);
    const scope = request.type === "fetch_agents_request" ? request.scope : undefined;
    const sort = this.agentsPager.normalizeSort(request.sort);
    const limit = request.page?.limit ?? 200;
    const cursorToken = request.page?.cursor;
    const activePlacementsByWorkspaceId =
      scope === "active"
        ? await this.buildActiveProjectPlacementsByWorkspaceId(includeProjectless)
        : null;

    if (request.type === "fetch_agents_request" && !request.sort?.length) {
      return this.queryFetchAgents({
        filter,
        order: request.order,
        backgroundVisibility,
        activePlacementsByWorkspaceId,
        includeProjectless,
        limit,
        cursorToken,
      });
    }

    if (request.type === "fetch_agent_history_request") {
      return this.listAgentHistoryEntries({
        filter,
        backgroundVisibility,
        includeProjectless,
        search: agentDirectorySearchQuery(request),
        sort,
        limit,
        cursorToken,
      });
    }

    return this.listSortedFetchAgentsEntries({
      filter,
      backgroundVisibility,
      activePlacementsByWorkspaceId,
      includeProjectless,
      sort,
      limit,
      cursorToken,
    });
  }

  /** Reads history in order until the page is full, so a page reads only the records on it. */
  private async listAgentHistoryEntries(input: {
    filter: AgentUpdatesFilter | undefined;
    backgroundVisibility: BackgroundVisibility;
    includeProjectless: boolean;
    search: string;
    sort: SortSpec<FetchAgentsRequestSort["key"]>[];
    limit: number;
    cursorToken: string | undefined;
  }): Promise<{ entries: FetchAgentsResponseEntry[]; pageInfo: FetchAgentsResponsePageInfo }> {
    const { filter, backgroundVisibility, includeProjectless, search, sort, limit, cursorToken } =
      input;
    const scan = this.agentDirectory.scan({
      filter: {
        workspaceId: filter?.workspaceId?.trim() || undefined,
        labels: filter?.labels,
        statuses: filter?.statuses,
        includeArchived: filter?.includeArchived,
        archivedOnly: filter?.archivedOnly,
        excludeSubagents: filter?.excludeSubagents,
        includeBackground: backgroundVisibility,
        includeUnavailablePersisted: true,
      },
      sort,
      cursor: cursorToken ? this.decodeAgentCursor(cursorToken, sort) : null,
      firstBatchSize: limit + 1,
    });
    const getPlacement = this.createAgentPlacementLookup(null);
    const matched: FetchAgentsResponseEntry[] = [];
    for await (const candidates of scan) {
      const found = await this.collectFetchAgentsEntries({
        candidates,
        limit: limit - matched.length,
        getPlacement,
        filter,
        includeProjectless,
        search,
      });
      matched.push(...found);
      if (matched.length > limit) break;
    }
    return this.fetchAgentsPage({ matched, limit, sort, cursorToken });
  }

  /** `matched` holds one entry more than `limit` when there is a next page. */
  private fetchAgentsPage(input: {
    matched: FetchAgentsResponseEntry[];
    limit: number;
    sort: SortSpec<FetchAgentsRequestSort["key"]>[];
    cursorToken: string | undefined;
    totalCount?: number;
  }): { entries: FetchAgentsResponseEntry[]; pageInfo: FetchAgentsResponsePageInfo } {
    const { matched, limit, sort, cursorToken, totalCount } = input;
    const entries = matched.slice(0, limit);
    const hasMore = matched.length > limit;
    return {
      entries,
      pageInfo: {
        nextCursor:
          hasMore && entries.length > 0
            ? this.agentsPager.encode(entries[entries.length - 1].agent, sort)
            : null,
        prevCursor: cursorToken ?? null,
        hasMore,
        ...(totalCount !== undefined ? { totalCount } : {}),
      },
    };
  }

  private resolveFetchAgentsFilter(
    request: AgentDirectoryRequestMessage,
  ): AgentUpdatesFilter | undefined {
    if (request.filter?.archivedOnly) {
      return { ...request.filter, includeArchived: true };
    }
    if (
      request.type === "fetch_agent_history_request" &&
      request.filter?.includeArchived === undefined
    ) {
      return { ...request.filter, includeArchived: true };
    }
    return request.filter;
  }

  private async queryFetchAgents(input: {
    filter: AgentUpdatesFilter | undefined;
    order?: "updated_at" | "attention";
    backgroundVisibility: BackgroundVisibility;
    activePlacementsByWorkspaceId: Map<string, ProjectPlacementPayload | null> | null;
    includeProjectless: boolean;
    limit: number;
    cursorToken: string | undefined;
  }): Promise<{ entries: FetchAgentsResponseEntry[]; pageInfo: FetchAgentsResponsePageInfo }> {
    const {
      filter,
      order,
      backgroundVisibility,
      activePlacementsByWorkspaceId,
      includeProjectless,
      limit,
      cursorToken,
    } = input;
    try {
      const result = await this.agentDirectory.queryAgents(
        {
          query: filter?.query,
          order,
          workspaceId: filter?.workspaceId,
          cwd: filter?.cwd,
          statuses: filter?.statuses,
          labels: filter?.labels,
          projectKeys: filter?.projectKeys,
          requiresAttention: filter?.requiresAttention,
          thinkingOptionId: filter?.thinkingOptionId,
          includeArchived: filter?.includeArchived,
          archivedOnly: filter?.archivedOnly,
          excludeSubagents: filter?.excludeSubagents,
          includeBackground: backgroundVisibility,
          activePlacementsByWorkspaceId,
          requireProjectPlacement: true,
          includeProjectless,
          limit,
          cursor: cursorToken,
        },
        (listFilter) => this.listAgentPayloads(listFilter),
      );
      return {
        entries: result.entries,
        pageInfo: {
          nextCursor: result.nextCursor,
          prevCursor: cursorToken ?? null,
          hasMore: result.hasMore,
          totalCount: result.totalCount,
        },
      };
    } catch (error) {
      if (error instanceof CursorError) {
        throw new SessionRequestError("invalid_cursor", error.message);
      }
      throw error;
    }
  }

  private createAgentPlacementLookup(
    activePlacementsByWorkspaceId: Map<string, ProjectPlacementPayload | null> | null,
  ): (workspaceId: string | undefined) => Promise<{
    project: ProjectPlacementPayload | null;
    workspace: PersistedWorkspaceRecord | null;
  } | null> {
    const placementByWorkspaceId = new Map<
      string,
      Promise<{
        project: ProjectPlacementPayload | null;
        workspace: PersistedWorkspaceRecord | null;
      } | null>
    >();
    return (workspaceId) => {
      if (!workspaceId) return Promise.resolve(null);
      if (activePlacementsByWorkspaceId) {
        if (!activePlacementsByWorkspaceId.has(workspaceId)) {
          return Promise.resolve(null);
        }
        return Promise.resolve({
          project: activePlacementsByWorkspaceId.get(workspaceId) ?? null,
          workspace: null,
        });
      }
      const existing = placementByWorkspaceId.get(workspaceId);
      if (existing) return existing;
      const placementPromise = this.resolveWorkspacePlacementEntry(workspaceId);
      placementByWorkspaceId.set(workspaceId, placementPromise);
      return placementPromise;
    };
  }

  private async filterSortedAgentCandidates(input: {
    candidates: AgentDirectoryCandidate[];
    filter: AgentUpdatesFilter | undefined;
    activePlacementsByWorkspaceId: Map<string, ProjectPlacementPayload | null> | null;
    includeProjectless: boolean;
    getPlacement: (workspaceId: string | undefined) => Promise<{
      project: ProjectPlacementPayload | null;
      workspace: PersistedWorkspaceRecord | null;
    } | null>;
  }): Promise<AgentDirectoryCandidate[]> {
    const { candidates, filter, activePlacementsByWorkspaceId, includeProjectless, getPlacement } =
      input;
    const prefiltered = filter
      ? candidates.filter((agent) => matchesAgentSnapshotFilters(agent.snapshot(), filter))
      : candidates;

    const projectKeys =
      filter?.projectKeys && filter.projectKeys.length > 0
        ? new Set(filter.projectKeys.filter((item) => item.trim().length > 0))
        : null;
    const queryText = filter?.query?.trim() ?? "";

    if (!projectKeys?.size && !queryText) {
      if (activePlacementsByWorkspaceId) {
        return prefiltered;
      }
      const uniqueWorkspaceIds = [
        ...new Set(
          prefiltered.map((agent) => agent.workspaceId).filter((id): id is string => Boolean(id)),
        ),
      ];
      const placements = await Promise.all(uniqueWorkspaceIds.map((id) => getPlacement(id)));
      const validWorkspaceIds = new Set(
        uniqueWorkspaceIds.filter((_, index) => {
          const placement = placements[index];
          return placement !== null && (includeProjectless || placement.project !== null);
        }),
      );
      return prefiltered.filter(
        (agent) => agent.workspaceId !== undefined && validWorkspaceIds.has(agent.workspaceId),
      );
    }

    const matched: AgentDirectoryCandidate[] = [];
    for (const agent of prefiltered) {
      if (
        await this.matchesSortedAgentCandidate({
          agent: agent.snapshot(),
          projectKeys,
          queryText,
          includeProjectless,
          getPlacement,
        })
      ) {
        matched.push(agent);
      }
    }
    return matched;
  }

  /** A workspace without a project has no placement, so a search reads its names from the record. */
  private async workspaceForAgentSearch(
    workspaceId: string | undefined,
    resolved: {
      project: ProjectPlacementPayload | null;
      workspace: PersistedWorkspaceRecord | null;
    },
  ): Promise<PersistedWorkspaceRecord | null> {
    if (resolved.workspace) return resolved.workspace;
    if (resolved.project || !workspaceId) return null;
    return this.workspaceRegistry.get(workspaceId);
  }

  private async matchesSortedAgentCandidate(input: {
    agent: AgentSnapshotPayload;
    projectKeys: ReadonlySet<string> | null;
    queryText: string;
    includeProjectless: boolean;
    getPlacement: (workspaceId: string | undefined) => Promise<{
      project: ProjectPlacementPayload | null;
      workspace: PersistedWorkspaceRecord | null;
    } | null>;
  }): Promise<boolean> {
    const { agent, projectKeys, queryText, includeProjectless, getPlacement } = input;
    const resolved = await getPlacement(agent.workspaceId);
    if (!resolved) return false;
    if (!includeProjectless && !resolved.project) return false;
    if (projectKeys?.size && (!resolved.project || !projectKeys.has(resolved.project.projectKey))) {
      return false;
    }
    if (!queryText) return true;
    const workspace = await this.workspaceForAgentSearch(agent.workspaceId, resolved);
    return Boolean(
      agentQueryMatchClass(queryText, agent, resolved.project, workspace ?? undefined),
    );
  }

  private async loadSortedAgentCandidates(input: {
    filter: AgentUpdatesFilter | undefined;
    backgroundVisibility: BackgroundVisibility;
    activePlacementsByWorkspaceId: Map<string, ProjectPlacementPayload | null> | null;
    sort: SortSpec<FetchAgentsRequestSort["key"]>[];
  }): Promise<AgentDirectoryCandidate[]> {
    const { filter, backgroundVisibility, activePlacementsByWorkspaceId, sort } = input;
    const workspaceIdFilter = filter?.workspaceId?.trim();
    let agents = await this.agentDirectory.listCandidates({
      workspaceIds: workspaceIdFilter ? [workspaceIdFilter] : undefined,
      labels: filter?.labels,
      includeArchived: filter?.includeArchived,
      includeBackground: backgroundVisibility,
    });
    if (workspaceIdFilter) {
      agents = agents.filter((agent) => agent.workspaceId === workspaceIdFilter);
    }
    if (activePlacementsByWorkspaceId) {
      agents = agents.filter(
        (agent) =>
          !agent.archivedAt &&
          agent.workspaceId != null &&
          activePlacementsByWorkspaceId.has(agent.workspaceId),
      );
    }
    return this.agentsPager.sorted(agents, sort);
  }

  private async listSortedFetchAgentsEntries(input: {
    filter: AgentUpdatesFilter | undefined;
    backgroundVisibility: BackgroundVisibility;
    activePlacementsByWorkspaceId: Map<string, ProjectPlacementPayload | null> | null;
    includeProjectless: boolean;
    sort: SortSpec<FetchAgentsRequestSort["key"]>[];
    limit: number;
    cursorToken: string | undefined;
  }): Promise<{ entries: FetchAgentsResponseEntry[]; pageInfo: FetchAgentsResponsePageInfo }> {
    const {
      filter,
      backgroundVisibility,
      activePlacementsByWorkspaceId,
      includeProjectless,
      sort,
      limit,
      cursorToken,
    } = input;
    const decodedCursor = cursorToken ? this.decodeAgentCursor(cursorToken, sort) : null;
    let candidates = await this.loadSortedAgentCandidates({
      filter,
      backgroundVisibility,
      activePlacementsByWorkspaceId,
      sort,
    });
    const getPlacement = this.createAgentPlacementLookup(activePlacementsByWorkspaceId);

    candidates = await this.filterSortedAgentCandidates({
      candidates,
      filter,
      activePlacementsByWorkspaceId,
      includeProjectless,
      getPlacement,
    });
    const totalCount = candidates.length;

    if (decodedCursor) {
      candidates = candidates.filter(
        (agent) => this.agentsPager.compareWithCursor(agent, decodedCursor, sort) > 0,
      );
    }

    const matched = await this.collectFetchAgentsEntries({
      candidates,
      limit,
      getPlacement,
      filter,
      includeProjectless,
    });
    return this.fetchAgentsPage({ matched, limit, sort, cursorToken, totalCount });
  }

  private readonly agentsPager = createFetchAgentsPager();

  private decodeAgentCursor(token: string, sort: SortSpec<FetchAgentsRequestSort["key"]>[]) {
    try {
      return this.agentsPager.decode(token, sort);
    } catch (error) {
      if (error instanceof CursorError) {
        throw new SessionRequestError("invalid_cursor", error.message);
      }
      throw error;
    }
  }

  private async resolveWorkspaceProjectRecord(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<PersistedProjectRecord | null> {
    if (projectRecord !== undefined) return projectRecord;
    if (!workspace.projectId) return null;
    return this.projectRegistry.get(workspace.projectId);
  }

  private async describeWorkspaceRecord(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
    includeGitData = false,
  ): Promise<WorkspaceDescriptorPayload> {
    const resolvedProjectRecord = await this.resolveWorkspaceProjectRecord(
      workspace,
      projectRecord,
    );
    const snapshot = this.workspaceRuntimeStore.get(workspace.cwd);
    const project = resolvedProjectRecord
      ? await this.buildProjectPlacementForWorkspace(workspace, resolvedProjectRecord)
      : undefined;

    return projectWorkspaceDescriptorRecord({
      workspace,
      resolvedProjectRecord,
      snapshot,
      includeGitData,
      setupStatus: this.workspaceSetupObservation.status(workspace),
      scripts: await this.buildWorkspaceScriptPayloadSnapshot(workspace, resolvedProjectRecord),
      project,
    });
  }

  private describeWorkspaceRecordWithGitData(
    workspace: PersistedWorkspaceRecord,
    projectRecord?: PersistedProjectRecord | null,
  ): Promise<WorkspaceDescriptorPayload> {
    return this.describeWorkspaceRecord(workspace, projectRecord, true);
  }

  private async describeCreatedWorktreeWorkspace(
    result: CreatePaseoWorktreeResult,
  ): Promise<WorkspaceDescriptorPayload> {
    const projectRecord = result.workspace.projectId
      ? await this.projectRegistry.get(result.workspace.projectId)
      : null;
    return {
      id: result.workspace.workspaceId,
      projectId: result.workspace.projectId,
      projectDisplayName: projectRecord
        ? resolveProjectDisplayName(projectRecord)
        : result.workspace.projectId,
      projectCustomName: projectRecord?.customName ?? null,
      projectCustomIconRevision: projectRecord?.customIconRevision ?? null,
      projectRootPath: projectRecord?.rootPath ?? result.repoRoot,
      workspaceDirectory: result.workspace.cwd,
      setupStatus: this.workspaceSetupObservation.status(result.workspace),
      worktreeSlug: basename(result.worktree.worktreePath),
      projectKind: projectRecord?.kind ?? "git",
      workspaceKind: result.workspace.kind,
      background: result.workspace.background,
      parentWorkspaceId: result.workspace.parentWorkspaceId,
      name: resolveWorkspaceName({
        title: result.workspace.title,
        derivedDisplayName: result.worktree.branchName || result.workspace.displayName,
      }),
      title: result.workspace.title,
      pinnedAt: result.workspace.pinnedAt,
      ...(result.workspace.labels && result.workspace.labels.length > 0
        ? { labels: result.workspace.labels }
        : {}),
      metadata: result.workspace.metadata,
      archivingAt: null,
      status: "done",
      statusEnteredAt: result.workspace.createdAt,
      activityAt: null,
      createdAt: result.workspace.createdAt,
      lastUserMessageAt: null,
      diffStat: { additions: 0, deletions: 0 },
      scripts: [],
      gitRuntime: {
        currentBranch: result.worktree.branchName || null,
        remoteUrl: null,
        isPaseoOwnedWorktree: true,
        isDirty: false,
        aheadBehind: null,
        aheadOfOrigin: null,
        behindOfOrigin: null,
      },
      githubRuntime: null,
    };
  }

  private resolveWorkspaceDescriptorName(
    workspace: PersistedWorkspaceRecord,
    options: { includeGitData: boolean; snapshot?: WorkspaceGitRuntimeSnapshot | null },
  ): string {
    const snapshot =
      options.snapshot !== undefined
        ? options.snapshot
        : this.workspaceRuntimeStore.get(workspace.cwd);
    return resolveWorkspaceDescriptorName({
      workspace,
      includeGitData: options.includeGitData,
      snapshot,
    });
  }

  private async buildWorkspaceDescriptor(input: {
    workspace: PersistedWorkspaceRecord;
    projectRecord?: PersistedProjectRecord | null;
    includeGitData: boolean;
  }): Promise<WorkspaceDescriptorPayload> {
    if (input.includeGitData && input.workspace.kind !== "directory") {
      return this.describeWorkspaceRecordWithGitData(input.workspace, input.projectRecord);
    }
    return this.describeWorkspaceRecord(input.workspace, input.projectRecord);
  }

  markWorkspaceArchiving(workspaceIds: Iterable<string>, archivingAt: string): void {
    this.workspaceArchiveOperations.markArchiving(workspaceIds, archivingAt);
  }

  clearWorkspaceArchiving(workspaceIds: Iterable<string>): void {
    this.workspaceArchiveOperations.clearArchiving(workspaceIds);
  }

  private async buildWorkspaceDescriptorMap(options: {
    includeGitData: boolean;
    workspaceIds?: Iterable<string>;
  }): Promise<Map<string, WorkspaceDescriptorPayload>> {
    return this.workspaceDirectory.buildDescriptorMap(options);
  }

  // external path→workspace adapter, not ownership. Used by archive-by-path flows
  // where the request carries a worktree path (unique to one workspace) rather
  // than a workspaceId. This is a directory lookup for an archive target, not a
  // status/ownership attribution.
  private async findWorkspaceIdForCwd(cwd: string): Promise<string | null> {
    // Explicit archive administration must prefer an archived exact match to an active ancestor.
    return findWorkspaceIdForPath(this.workspaceRegistry, cwd);
  }

  private matchesWorkspaceFilter(input: {
    workspace: WorkspaceDescriptorPayload;
    filter: FetchWorkspacesRequestFilter | undefined;
  }): boolean {
    return this.workspaceDirectory.matchesFilter(input);
  }

  private async listFetchWorkspacesEntries(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
    options?: { includeProjectless?: boolean },
  ): Promise<{
    entries: FetchWorkspacesResponseEntry[];
    emptyProjects: WorkspaceProjectDescriptorPayload[];
    pageInfo: FetchWorkspacesResponsePageInfo;
  }> {
    try {
      return await this.workspaceDirectory.listFetchEntries(
        {
          ...request,
          filter: {
            ...request.filter,
            ...(request.includeBackground ? { includeBackground: true } : {}),
          },
        },
        {
          includeProjectless:
            options?.includeProjectless ?? this.supports(CLIENT_CAPS.projectlessWorkspaces),
        },
      );
    } catch (error) {
      if (error instanceof CursorError) {
        throw new SessionRequestError("invalid_cursor", error.message);
      }
      throw error;
    }
  }

  private recordWorkspaceUpdateVisibility(
    subscription: WorkspaceUpdatesSubscriptionState,
    payload: WorkspaceUpdatePayload,
  ): void {
    if (payload.kind === "upsert") {
      if (payload.workspace.projectId) {
        subscription.visibleEmptyProjectIds?.delete(payload.workspace.projectId);
      }
    } else {
      if (payload.emptyProject) {
        subscription.visibleEmptyProjectIds?.add(payload.emptyProject.projectId);
      }
      if (payload.removedProjectId) {
        subscription.visibleEmptyProjectIds?.delete(payload.removedProjectId);
      }
    }
  }

  private enqueueOutboundWorkspacePayloads(
    subscription: WorkspaceUpdatesSubscriptionState,
    payloads: readonly WorkspaceUpdatePayload[],
  ): void {
    if (
      payloads.length === 0 ||
      this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription
    ) {
      return;
    }
    if (payloads.length === 1) {
      const payload = payloads[0];
      const workspaceId = payload.kind === "upsert" ? payload.workspace.id : payload.id;
      // Supersede any older unsent burst frame for this workspace before emitting immediately
      // so interactive RPC handlers (create/open/detach) never wait behind or get overwritten
      // by a draining multi-workspace burst.
      subscription.outboundPacedByWorkspaceId.delete(workspaceId);
      this.recordWorkspaceUpdateVisibility(subscription, payload);
      subscription.lastEmittedByWorkspaceId.set(workspaceId, payload);
      subscription.owner.emit({ type: "workspace_update", payload });
      return;
    }
    // Queue multi-workspace bursts for paced one-at-a-time draining without holding
    // `activeFlush` or blocking unrelated interactive RPC replies. Latest-wins per
    // workspace ID prevents stale queued frames from overwriting newer state.
    for (const payload of payloads) {
      const workspaceId = payload.kind === "upsert" ? payload.workspace.id : payload.id;
      this.recordWorkspaceUpdateVisibility(subscription, payload);
      subscription.lastEmittedByWorkspaceId.set(workspaceId, payload);
      subscription.outboundPacedByWorkspaceId.set(workspaceId, payload);
    }
    if (!subscription.outboundPump) {
      this.pumpOutboundWorkspaceUpdates(subscription);
    }
  }

  private pumpOutboundWorkspaceUpdates(subscription: WorkspaceUpdatesSubscriptionState): void {
    const pump = (async () => {
      while (subscription.outboundPacedByWorkspaceId.size > 0) {
        if (
          this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription ||
          subscription.owner.signal.aborted
        ) {
          subscription.outboundPacedByWorkspaceId.clear();
          return;
        }
        const nextEntry = subscription.outboundPacedByWorkspaceId.entries().next().value;
        if (!nextEntry) {
          return;
        }
        const [workspaceId, payload] = nextEntry;
        subscription.outboundPacedByWorkspaceId.delete(workspaceId);
        try {
          await subscription.owner.emitAndWait({ type: "workspace_update", payload });
        } catch (error) {
          subscription.outboundPacedByWorkspaceId.clear();
          if (!subscription.owner.signal.aborted) {
            this.sessionLogger.debug(
              { err: error, subscriptionId: subscription.subscriptionId },
              "Stopping workspace_update burst after send failure",
            );
          }
          return;
        }
      }
    })().finally(() => {
      if (subscription.outboundPump === pump) {
        subscription.outboundPump = null;
      }
      if (
        subscription.outboundPacedByWorkspaceId.size > 0 &&
        this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) === subscription &&
        !subscription.owner.signal.aborted
      ) {
        this.pumpOutboundWorkspaceUpdates(subscription);
      }
    });
    subscription.outboundPump = pump;
  }

  private flushBootstrappedWorkspaceUpdates(
    subscription: WorkspaceUpdatesSubscriptionState,
    options?: {
      snapshotByWorkspaceId?: Map<string, BootstrapUpdateSnapshot>;
    },
  ): void {
    if (
      this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription ||
      !subscription.isBootstrapping
    ) {
      return;
    }

    subscription.isBootstrapping = false;
    const pending = Array.from(subscription.pendingUpdatesByWorkspaceId.values());
    subscription.pendingUpdatesByWorkspaceId.clear();

    const payloadsToEmit: WorkspaceUpdatePayload[] = [];
    for (const payload of pending) {
      if (payload.kind === "upsert") {
        const snapshot = options?.snapshotByWorkspaceId?.get(payload.workspace.id);
        const updateActivityAtMs = payload.workspace.activityAt
          ? Date.parse(payload.workspace.activityAt)
          : null;
        const shouldEmit = shouldEmitPendingBootstrapUpdate({
          snapshot: snapshot
            ? {
                status: snapshot.status,
                statusEnteredAt: snapshot.statusEnteredAt,
                activityAtMs: snapshot.activityAtMs,
                waitingOn: snapshot.waitingOn,
                heartbeatCount: snapshot.heartbeatCount,
              }
            : null,
          update: {
            status: payload.workspace.status,
            statusEnteredAt: payload.workspace.statusEnteredAt ?? null,
            activityAtMs: Number.isNaN(updateActivityAtMs) ? null : updateActivityAtMs,
            waitingOn: payload.workspace.waitingOn,
            heartbeatCount: payload.workspace.heartbeatCount,
          },
        });
        if (!shouldEmit) {
          continue;
        }
      }
      payloadsToEmit.push(payload);
    }
    this.enqueueOutboundWorkspacePayloads(subscription, payloadsToEmit);
  }

  private async buildProjectDescriptor(
    project: PersistedProjectRecord,
  ): Promise<WorkspaceProjectDescriptorPayload> {
    const icon = await this.projectIcons.snapshot(project);
    return {
      projectId: project.projectId,
      ...(project.projectKey ? { projectKey: project.projectKey } : {}),
      projectDisplayName: resolveProjectDisplayName(project),
      projectCustomName: project.customName ?? null,
      projectCustomIconRevision: project.customIconRevision ?? null,
      projectIconRevision: icon.revision,
      projectRootPath: project.rootPath,
      projectKind: project.kind,
    };
  }

  private async withWorkspaceCheckout<T>(
    workspaceId: string,
    run: (checkoutPath: string | null) => Promise<T>,
  ): Promise<T> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      return run(null);
    }
    const checkoutPath = await resolveWorkspaceBackingPath(workspace, {
      paseoHome: this.paseoHome,
      paseoWorktreesBaseRoot: this.worktreesRoot,
    });
    return this.workspaceArchiveOperations.withCheckout(checkoutPath, () => run(checkoutPath));
  }

  private async withCheckoutForDirectory<T>(cwd: string, run: () => Promise<T>): Promise<T> {
    const normalizedCwd = resolve(cwd);
    const matchingWorkspace = await findCheckoutWorkspace(this.workspaceRegistry, normalizedCwd);
    let checkoutPath = normalizedCwd;
    if (matchingWorkspace) {
      checkoutPath = await resolveWorkspaceBackingPath(matchingWorkspace, {
        paseoHome: this.paseoHome,
        paseoWorktreesBaseRoot: this.worktreesRoot,
      });
    } else {
      const checkout = await this.workspaceGitService.getCheckout(normalizedCwd);
      if (checkout.isGit && checkout.worktreeRoot) {
        checkoutPath = resolve(checkout.worktreeRoot);
      }
    }
    return this.workspaceArchiveOperations.withCheckout(checkoutPath, run);
  }

  private async restoreWorkspaceAndEmit(workspaceId: string): Promise<void> {
    await this.workspaceArchiveOperations.restore(workspaceId, () =>
      this.withWorkspaceCheckout(workspaceId, async () => {
        await this.workspaceRecovery.restore(workspaceId, { caller: this.currentCaller() });
        await this.publishRecoveredWorkspace(workspaceId);
      }),
    );
  }

  private async publishRecoveredWorkspace(workspaceId: string): Promise<void> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw new Error(`Recovered workspace record not found: ${workspaceId}`);
    }
    if (this.onWorkspaceRecovered) {
      try {
        await this.onWorkspaceRecovered(workspace);
        return;
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, workspaceId },
          "Failed to publish workspace recovery to active sessions",
        );
      }
    }
    await this.refreshRecoveredWorkspaceForExternalMutation(workspace);
  }

  private async restoreOwningWorkspaceForLegacyAgentRefresh(agentId: string): Promise<void> {
    // COMPAT(worktreeRestore): clients older than v0.1.105 used refresh_agent_request
    // as their explicit recovery RPC. Remove after 2027-01-11.
    if (!clientUsesLegacyWorkspaceRestore(this.appVersion)) {
      return;
    }
    const record = await this.agentStorage.get(agentId);
    if (!record?.workspaceId) {
      return;
    }
    const recovery = await this.workspaceRecovery.inspect(record.workspaceId);
    if (recovery.kind !== "recoverable") {
      return;
    }
    await this.restoreWorkspaceAndEmit(record.workspaceId);
  }

  private async createPaseoWorktree(
    input: CreatePaseoWorktreeInput,
  ): Promise<CreatePaseoWorktreeResult> {
    const result = await createPaseoWorktree(input, {
      lifecycle: this.pluginRuntime,
      worktreeManagers: this.pluginRuntime,
      github: this.github,
      workspaceGitService: this.workspaceGitService,
      workspaceProvisioning: this.workspaceProvisioning,
    });
    void Promise.all([
      this.gitMutation.notifyGitMutation(input.cwd, "create-worktree"),
      this.gitMutation.notifyGitMutation(result.worktree.worktreePath, "create-worktree"),
    ]).catch((error) => {
      this.sessionLogger.warn(
        { err: error, cwd: input.cwd, worktreePath: result.worktree.worktreePath },
        "Failed to warm git snapshots after creating worktree",
      );
    });
    return result;
  }

  private async listActiveWorkspaceRefs(): Promise<ActiveWorkspaceRef[]> {
    const workspaces = await this.workspaceRegistry.listActive();
    return workspaces
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        worktreeRoot: workspace.worktreeRoot,
        isPaseoOwnedWorktree: workspace.isPaseoOwnedWorktree,
        isPaseoOwnedDirectory: workspace.isPaseoOwnedDirectory,
        mainRepoRoot: workspace.mainRepoRoot,
        worktreeManagerPluginId: workspace.worktreeManagerPluginId,
        untrustedSource: workspace.untrustedSource,
      }));
  }

  private async archiveWorkspaceRecord(
    workspaceId: string,
    archivedAt?: string,
    context?: { caller?: DaemonCaller },
  ): Promise<void> {
    const archiveTimestamp = archivedAt ?? new Date().toISOString();
    const existingWorkspace = await archivePersistedWorkspaceRecord({
      workspaceId,
      archivedAt: archiveTimestamp,
      workspaceRegistry: this.workspaceRegistry,
      ...(context?.caller ? { context: { caller: context.caller } } : {}),
    });
    if (!existingWorkspace) {
      this.workspaceObservation.forgetWorkspace(workspaceId);
      return;
    }

    if (!existingWorkspace.archivedAt) {
      const activeSiblings =
        existingWorkspace.projectId !== null
          ? (await this.workspaceRegistry.listActive()).filter(
              (workspace) =>
                workspace.projectId === existingWorkspace.projectId && !workspace.archivedAt,
            )
          : [];
      this.sessionLogger.info(
        {
          workspaceId,
          workspaceCwd: existingWorkspace.cwd,
          projectId: existingWorkspace.projectId,
          projectArchived: existingWorkspace.projectId !== null && activeSiblings.length === 0,
          archivedAt: archiveTimestamp,
        },
        "Workspace archived",
      );
    }

    await this.teardownArchivedWorkspace(existingWorkspace.workspaceId);
  }

  private async teardownArchivedWorkspace(workspaceId: string): Promise<void> {
    this.workspaceObservation.forgetWorkspace(workspaceId);
    await closeWorkspaceServiceTunnels(this.tunnelManager, workspaceId);
    this.scriptRuntimeStore?.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  }

  private async withCoalescedWorkspaceUpdates(
    targetWorkspaceIds: ReadonlySet<string>,
    agentIds: readonly string[],
    work: (affectedWorkspaceIds: Set<string>) => Promise<void>,
  ): Promise<void> {
    const affectedWorkspaceIds = new Set<string>();
    for (const workspaceId of targetWorkspaceIds) {
      this.heldWorkspaceUpdateCounts.set(
        workspaceId,
        (this.heldWorkspaceUpdateCounts.get(workspaceId) ?? 0) + 1,
      );
    }
    try {
      await work(affectedWorkspaceIds);
      await Promise.all(agentIds.map((agentId) => this.agentUpdates.flushAgentUpdates(agentId)));
    } finally {
      for (const workspaceId of targetWorkspaceIds) {
        const nextCount = (this.heldWorkspaceUpdateCounts.get(workspaceId) ?? 0) - 1;
        if (nextCount > 0) {
          this.heldWorkspaceUpdateCounts.set(workspaceId, nextCount);
        } else {
          this.heldWorkspaceUpdateCounts.delete(workspaceId);
        }
      }
    }
    const workspaceIdsToEmit: string[] = [];
    for (const workspaceId of new Set([...targetWorkspaceIds, ...affectedWorkspaceIds])) {
      if (this.heldWorkspaceUpdateCounts.has(workspaceId)) continue;
      if (
        this.heldWorkspaceUpdatesPending.has(workspaceId) ||
        affectedWorkspaceIds.has(workspaceId)
      ) {
        this.heldWorkspaceUpdatesPending.delete(workspaceId);
        workspaceIdsToEmit.push(workspaceId);
      }
    }
    if (workspaceIdsToEmit.length > 0) {
      try {
        await this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIdsToEmit);
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, workspaceIds: workspaceIdsToEmit },
          "Failed to emit batched workspace updates after close_items",
        );
      }
    }
  }

  private async emitWorkspaceUpdatesForWorkspaceIds(
    workspaceIds: Iterable<string>,
    options?: WorkspaceUpdateOptions,
  ): Promise<void> {
    const immediateWorkspaceIds = new Set<string>();
    for (const workspaceId of workspaceIds) {
      if (this.workspaceRegistry.isBroadcastDeferred?.(workspaceId)) continue;
      if (!options && (this.heldWorkspaceUpdateCounts.get(workspaceId) ?? 0) > 0) {
        this.heldWorkspaceUpdatesPending.add(workspaceId);
        continue;
      }
      immediateWorkspaceIds.add(workspaceId);
    }
    if (immediateWorkspaceIds.size === 0) return;
    await Promise.all(
      [...this.workspaceUpdatesSubscriptions.values()].map((subscription) =>
        this.enqueueWorkspaceUpdates(immediateWorkspaceIds, subscription, options),
      ),
    );
  }

  private mergeWorkspaceUpdateOptions(
    existing: WorkspaceUpdateOptions | undefined,
    incoming: WorkspaceUpdateOptions | undefined,
  ): WorkspaceUpdateOptions | undefined {
    if (!existing) return incoming;
    if (!incoming) return existing;
    return {
      optimisticStatus: incoming.optimisticStatus ?? existing.optimisticStatus,
      removedProjectId: incoming.removedProjectId ?? existing.removedProjectId,
    };
  }

  private enqueueWorkspaceUpdates(
    workspaceIds: ReadonlySet<string>,
    subscription: WorkspaceUpdatesSubscriptionState,
    options: WorkspaceUpdateOptions | undefined,
  ): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
      return Promise.resolve();
    }
    if (!subscription.queuedFlush) {
      let resolveFlush!: () => void;
      let rejectFlush!: (error: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolveFlush = res;
        rejectFlush = rej;
      });
      subscription.queuedFlush = {
        optionsByWorkspaceId: new Map(),
        promise,
        resolve: resolveFlush,
        reject: rejectFlush,
      };
    }
    for (const workspaceId of workspaceIds) {
      const previousOptions = subscription.queuedFlush.optionsByWorkspaceId.get(workspaceId);
      subscription.queuedFlush.optionsByWorkspaceId.set(
        workspaceId,
        this.mergeWorkspaceUpdateOptions(previousOptions, options),
      );
    }
    const waiter = subscription.queuedFlush.promise;
    if (!subscription.activeFlush) {
      this.drainWorkspaceUpdateQueue(subscription);
    }
    return waiter;
  }

  private drainWorkspaceUpdateQueue(subscription: WorkspaceUpdatesSubscriptionState): void {
    const run = (async () => {
      while (subscription.queuedFlush) {
        const batch = subscription.queuedFlush;
        subscription.queuedFlush = null;
        if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
          batch.resolve();
          return;
        }
        try {
          await this.delivery.forSource(subscription.owner.source, () =>
            this.emitWorkspaceUpdateBatch(batch.optionsByWorkspaceId, subscription),
          );
          batch.resolve();
        } catch (error) {
          batch.reject(error);
        }
      }
    })().finally(() => {
      if (subscription.activeFlush === run) {
        subscription.activeFlush = null;
      }
      if (subscription.queuedFlush) {
        this.drainWorkspaceUpdateQueue(subscription);
      }
    });
    subscription.activeFlush = run;
  }

  private collectWorkspaceUpdatePayload(
    subscription: WorkspaceUpdatesSubscriptionState,
    workspaceId: string,
    payload: WorkspaceUpdatePayload,
    payloadsToEmit: WorkspaceUpdatePayload[],
  ): void {
    if (subscription.isBootstrapping) {
      this.recordWorkspaceUpdateVisibility(subscription, payload);
      subscription.pendingUpdatesByWorkspaceId.set(workspaceId, payload);
      return;
    }
    payloadsToEmit.push(payload);
  }

  private async emitWorkspaceUpdateBatch(
    optionsByWorkspaceId: ReadonlyMap<string, WorkspaceUpdateOptions | undefined>,
    subscription: WorkspaceUpdatesSubscriptionState,
  ): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
      return;
    }

    const descriptorsByWorkspaceId = await this.buildWorkspaceDescriptorMap({
      workspaceIds: optionsByWorkspaceId.keys(),
      includeGitData: true,
    });

    const supportsProjectless = this.supportsForSource(
      CLIENT_CAPS.projectlessWorkspaces,
      subscription.owner.source,
    );
    const payloadsToEmit: WorkspaceUpdatePayload[] = [];
    const observationNotifications: Array<() => void> = [];
    for (const [workspaceId, options] of optionsByWorkspaceId) {
      if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
        return;
      }
      const workspace = descriptorsByWorkspaceId.get(workspaceId);
      const filteredWorkspace = this.selectVisibleWorkspaceForSubscription(
        workspace,
        subscription.filter,
        supportsProjectless,
      );
      const nextWorkspace = this.applyOptimisticWorkspaceStatus(
        filteredWorkspace,
        options?.optimisticStatus,
      );
      const lastEmitted = subscription.lastEmittedByWorkspaceId.get(workspaceId);
      this.workspaceObservation.recordDescriptorState(workspaceId, nextWorkspace);
      if (!nextWorkspace) {
        if (this.shouldSkipWorkspaceRemoval(lastEmitted, options?.removedProjectId)) {
          continue;
        }
        if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription) {
          return;
        }
        subscription.lastEmittedByWorkspaceId.delete(workspaceId);
        observationNotifications.push(() => this.workspaceObservation.onDescriptorRemoved());
        const removePayload = await this.buildWorkspaceRemoveUpdatePayload(
          workspaceId,
          options?.removedProjectId,
        );
        const sequencedRemove = this.directorySync.sequenceWorkspaceUpdate(
          removePayload,
          workspace ?? null,
          workspaceId,
          subscription.syncEnabled === true,
          subscription.filter?.includeBackground,
        );
        this.collectWorkspaceUpdatePayload(
          subscription,
          workspaceId,
          sequencedRemove,
          payloadsToEmit,
        );
        continue;
      }

      const nextPayload: WorkspaceUpdatePayload = this.directorySync.sequenceWorkspaceUpdate(
        { kind: "upsert", workspace: nextWorkspace },
        workspace ?? null,
        workspaceId,
        subscription.syncEnabled === true,
        subscription.filter?.includeBackground,
      );

      if (
        lastEmitted &&
        lastEmitted.kind === "upsert" &&
        equal(lastEmitted.workspace, nextWorkspace)
      ) {
        continue;
      }

      const previousWorkspace = lastEmitted?.kind === "upsert" ? lastEmitted.workspace : null;
      observationNotifications.push(() =>
        this.workspaceObservation.onDescriptorUpsert(previousWorkspace, nextWorkspace),
      );
      this.collectWorkspaceUpdatePayload(subscription, workspaceId, nextPayload, payloadsToEmit);
    }

    this.enqueueOutboundWorkspacePayloads(subscription, payloadsToEmit);
    for (const notify of observationNotifications) {
      notify();
    }
  }

  private selectVisibleWorkspaceForSubscription(
    workspace: WorkspaceDescriptorPayload | undefined,
    filter: WorkspaceUpdatesSubscriptionState["filter"],
    supportsProjectless: boolean,
  ): WorkspaceDescriptorPayload | null {
    if (!workspace) return null;
    if (!supportsProjectless && workspace.projectId === null) return null;
    return this.matchesWorkspaceFilter({ workspace, filter }) ? workspace : null;
  }

  private applyOptimisticWorkspaceStatus(
    workspace: WorkspaceDescriptorPayload | null,
    optimisticStatus: WorkspaceDescriptorPayload["status"] | undefined,
  ): WorkspaceDescriptorPayload | null {
    if (!workspace || !optimisticStatus) {
      return workspace;
    }
    return { ...workspace, status: optimisticStatus };
  }

  private shouldSkipWorkspaceRemoval(
    lastEmitted: WorkspaceUpdatePayload | undefined,
    removedProjectId: string | undefined,
  ): boolean {
    if (lastEmitted?.kind === "remove") {
      return !removedProjectId || lastEmitted.removedProjectId === removedProjectId;
    }
    return !lastEmitted && !removedProjectId;
  }

  private async buildWorkspaceRemoveUpdatePayload(
    workspaceId: string,
    removedProjectId?: string,
  ): Promise<WorkspaceUpdatePayload> {
    if (removedProjectId) {
      return { kind: "remove", id: workspaceId, removedProjectId };
    }
    return {
      kind: "remove",
      id: workspaceId,
      ...(await this.resolveProjectWithoutActiveWorkspacesForArchivedWorkspace(workspaceId)),
    };
  }

  // When a workspace is archived its project may have no active workspaces left.
  // Resolve that project parent so the `remove` update can carry it, keeping the
  // sidebar in sync without a full re-hydration.
  private async resolveProjectWithoutActiveWorkspacesForArchivedWorkspace(
    workspaceId: string,
  ): Promise<{ emptyProject: WorkspaceProjectDescriptorPayload } | null> {
    const archivedWorkspace = await this.workspaceRegistry.get(workspaceId);
    if (!archivedWorkspace || archivedWorkspace.projectId === null) {
      return null;
    }
    const projectWithoutActiveWorkspaces = (await this.workspaceDirectory.listEmptyProjects()).find(
      (project) => project.projectId === archivedWorkspace.projectId,
    );
    return projectWithoutActiveWorkspaces ? { emptyProject: projectWithoutActiveWorkspaces } : null;
  }

  private async emitWorkspaceUpdateForTerminalContribution(
    event: TerminalWorkspaceContributionChangedEvent,
  ): Promise<void> {
    // A terminal's activity contributes only to the workspace it carries. A
    // terminal with no workspaceId attributes to nothing — status is per-id.
    if (!event.workspaceId) {
      return;
    }
    await this.emitWorkspaceUpdatesForWorkspaceIds([event.workspaceId]);
  }

  // A git fact (branch, diff, dirty, PR) changed at `cwd`. Every workspace whose
  // OWN cwd is this folder re-derives its git facts from that folder (id → cwd)
  // and emits its own per-id descriptor. This is a deliberate same-folder fan,
  // not a cwd → id ownership lookup: git never resolves which workspace owns a
  // path. See `workspaceIdsOnCheckout`.
  private async emitWorkspaceUpdateForCwd(cwd: string, options?: {}): Promise<void> {
    if (this.workspaceUpdatesSubscriptions.size === 0) return;
    const workspaceIds = workspaceIdsOnCheckout(await this.workspaceRegistry.listActive(), cwd);
    if (workspaceIds.length === 0) {
      return;
    }
    await this.emitWorkspaceUpdatesForWorkspaceIds(workspaceIds, options);
  }

  private async handleFetchAgents(
    request: Extract<SessionInboundMessage, { type: "fetch_agents_request" }>,
  ): Promise<void> {
    const owner = request.subscribe
      ? this.delivery.begin("agents", request.subscribe.subscriptionId, (id) => {
          this.agentUpdates.clearSubscription(id);
          this.refreshObservationProducers();
        })
      : null;
    const subscriptionId = owner?.responseId;
    const backgroundVisibility = this.resolveBackgroundVisibility(
      request.includeBackground || request.filter?.includeBackground,
    );
    try {
      if (owner) {
        this.agentUpdates.beginSubscription({
          subscriptionId: owner.id,
          isProviderVisible: (provider) =>
            this.delivery.forSource(owner.source, () => this.isProviderVisibleToClient(provider)),
          filter: request.filter,
          backgroundVisibility,
          syncEnabled: Boolean(request.sync),
          emit: (message) => {
            if (message.type === "agent_update") owner.emit(message);
          },
        });
        this.refreshObservationProducers();
      }

      const synced = request.sync
        ? await this.readAgentDirectorySync(request, backgroundVisibility)
        : null;
      const payload = synced
        ? synced.payload
        : await this.listFetchAgentsEntries(request, backgroundVisibility);
      const snapshotAgentIds = resolveAgentSubscriptionSnapshotIds(synced, payload, request);
      const snapshotUpdatedAtByAgentId = new Map<string, number>();
      for (const entry of payload.entries) {
        const parsedUpdatedAt = Date.parse(entry.agent.updatedAt);
        if (!Number.isNaN(parsedUpdatedAt)) {
          snapshotUpdatedAtByAgentId.set(entry.agent.id, parsedUpdatedAt);
        }
      }

      this.emit({
        type: "fetch_agents_response",
        payload: {
          requestId: request.requestId,
          ...(subscriptionId ? { subscriptionId } : {}),
          ...payload,
        },
      });

      if (subscriptionId) {
        this.agentUpdates.flushBootstrapped(owner!.id, {
          snapshotUpdatedAtByAgentId,
          snapshotAgentIds,
        });
      }
    } catch (error) {
      if (subscriptionId) {
        await owner?.release();
      }
      const code = error instanceof SessionRequestError ? error.code : "fetch_agents_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch agents";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_agents_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchAgentHistory(
    request: Extract<SessionInboundMessage, { type: "fetch_agent_history_request" }>,
  ): Promise<void> {
    try {
      const payload = await this.listFetchAgentsEntries(
        request,
        this.resolveBackgroundVisibility(request.filter?.includeBackground),
      );
      this.emit({
        type: "fetch_agent_history_response",
        payload: {
          requestId: request.requestId,
          ...payload,
        },
      });
    } catch (error) {
      const code = error instanceof SessionRequestError ? error.code : "fetch_agent_history_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch agent history";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_agent_history_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchRecentProviderSessions(
    request: Extract<SessionInboundMessage, { type: "fetch_recent_provider_sessions_request" }>,
  ): Promise<void> {
    try {
      const result = await listImportableProviderSessions({
        request,
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        providerSnapshotManager: this.providerSnapshotManager,
        allowsCwd: this.authorization.hasScope()
          ? (cwd) => this.scopeResolver.allowsRawPath(cwd)
          : undefined,
      });
      this.emit({
        type: "fetch_recent_provider_sessions_response",
        payload: {
          requestId: request.requestId,
          entries: result.entries,
          ...(result.filteredAlreadyImportedCount > 0
            ? { filteredAlreadyImportedCount: result.filteredAlreadyImportedCount }
            : {}),
          ...(result.providerErrors.length > 0 ? { providerErrors: result.providerErrors } : {}),
        },
      });
    } catch (error) {
      const code =
        error instanceof ImportSessionsRequestError
          ? error.code
          : "fetch_recent_provider_sessions_failed";
      const message =
        error instanceof Error ? error.message : "Failed to fetch recent provider sessions";
      this.sessionLogger.error(
        { err: error },
        "Failed to handle fetch_recent_provider_sessions_request",
      );
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchWorkspacesRequest(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ): Promise<void> {
    const owner = request.subscribe
      ? this.delivery.begin("workspaces", request.subscribe.subscriptionId, async (id) => {
          this.workspaceUpdatesSubscriptions.get(id)?.outboundPacedByWorkspaceId.clear();
          this.workspaceUpdatesSubscriptions.delete(id);
          this.refreshObservationProducers();
          await this.workspaceObservation.reconcileNow();
        })
      : null;
    const subscriptionId = owner?.responseId;
    const subscription: WorkspaceUpdatesSubscriptionState | null = owner
      ? {
          subscriptionId: owner.id,
          owner,
          syncEnabled: Boolean(request.sync),
          filter: {
            ...request.filter,
            ...(request.includeBackground ? { includeBackground: true } : {}),
          },
          isBootstrapping: true,
          pendingUpdatesByWorkspaceId: new Map(),
          lastEmittedByWorkspaceId: new Map(),
          visibleEmptyProjectIds: new Set(),
          activeFlush: null,
          queuedFlush: null,
          outboundPacedByWorkspaceId: new Map(),
          outboundPump: null,
        }
      : null;
    if (subscription) {
      this.workspaceUpdatesSubscriptions.set(subscription.subscriptionId, subscription);
      this.refreshObservationProducers();
    }
    try {
      this.sessionLogger.debug(
        {
          requestId: request.requestId,
          subscribeRequested: Boolean(request.subscribe),
          filter: request.filter ?? null,
          sort: request.sort ?? null,
          page: request.page ?? null,
        },
        "fetch_workspaces_request_received",
      );
      const { payload, clientWorkspaces } = request.sync
        ? await this.readWorkspaceDirectorySync(request)
        : await this.listFetchWorkspacesEntries(request).then((page) => ({
            payload: page,
            clientWorkspaces: page.entries,
          }));

      this.sessionLogger.debug(
        {
          requestId: request.requestId,
          subscriptionId,
          pageInfo: payload.pageInfo,
          payload: summarizeFetchWorkspacesEntries(payload.entries),
        },
        "fetch_workspaces_response_ready",
      );
      const snapshot = this.buildBootstrapSnapshot(clientWorkspaces);
      if (subscription) {
        this.seedWorkspaceSubscriptionSnapshot(
          subscription,
          clientWorkspaces,
          payload.emptyProjects,
        );
      }

      this.emit({
        type: "fetch_workspaces_response",
        payload: {
          requestId: request.requestId,
          ...(subscriptionId ? { subscriptionId } : {}),
          ...payload,
        },
      });

      if (subscription) {
        await this.workspaceObservation.reconcileNow();
        this.flushBootstrappedWorkspaceUpdates(subscription, snapshot);
      }
    } catch (error) {
      await owner?.release();
      const code = error instanceof SessionRequestError ? error.code : "fetch_workspaces_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch workspaces";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_workspaces_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleFetchWorkspaceRequest(
    request: Extract<SessionInboundMessage, { type: "fetch_workspace_request" }>,
  ): Promise<void> {
    const workspaceId = request.workspaceId.trim();
    if (!workspaceId) {
      this.emit({
        type: "fetch_workspace_response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: "workspaceId is required",
        },
      });
      return;
    }
    try {
      const workspace = await this.workspaceDirectory.getWorkspace(workspaceId);
      this.emit({
        type: "fetch_workspace_response",
        payload: {
          requestId: request.requestId,
          workspace,
          error: null,
        },
      });
    } catch (error) {
      const code = error instanceof SessionRequestError ? error.code : "fetch_workspace_failed";
      const message = error instanceof Error ? error.message : "Failed to fetch workspace";
      this.sessionLogger.error({ err: error }, "Failed to handle fetch_workspace_request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: message,
          code,
        },
      });
    }
  }

  private async handleProjectListRequest(
    request: Extract<SessionInboundMessage, { type: "project.list.request" }>,
  ): Promise<void> {
    try {
      const projects = await Promise.all(
        (await this.projectRegistry.list())
          .filter((project) => !project.archivedAt)
          .map((project) => this.buildProjectDescriptor(project)),
      );
      const synchronized = request.sync
        ? this.directorySync.synchronizeProjects(projects, request.sync)
        : null;
      this.emit({
        type: "project.list.response",
        payload: {
          requestId: request.requestId,
          ...(synchronized ?? { projects }),
        },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to handle project.list.request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: "project.list.request",
          error: error instanceof Error ? error.message : "Failed to list projects",
          code: "project_list_failed",
        },
      });
    }
  }

  private async handleProjectSuggestionsRequest(
    request: Extract<SessionInboundMessage, { type: "project.suggestions.request" }>,
  ): Promise<void> {
    try {
      const result = await listProjectSuggestions({
        request,
        agentManager: this.agentManager,
        projectRegistry: this.projectRegistry,
        workspaceGitService: this.workspaceGitService,
        paseoWorktreesRoot: resolvePaseoWorktreesBaseRoot({
          paseoHome: this.paseoHome,
          worktreesRoot: this.worktreesRoot,
        }),
      });
      this.emit({
        type: "project.suggestions.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to handle project.suggestions.request");
      this.emit({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error: error instanceof Error ? error.message : "Failed to list project suggestions",
          code:
            error instanceof ProjectSuggestionsRequestError
              ? error.code
              : "project_suggestions_failed",
        },
      });
    }
  }

  private requireWorkspaceLabels(): WorkspaceLabelService {
    if (!this.workspaceLabelService) {
      throw new SessionRequestError("workspace_labels_unavailable", "Workspace labels unavailable");
    }
    return this.workspaceLabelService;
  }

  private emitWorkspaceLabelError(
    request: { requestId: string; type: string },
    error: unknown,
  ): void {
    this.emit({
      type: "rpc_error",
      payload: {
        requestId: request.requestId,
        requestType: request.type,
        code: workspaceLabelErrorCode(error),
        error: error instanceof Error ? error.message : "Workspace label operation failed",
      },
    });
  }

  private async handleWorkspaceLabelList(
    request: Extract<SessionInboundMessage, { type: "workspace.label.list.request" }>,
  ): Promise<void> {
    const service = this.requireWorkspaceLabels();
    if (!request.subscribe) {
      this.emit({
        type: "workspace.label.list.response",
        payload: { requestId: request.requestId, ...(await service.list(request.sync)) },
      });
      return;
    }
    let bootstrap: ReturnType<typeof service.subscribe> | undefined;
    const owner = this.delivery.begin("labels", request.subscribe.subscriptionId, async () => {
      await bootstrap?.then(
        (subscription) => subscription.unsubscribe(),
        () => undefined,
      );
    });
    try {
      type LiveChange = Parameters<Parameters<typeof service.subscribe>[0]["onChange"]>[0];
      const pending = new Map<string, LiveChange>();
      let ready = false;
      const emitChange = (change: LiveChange): void => {
        owner.emit({
          type: "workspace.label.update",
          payload: change,
        });
      };
      bootstrap = service.subscribe({
        cursor: request.sync,
        onChange: (change) => {
          if (owner.signal.aborted) return;
          if (!ready)
            pending.set(change.kind === "upsert" ? change.label.name : change.name, change);
          else emitChange(change);
        },
      });
      const subscription = await bootstrap;
      if (owner.signal.aborted) return;
      this.emit({
        type: "workspace.label.list.response",
        payload: {
          requestId: request.requestId,
          subscriptionId: owner.responseId,
          ...subscription.snapshot,
        },
      });
      ready = true;
      for (const change of pending.values()) {
        if (change.seq > subscription.snapshot.sync.headSeq) emitChange(change);
      }
      pending.clear();
    } catch (error) {
      await owner.release();
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelAssignment(
    request: Extract<SessionInboundMessage, { type: "workspace.label.assignment.set.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().setAssignment(request);
      this.emit({
        type: "workspace.label.assignment.set.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelUpdate(
    request: Extract<SessionInboundMessage, { type: "workspace.label.update.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().update(request);
      this.emit({
        type: "workspace.label.update.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelDelete(
    request: Extract<SessionInboundMessage, { type: "workspace.label.delete.request" }>,
  ): Promise<void> {
    try {
      const result = await this.requireWorkspaceLabels().delete(request.name);
      this.emit({
        type: "workspace.label.delete.response",
        payload: { requestId: request.requestId, ...result },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async handleWorkspaceLabelDeleteInspection(
    request: Extract<SessionInboundMessage, { type: "workspace.label.delete.inspect.request" }>,
  ): Promise<void> {
    try {
      const affectedWorkspaceCount = await this.requireWorkspaceLabels().countAffectedWorkspaces(
        request.name,
      );
      this.emit({
        type: "workspace.label.delete.inspect.response",
        payload: { requestId: request.requestId, affectedWorkspaceCount },
      });
    } catch (error) {
      this.emitWorkspaceLabelError(request, error);
    }
  }

  private async readAgentDirectorySync(
    request: Extract<SessionInboundMessage, { type: "fetch_agents_request" }>,
    backgroundVisibility: BackgroundVisibility,
  ) {
    if (request.scope !== "active" || request.filter) {
      throw new SessionRequestError(
        "invalid_request",
        "Sequenced agent directory reads require scope=active and no filter.",
      );
    }
    // The canonical collection is complete; only the read below is scoped.
    const snapshot = await this.listFetchAgentsEntries(
      { ...request, page: { limit: Number.MAX_SAFE_INTEGER } },
      true,
      { includeProjectless: true },
    );
    const result = this.directorySync.synchronizeAgents(
      snapshot.entries,
      request.sync ?? {},
      backgroundVisibility,
    );
    const snapshotAgentIds = (
      await Promise.all(
        snapshot.entries.map(async (entry) =>
          (await this.agentDirectory.includes(entry.agent, backgroundVisibility))
            ? entry.agent.id
            : null,
        ),
      )
    ).filter((id): id is string => id !== null);
    const entries = await Promise.all(
      result.entries.map(async (entry) =>
        (await this.agentDirectory.includes(entry.agent, backgroundVisibility)) ? entry : null,
      ),
    );
    return {
      payload: { ...result, entries: entries.filter((entry) => entry !== null) },
      snapshotAgentIds,
    };
  }

  // A sequenced read returns entries tagged with `syncSeq` (and in changes mode only the entries
  // after the client's cursor), while the client holds every visible descriptor after applying it.
  // Return that full, untagged, visibility-filtered set so the subscription seeds from what the
  // client actually holds instead of re-emitting unchanged workspaces on the next Git snapshot.
  private async readWorkspaceDirectorySync(
    request: Extract<SessionInboundMessage, { type: "fetch_workspaces_request" }>,
  ) {
    if (request.filter)
      throw new SessionRequestError(
        "invalid_request",
        "Sequenced workspace directory reads do not support filters.",
      );
    let pageCursor: { afterSeq: number; highWaterSeq: number } | null = null;
    if (request.page?.cursor) {
      try {
        pageCursor = decodeWorkspaceSyncPageCursor(request.page.cursor);
      } catch (error) {
        if (error instanceof CursorError) {
          throw new SessionRequestError("invalid_cursor", error.message);
        }
        throw error;
      }
    }
    const allWorkspaces = await this.workspaceDirectory.listDescriptors();
    const result = this.directorySync.synchronizeWorkspaces(
      allWorkspaces,
      request.sync ?? {},
      request.includeBackground,
    );
    const matchesVisibility = (workspace: WorkspaceDescriptorPayload) =>
      request.includeBackground || !workspace.background;
    const visibleEntries = result.entries.filter(matchesVisibility);
    const page = selectWorkspaceSyncPage(
      visibleEntries,
      request.page?.limit ?? 200,
      pageCursor,
      result.sync?.headSeq,
    );
    return {
      payload: {
        ...result,
        entries: page.entries,
        pageInfo: {
          nextCursor: page.nextCursor,
          prevCursor: request.page?.cursor ?? null,
          hasMore: page.hasMore,
          totalCount: visibleEntries.length,
        },
        ...(result.sync
          ? {
              sync: {
                ...result.sync,
                headSeq: page.headSeq,
                // Removals up to the pinned head were already delivered with the first page.
                removals: pageCursor ? [] : result.sync.removals,
              },
            }
          : {}),
      },
      clientWorkspaces: allWorkspaces.filter(matchesVisibility),
    };
  }

  // Build the bootstrap snapshot used by `flushBootstrappedWorkspaceUpdates`
  // to decide which pending updates to drop. Captures the status,
  // statusEnteredAt, and activityAt (parsed to ms) for each workspace entry
  // so a status-only change (e.g. the unmask case), a statusEnteredAt-only
  // change (e.g. a fresh unmask time), AND a fresher activity all still
  // ship to the client.
  private buildBootstrapSnapshot(entries: FetchWorkspacesResponseEntry[]): {
    snapshotByWorkspaceId: Map<string, BootstrapUpdateSnapshot>;
  } {
    const snapshotByWorkspaceId = new Map<string, BootstrapUpdateSnapshot>();
    for (const entry of entries) {
      const parsedActivity = entry.activityAt ? Date.parse(entry.activityAt) : null;
      snapshotByWorkspaceId.set(entry.id, {
        status: entry.status,
        statusEnteredAt: entry.statusEnteredAt ?? null,
        activityAtMs: Number.isNaN(parsedActivity) ? null : parsedActivity,
        waitingOn: entry.waitingOn,
        heartbeatCount: entry.heartbeatCount,
      });
    }
    return { snapshotByWorkspaceId };
  }

  private seedWorkspaceSubscriptionSnapshot(
    subscription: WorkspaceUpdatesSubscriptionState,
    entries: FetchWorkspacesResponseEntry[],
    emptyProjects: WorkspaceProjectDescriptorPayload[],
  ): void {
    if (this.workspaceUpdatesSubscriptions.get(subscription.subscriptionId) !== subscription)
      return;
    for (const entry of entries) {
      subscription.lastEmittedByWorkspaceId.set(entry.id, {
        kind: "upsert",
        workspace: entry,
      });
    }
    for (const project of emptyProjects) {
      subscription.visibleEmptyProjectIds?.add(project.projectId);
    }
  }

  private async registerWorkspaceForImportedAgent(
    workspace: PersistedWorkspaceRecord,
  ): Promise<void> {
    try {
      if (!workspace.background) {
        this.workspaceObservation.touchWorkspace(workspace.workspaceId);
      }
      await this.describeWorkspaceRecord(workspace);
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
      await this.workspaceObservation.reconcileNow();
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: workspace.workspaceId, cwd: workspace.cwd },
        "Failed to register workspace for imported agent",
      );
    }
  }

  private async resolveCreationCaller(
    callerAgentId?: string,
  ): Promise<(CreateAgentCaller & { background?: boolean }) | null> {
    if (!callerAgentId) return null;
    let caller: (CreateAgentCaller & { background?: boolean }) | null =
      this.agentManager.getAgent(callerAgentId);
    if (!caller) {
      const stored = await this.agentStorage.get(callerAgentId);
      if (stored && !stored.archivedAt) caller = stored;
    }
    if (!caller) throw new Error(`Caller agent ${callerAgentId} not found`);
    return {
      id: caller.id,
      cwd: caller.cwd,
      workspaceId: caller.workspaceId,
      background: caller.background,
    };
  }

  private async workspaceBackgroundIntent(
    background: boolean | undefined,
    callerAgentId: string | undefined,
  ): Promise<{ background?: boolean; callerWorkspaceId?: string }> {
    const caller = await this.resolveCreationCaller(callerAgentId);
    return {
      background: inheritWorkspaceBackground(background, caller),
      callerWorkspaceId: caller?.workspaceId,
    };
  }

  private async createRequestedWorkspace(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.internal)
      throw new Error(
        "Public internal workspaces were removed; use background workspace creation.",
      );
    if (request.agent?.background !== undefined)
      throw new Error("Configure background on the workspace, not its initial agent.");
    let creationRequest = request;
    // Hooks belong to the operation: retries fingerprint the caller's input
    // and must not rerun hooks or compare their potentially changing output.
    if (this.pluginRuntime) {
      const { type, requestId, ...input } = request;
      const transformed = await this.pluginRuntime.before(
        "workspace.create.before",
        input,
        this.currentCaller(request.callerAgentId),
      );
      // Launch uses the caller's agent input, so naming must read the same selection.
      creationRequest = { ...transformed, type, requestId, agent: request.agent };
    }
    if (creationRequest.firstAgentContext && request.agent?.images?.length) {
      // Attach derived naming data after the public workspace hook has validated its result.
      creationRequest = {
        ...creationRequest,
        firstAgentContext: withInlineImageCount(
          creationRequest.firstAgentContext,
          request.agent.images,
        ),
      };
    }
    if (creationRequest.source.kind === "managed_directory") {
      return this.handleWorkspaceCreateManagedDirectory(creationRequest, workspaceId);
    }
    return creationRequest.source.kind === "directory"
      ? this.handleWorkspaceCreateLocal(creationRequest, workspaceId)
      : this.handleWorkspaceCreateWorktree(creationRequest, workspaceId);
  }

  private async handleWorkspaceCreateManagedDirectory(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.source.kind !== "managed_directory") {
      throw new Error("Unexpected workspace source");
    }

    const explicitTitle = request.title?.trim() || null;
    const promptTitle = resolveFirstAgentPromptTitle(request.firstAgentContext);
    const backgroundIntent = await this.workspaceBackgroundIntent(
      request.background,
      request.callerAgentId,
    );
    const workspace = await this.workspaceProvisioning.createWorkspaceForManagedDirectory({
      workspaceId,
      title: explicitTitle ?? promptTitle,
      metadata: request.metadata,
      expectsInitialAgent: Boolean(request.firstAgentContext),
      ...backgroundIntent,
      caller: this.currentCaller(request.callerAgentId),
    });
    if (!workspace.background) {
      this.workspaceObservation.touchWorkspace(workspace.workspaceId);
    }
    const descriptor = await this.describeWorkspaceRecord(workspace);
    await this.emitCreatedWorkspaceUpdate(
      descriptor,
      request.firstAgentContext ? "running" : undefined,
    );
    await this.workspaceObservation.reconcileNow();
    void this.workspaceGitService
      .getSnapshot(workspace.cwd, { force: true, includeForge: true, reason: "open_project" })
      .catch((error) => {
        this.sessionLogger.warn(
          { err: error, cwd: workspace.cwd },
          "Background snapshot refresh failed after workspace.create",
        );
      });
    if (request.firstAgentContext) {
      const firstAgentContext = request.firstAgentContext;
      this.workspaceAutoName.scheduleForDirectory(
        {
          workspaceId: workspace.workspaceId,
          cwd: workspace.cwd,
          firstAgentContext,
        },
        {
          currentSelection: this.getFocusedOrFallbackAgentSelectionForCwd(
            workspace.cwd,
            request.agent?.config,
          ),
        },
      );
    }
    return descriptor;
  }

  private async handleWorkspaceCreateLocal(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.source.kind !== "directory") {
      throw new Error("Unexpected workspace source");
    }

    const source = request.source;
    const cwd = expandTilde(source.path);
    const explicitTitle = request.title?.trim() || null;
    const promptTitle = resolveFirstAgentPromptTitle(request.firstAgentContext);
    const backgroundIntent = await this.workspaceBackgroundIntent(
      request.background,
      request.callerAgentId,
    );
    const workspace = await this.withCheckoutForDirectory(cwd, async () => {
      const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
      if (!directoryExists) {
        throw new SessionRequestError("directory_not_found", `Directory not found: ${cwd}`);
      }
      return this.workspaceProvisioning.createWorkspaceForDirectory(
        cwd,
        explicitTitle ?? promptTitle,
        source.projectId,
        {
          expectsInitialAgent: Boolean(request.firstAgentContext),
          workspaceId,
          metadata: request.metadata,
          ...backgroundIntent,
          caller: this.currentCaller(request.callerAgentId),
        },
      );
    });
    if (!workspace.background) {
      this.workspaceObservation.touchWorkspace(workspace.workspaceId);
    }
    const descriptor = await this.describeWorkspaceRecord(workspace);
    await this.emitCreatedWorkspaceUpdate(
      descriptor,
      request.firstAgentContext ? "running" : undefined,
    );
    await this.workspaceObservation.reconcileNow();
    void this.workspaceGitService
      .getSnapshot(workspace.cwd, { force: true, includeForge: true, reason: "open_project" })
      .catch((error) => {
        this.sessionLogger.warn(
          { err: error, cwd: workspace.cwd },
          "Background snapshot refresh failed after workspace.create",
        );
      });
    if (request.firstAgentContext) {
      const firstAgentContext = request.firstAgentContext;
      this.workspaceAutoName.scheduleForDirectory(
        {
          workspaceId: workspace.workspaceId,
          cwd: workspace.cwd,
          firstAgentContext,
        },
        {
          currentSelection: this.getFocusedOrFallbackAgentSelectionForCwd(
            workspace.cwd,
            request.agent?.config,
          ),
        },
      );
    }
    return descriptor;
  }

  private async handleWorkspaceCreateWorktree(
    request: Extract<SessionInboundMessage, { type: "workspace.create.request" }>,
    workspaceId?: string,
  ): Promise<WorkspaceDescriptorPayload> {
    if (request.source.kind !== "worktree") {
      throw new Error("Unexpected workspace source");
    }

    const source = request.source;

    if (!source.cwd && !source.projectId) {
      throw new SessionRequestError(
        "source_required",
        "cwd or projectId is required for a worktree-backed workspace",
      );
    }

    const sourceCwd = await resolveWorktreeSourceCwd(source, this.projectRegistry);

    const result = await this.createPaseoWorktreeWorkflow({
      cwd: sourceCwd,
      workspaceId,
      projectId: source.projectId,
      worktreeSlug: source.worktreeSlug,
      action: source.action,
      refName: source.refName,
      baseBranch: source.baseBranch,
      branchName: source.branchName,
      checkoutSource: source.checkoutSource,
      githubPrNumber: source.githubPrNumber,
      firstAgentContext: request.firstAgentContext,
      firstAgentSelection: request.agent?.config,
      title: request.title,
      metadata: request.metadata,
      ...(await this.workspaceBackgroundIntent(request.background, request.callerAgentId)),
      caller: this.currentCaller(request.callerAgentId),
    });

    const descriptor = await this.describeCreatedWorktreeWorkspace(result);
    await this.emitCreatedWorkspaceUpdate(
      descriptor,
      request.firstAgentContext ? "running" : undefined,
    );
    return descriptor;
  }

  private async handleOpenProjectRequest(
    request: Extract<SessionInboundMessage, { type: "open_project_request" }>,
  ): Promise<void> {
    const requestedCwd = request.cwd;
    const cwd = expandTilde(requestedCwd);

    if (
      !this.supports(CLIENT_CAPS.projectlessWorkspaces) &&
      resolveManagedWorkspaceScope(cwd, this.paseoHome)
    ) {
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: "Opening a projectless workspace requires a newer client",
        },
      });
      return;
    }

    try {
      const opened = await this.withCheckoutForDirectory(cwd, async () => {
        const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
        if (!directoryExists) {
          return null;
        }
        const projectsBefore = new Map<string, PersistedProjectRecord>();
        for (const project of await this.projectRegistry.list()) {
          projectsBefore.set(project.projectId, project);
        }
        const workspacesBefore = new Map<string, PersistedWorkspaceRecord>();
        for (const workspaceRecord of await this.workspaceRegistry.listActive()) {
          workspacesBefore.set(workspaceRecord.workspaceId, workspaceRecord);
        }
        const workspace = await this.workspaceProvisioning.findOrCreateWorkspaceForDirectory(cwd);
        return { workspace, projectsBefore, workspacesBefore };
      });
      if (!opened) {
        this.sessionLogger.info(
          { requestedCwd, resolvedCwd: cwd, reason: "directory_not_found" },
          "Open project rejected",
        );
        this.emit({
          type: "open_project_response",
          payload: {
            requestId: request.requestId,
            workspace: null,
            error: `Directory not found: ${cwd}`,
            errorCode: "directory_not_found",
          },
        });
        return;
      }
      const { workspace, projectsBefore, workspacesBefore } = opened;
      const project = workspace.projectId
        ? await this.projectRegistry.get(workspace.projectId)
        : null;
      this.workspaceObservation.touchWorkspace(workspace.workspaceId);
      const descriptor = await this.describeWorkspaceRecord(workspace);
      await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
      await this.workspaceObservation.reconcileNow();
      this.sessionLogger.info(
        {
          requestedCwd,
          resolvedCwd: cwd,
          workspaceCwd: workspace.cwd,
          workspaceId: workspace.workspaceId,
          workspaceKind: workspace.kind,
          workspaceTransition: describeRegistryTransition(
            workspacesBefore.get(workspace.workspaceId) ?? null,
          ),
          projectId: workspace.projectId,
          projectKind: project?.kind ?? null,
          projectTransition: describeRegistryTransition(
            workspace.projectId ? (projectsBefore.get(workspace.projectId) ?? null) : null,
          ),
        },
        "Project opened",
      );
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: descriptor,
          error: null,
        },
      });
      void this.workspaceGitService
        .getSnapshot(workspace.cwd, {
          force: true,
          includeForge: true,
          reason: "open_project",
        })
        .catch((error) => {
          this.sessionLogger.warn(
            { err: error, cwd: workspace.cwd },
            "Background snapshot refresh failed after open_project",
          );
        });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to open project";
      this.sessionLogger.error({ err: error, cwd }, "Failed to open project");
      this.emit({
        type: "open_project_response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: message,
        },
      });
    }
  }

  private async handleProjectAddRequest(
    request: Extract<SessionInboundMessage, { type: "project.add.request" }>,
  ): Promise<void> {
    const requestedCwd = request.cwd;
    const cwd = expandTilde(requestedCwd);
    const directoryExists = await this.filesystem.isDirectory(cwd).catch(() => false);
    if (!directoryExists) {
      this.sessionLogger.info(
        { requestedCwd, resolvedCwd: cwd, reason: "directory_not_found" },
        "Add project rejected",
      );
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: null,
          error: `Directory not found: ${cwd}`,
          errorCode: "directory_not_found",
        },
      });
      return;
    }

    try {
      const projectsBefore = new Map<string, PersistedProjectRecord>();
      for (const project of await this.projectRegistry.list()) {
        projectsBefore.set(project.projectId, project);
      }
      const project = await this.workspaceProvisioning.findOrCreateProjectForDirectory(cwd);
      this.sessionLogger.info(
        {
          requestedCwd,
          resolvedCwd: cwd,
          projectId: project.projectId,
          projectKind: project.kind,
          projectTransition: describeRegistryTransition(
            projectsBefore.get(project.projectId) ?? null,
          ),
        },
        "Project added",
      );
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: await this.buildProjectDescriptor(project),
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to add project";
      this.sessionLogger.error({ err: error, cwd }, "Failed to add project");
      this.emit({
        type: "project.add.response",
        payload: {
          requestId: request.requestId,
          project: null,
          error: message,
        },
      });
    }
  }

  private async handleProjectCreateDirectoryRequest(
    request: Extract<SessionInboundMessage, { type: "project.create_directory.request" }>,
  ): Promise<void> {
    try {
      const result = await createProjectDirectory(
        { parentPath: request.parentPath, name: request.name },
        {
          registerProject: (directoryPath) =>
            this.workspaceProvisioning.findOrCreateProjectForDirectory(directoryPath),
        },
      );
      this.emit({
        type: "project.create_directory.response",
        payload: {
          requestId: request.requestId,
          directoryPath: result.directoryPath,
          project: await this.buildProjectDescriptor(result.project),
          error: null,
          errorCode: null,
        },
      });
    } catch (error) {
      const requestError =
        error instanceof ProjectDirectoryRequestError
          ? error
          : new ProjectDirectoryRequestError(
              "registration_failed",
              error instanceof Error ? error.message : "Failed to create project directory",
            );
      this.sessionLogger.error(
        {
          err: error,
          parentPath: request.parentPath,
          name: request.name,
          errorCode: requestError.code,
        },
        "Failed to create project directory",
      );
      this.emit({
        type: "project.create_directory.response",
        payload: {
          requestId: request.requestId,
          directoryPath: requestError.directoryPath,
          project: null,
          error: requestError.message,
          errorCode: requestError.code,
        },
      });
    }
  }

  private async handleWorkspaceGithubSearchRepositoriesRequest(
    request: Extract<
      SessionInboundMessage,
      { type: "workspace.github.search_repositories.request" }
    >,
  ): Promise<void> {
    try {
      const searchRepositories = (this.github as Partial<GitHubService>).searchRepositories;
      if (!searchRepositories) {
        throw new Error("GitHub repository search is unavailable");
      }
      const repositories = await searchRepositories.call(this.github, {
        cwd: homedir(),
        query: request.query,
        limit: request.limit,
      });
      this.emit({
        type: "workspace.github.search_repositories.response",
        payload: {
          requestId: request.requestId,
          repositories,
          status: "success",
          available: true,
          error: null,
        },
      });
    } catch (error) {
      const missing = error instanceof GitHubCliMissingError;
      const unauthenticated = error instanceof GitHubAuthenticationError;
      const commandError = error instanceof GitHubCommandError ? error.stderr.trim() : "";
      let message: string;
      if (missing) {
        message = "GitHub CLI (gh) is not installed or not in PATH";
      } else if (unauthenticated) {
        message = "GitHub CLI is not authenticated. Run gh auth login on the host.";
      } else if (commandError) {
        message = commandError;
      } else {
        message = error instanceof Error ? error.message : "GitHub search failed";
      }
      let payload: WorkspaceGithubSearchRepositoriesResponsePayload;
      if (missing) {
        payload = {
          status: "unavailable",
          requestId: request.requestId,
          repositories: [],
          reason: "gh_missing",
          available: false,
          error: message,
        };
      } else if (unauthenticated) {
        payload = {
          status: "unauthenticated",
          requestId: request.requestId,
          repositories: [],
          available: false,
          error: message,
        };
      } else {
        payload = {
          status: "error",
          requestId: request.requestId,
          repositories: [],
          available: true,
          error: message,
        };
      }
      this.sessionLogger.warn({ err: error }, "GitHub repository search failed");
      this.emit({
        type: "workspace.github.search_repositories.response",
        payload,
      });
    }
  }

  private async handleProjectGithubCloneRequest(
    request: Extract<SessionInboundMessage, { type: "project.github.clone.request" }>,
  ): Promise<void> {
    let normalizedRepo = request.repo;
    let checkoutPath: string | null = null;
    try {
      const repo = normalizeCloneRepository({
        repo: request.repo,
        cloneProtocol: request.cloneProtocol,
      });
      normalizedRepo = repo.displayName;
      const targetParent = resolve(expandTilde(request.targetDirectory.trim()));
      checkoutPath = resolve(targetParent, repo.name);
      if (!isPathInsideRoot(targetParent, checkoutPath)) {
        throw new Error("Resolved checkout path must stay inside the target directory");
      }

      await this.filesystem.ensureDirectory(targetParent);
      try {
        await lstat(checkoutPath);
        throw new Error(`Checkout path already exists: ${checkoutPath}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }

      const cloneStagingPath = await mkdtemp(resolve(targetParent, ".paseo-clone-"));
      try {
        await runGitCommand(["clone", repo.cloneUrl, cloneStagingPath], {
          cwd: targetParent,
          timeout: 5 * 60 * 1000,
          maxOutputBytes: 1024 * 1024,
          logger: this.sessionLogger,
        });
        await rename(cloneStagingPath, checkoutPath);
      } catch (error) {
        await rm(cloneStagingPath, { recursive: true, force: true }).catch((cleanupError) => {
          this.sessionLogger.warn(
            { err: cleanupError, cloneStagingPath },
            "Failed to clean up partial GitHub clone",
          );
        });
        throw error;
      }

      const project =
        await this.workspaceProvisioning.findOrCreateProjectForDirectory(checkoutPath);

      this.emit({
        type: "project.github.clone.response",
        payload: {
          requestId: request.requestId,
          repo: repo.displayName,
          checkoutPath,
          project: await this.buildProjectDescriptor(project),
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to clone GitHub repo";
      this.sessionLogger.error(
        { err: error, repo: request.repo, targetDirectory: request.targetDirectory },
        "Failed to clone GitHub project",
      );
      this.emit({
        type: "project.github.clone.response",
        payload: {
          requestId: request.requestId,
          repo: normalizedRepo,
          checkoutPath,
          project: null,
          error: message,
        },
      });
    }
  }

  // Named accessor: the workspace descriptor builder and the git-watch test both read a workspace's
  // scripts snapshot through here; the workspace-scripts module owns the payload assembly.
  private buildWorkspaceScriptPayloadSnapshot(
    workspace: PersistedWorkspaceRecord,
    project: PersistedProjectRecord | null,
  ): Promise<WorkspaceDescriptorPayload["scripts"]> {
    return this.workspaceScripts.buildSnapshot(workspace, project);
  }

  private handleStartWorkspaceScriptRequest(request: StartWorkspaceScriptRequest): Promise<void> {
    return this.workspaceScripts.start(request, this.currentCaller());
  }

  private async handleWorkspaceScriptListRequest(
    request: WorkspaceScriptListRequest,
  ): Promise<void> {
    try {
      const scripts = await this.workspaceScripts.list(request.workspaceId);
      this.emit({
        type: "workspace.script.list.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scripts,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.list.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scripts: [],
          error: error instanceof Error ? error.message : "Failed to list workspace scripts",
        },
      });
    }
  }

  private async handleWorkspaceScriptStartRequest(
    request: WorkspaceScriptStartRequest,
  ): Promise<void> {
    try {
      const script = await this.workspaceScripts.launch({
        workspaceId: request.workspaceId,
        scriptName: request.scriptName,
        caller: this.currentCaller(),
      });
      this.emit({
        type: "workspace.script.start.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.start.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script: null,
          error: error instanceof Error ? error.message : "Failed to start workspace script",
        },
      });
    }
  }

  private async handleWorkspaceScriptStopRequest(
    request: WorkspaceScriptStopRequest,
  ): Promise<void> {
    try {
      const script = await this.workspaceScripts.stop(request);
      this.emit({
        type: "workspace.script.stop.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.stop.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script: null,
          error: error instanceof Error ? error.message : "Failed to stop workspace script",
        },
      });
    }
  }

  private async handleWorkspaceScriptTunnelOpenRequest(
    request: WorkspaceScriptTunnelOpenRequest,
  ): Promise<void> {
    try {
      const script = await this.workspaceScripts.openTunnel(request);
      this.emit({
        type: "workspace.script.tunnel.open.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.tunnel.open.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script: null,
          error: error instanceof Error ? error.message : "Failed to open tunnel",
        },
      });
    }
  }

  private async handleWorkspaceScriptTunnelCloseRequest(
    request: WorkspaceScriptTunnelCloseRequest,
  ): Promise<void> {
    try {
      const script = await this.workspaceScripts.closeTunnel(request);
      this.emit({
        type: "workspace.script.tunnel.close.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "workspace.script.tunnel.close.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          script: null,
          error: error instanceof Error ? error.message : "Failed to stop tunnel",
        },
      });
    }
  }

  // COMPAT(desktopEditorBridge): added in v0.1.88, remove after 2026-12-03 once old clients no longer call daemon editor RPCs.
  private async handleLegacyListAvailableEditorsRequest(
    request: Extract<SessionInboundMessage, { type: "list_available_editors_request" }>,
  ): Promise<void> {
    this.emit({
      type: "list_available_editors_response",
      payload: {
        requestId: request.requestId,
        editors: [],
        error: "Editor opening moved to the desktop app and is no longer supported by the daemon",
      },
    });
  }

  private async handleLegacyOpenInEditorRequest(
    request: Extract<SessionInboundMessage, { type: "open_in_editor_request" }>,
  ): Promise<void> {
    this.emit({
      type: "open_in_editor_response",
      payload: {
        requestId: request.requestId,
        error: "Editor opening moved to the desktop app and is no longer supported by the daemon",
      },
    });
  }

  private async handleCreatePaseoWorktreeRequest(
    request: Extract<SessionInboundMessage, { type: "create_paseo_worktree_request" }>,
  ): Promise<void> {
    return handleCreateWorktreeRequest(
      {
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        describeWorkspaceRecord: (result) => this.describeCreatedWorktreeWorkspace(result),
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        createPaseoWorktreeWorkflow: (input) => this.createPaseoWorktreeWorkflow(input),
      },
      request,
    );
  }

  private async createPaseoWorktreeWorkflow(
    input: CreatePaseoWorktreeInput,
  ): Promise<CreatePaseoWorktreeWorkflowResult> {
    return createWorktreeWorkflow(
      {
        lifecycle: this.commandLifecycle,
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        createPaseoWorktree: (workflowInput) => this.createPaseoWorktree(workflowInput),
        warmWorkspaceGitData: (workspace) => this.warmWorkspaceGitDataForWorkspace(workspace),
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          this.workspaceAutoName.scheduleForWorktree(autoNameInput, {
            currentSelection: this.getFocusedOrFallbackAgentSelectionForCwd(
              autoNameInput.workspace.cwd,
              autoNameInput.firstAgentSelection,
            ),
          }),
        startWorkspaceSetup: (workspaceId, operation) =>
          this.workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (workspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
        emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
          this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) => {
          this.workspaceSetupObservation.cache(workspaceId, snapshot);
        },
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        terminalManager: this.terminalManager,
        scriptRuntimeStore: this.scriptRuntimeStore,
        projectConfigStore: this.projectConfigStore,
        getDaemonTcpPort: this.getDaemonTcpPort,
        getDaemonTcpHost: this.getDaemonTcpHost,
        onScriptsChanged: (workspaceId, workspaceDirectory) => {
          this.workspaceScripts.emitStatusUpdate(workspaceId, workspaceDirectory);
        },
      },
      input,
    );
  }

  private async handleWorkspaceSetupStatusRequest(
    request: Extract<SessionInboundMessage, { type: "workspace_setup_status_request" }>,
  ): Promise<void> {
    return handleWorkspaceSetupStatusRequestMessage(
      {
        emit: (message) => this.emit(message),
        workspaceSetupSnapshots: this.workspaceSetupObservation,
        getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
      },
      request,
    );
  }

  private async handleWorkspaceSetupRunRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.setup.run.request" }>,
  ): Promise<void> {
    return handleWorkspaceSetupRunRequestMessage(
      {
        lifecycle: this.commandLifecycle,
        getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
        clearAutomationBlock: (workspaceId) =>
          this.withWorkspaceCheckout(workspaceId, async (checkoutPath) => {
            const current = await this.workspaceRegistry.get(workspaceId);
            if (!current || current.archivedAt) {
              throw new Error(`Workspace not found: ${workspaceId}`);
            }
            return clearWorkspaceAutomationBlock(this.workspaceRegistry, workspaceId, {
              checkoutPath,
            });
          }),
        startWorkspaceSetup: (workspaceId, operation) =>
          this.workspaceSetupRuntime.start(workspaceId, operation),
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        emitWorkspaceUpdateForWorkspaceId: (workspaceId) =>
          this.emitWorkspaceUpdateForWorkspaceId(workspaceId),
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) =>
          this.workspaceSetupObservation.cache(workspaceId, snapshot),
        emit: (message) => this.emit(message),
        sessionLogger: this.sessionLogger,
        terminalManager: this.terminalManager,
        scriptRuntimeStore: this.scriptRuntimeStore,
        projectConfigStore: this.projectConfigStore,
        getDaemonTcpPort: this.getDaemonTcpPort,
        getDaemonTcpHost: this.getDaemonTcpHost,
        onScriptsChanged: (workspaceId, workspaceDirectory) =>
          this.workspaceScripts.emitStatusUpdate(workspaceId, workspaceDirectory),
      },
      request,
    );
  }

  private buildWorkspaceArchiveDependencies(): ArchiveDependencies {
    return {
      lifecycle: this.commandLifecycle,
      paseoHome: this.paseoHome,
      paseoWorktreesBaseRoot: this.worktreesRoot,
      worktreeManagers: this.pluginRuntime,
      workspaceArchiveOperations: this.workspaceArchiveOperations,
      github: this.github,
      workspaceGitService: this.workspaceGitService,
      projectConfigStore: this.projectConfigStore,
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      findWorkspaceIdForCwd: (cwd) => this.findWorkspaceIdForCwd(cwd),
      getWorkspace: (workspaceId) => this.workspaceRegistry.get(workspaceId),
      listActiveWorkspaces: () => this.listActiveWorkspaceRefs(),
      archiveWorkspaceRecord: (workspaceId, archivedAt, context) =>
        this.archiveWorkspaceRecord(workspaceId, archivedAt, context),
      emitWorkspaceUpdatesForWorkspaceIds: this.publishWorkspaceArchiveUpdates,
      markWorkspaceArchiving: (workspaceIds, archivingAt) =>
        this.markWorkspaceArchiving(workspaceIds, archivingAt),
      clearWorkspaceArchiving: (workspaceIds) => this.clearWorkspaceArchiving(workspaceIds),
      assertWorkspaceAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(this.workspaceRegistry, workspaceId),
      isCheckoutUntrusted: (checkoutPath) =>
        isCheckoutUntrusted(this.workspaceRegistry, checkoutPath),
      killTerminalsForWorkspace: (workspaceId) =>
        this.terminalController.killTerminalsForWorkspace(workspaceId),
      stopWorkspaceSetup: (workspaceId) => this.workspaceSetupRuntime.stop(workspaceId),
      sessionLogger: this.sessionLogger,
    };
  }

  private createWorkspaceArchive(): WorkspaceArchive {
    return this.workspaceArchiveFactory(this.buildWorkspaceArchiveDependencies());
  }

  private async handleWorkspaceArchiveInspectRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.archive.inspect.request" }>,
  ): Promise<void> {
    try {
      const results = await this.createWorkspaceArchive().inspect(request.workspaceIds);
      this.emit({
        type: "workspace.archive.inspect.response",
        payload: {
          requestId: request.requestId,
          results,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessageOr(error, "Failed to inspect workspace archive safety");
      this.sessionLogger.error(
        { err: error, workspaceIds: request.workspaceIds, requestId: request.requestId },
        "Failed to inspect workspace archive safety",
      );
      this.emit({
        type: "workspace.archive.inspect.response",
        payload: {
          requestId: request.requestId,
          results: [],
          error: message,
        },
      });
    }
  }

  private async handleArchiveWorkspaceRequest(
    request: Extract<SessionInboundMessage, { type: "archive_workspace_request" }>,
  ): Promise<void> {
    try {
      // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once client floor >= v0.22.0.
      const skipBuiltInChecks = !this.supports(CLIENT_CAPS.workspaceArchiveWarnings);
      // Claim the archive queue before any await, so an undo sent right behind this request
      // queues after it and cancels it instead of running first.
      const outcome = await this.workspaceArchiveOperations.archive(
        request.workspaceId,
        async (signal) => {
          const existing = await this.workspaceRegistry.get(request.workspaceId);
          if (!existing) {
            throw new Error(`Workspace not found: ${request.workspaceId}`);
          }
          return this.createWorkspaceArchive().archive({
            scope: { kind: "workspace", workspaceId: existing.workspaceId },
            force: request.force,
            requestId: request.requestId,
            signal,
            skipBuiltInChecks,
            caller: this.currentCaller(),
          });
        },
        request.force,
      );

      if (outcome.kind === "canceled") {
        this.emit({
          type: "archive_workspace_response",
          payload: {
            requestId: request.requestId,
            workspaceId: request.workspaceId,
            archivedAt: null,
            error: "Workspace archive was undone",
            canceled: true,
          },
        });
        return;
      }

      if (outcome.kind === "blocked") {
        this.emit({
          type: "archive_workspace_response",
          payload: {
            requestId: request.requestId,
            workspaceId: request.workspaceId,
            archivedAt: null,
            error: formatArchiveWarningsSummary(outcome.warnings),
            warnings: outcome.warnings,
          },
        });
        return;
      }

      const archivedWorkspace = await this.workspaceRegistry.get(request.workspaceId);
      const archivedAt = archivedWorkspace?.archivedAt ?? new Date().toISOString();
      this.emit({
        type: "archive_workspace_response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          archivedAt,
          error: null,
          removedDirectory: outcome.result.removedDirectory,
          directoryLeftBehind: outcome.result.directoryLeftBehind,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to archive workspace";
      this.sessionLogger.error(
        { err: error, workspaceId: request.workspaceId },
        "Failed to archive workspace",
      );
      this.emit({
        type: "archive_workspace_response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          archivedAt: null,
          error: message,
        },
      });
    }
  }

  private async handleWorkspaceArchiveUndoRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.archive.undo.request" }>,
  ): Promise<void> {
    try {
      await this.workspaceArchiveOperations.undo(request.workspaceId, (input) =>
        this.withWorkspaceCheckout(request.workspaceId, () =>
          this.restoreArchivedWorkspaceAndAgents(request.workspaceId, input),
        ),
      );
      this.emit({
        type: "workspace.archive.undo.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: true,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.warn(
        { err: error, workspaceId: request.workspaceId, requestId: request.requestId },
        "session: workspace.archive.undo.request rejected",
      );
      this.emit({
        type: "workspace.archive.undo.response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          accepted: false,
          error: getErrorMessageOr(error, "Failed to undo the workspace archive"),
        },
      });
    }
  }

  // Runs on the archive lane after any in-flight archive has stopped, so the record reflects how
  // far it got: still active when it was canceled early, archived (directory kept or removed)
  // otherwise.
  private async restoreArchivedWorkspaceAndAgents(
    workspaceId: string,
    input: WorkspaceArchiveUndoInput,
  ): Promise<void> {
    const workspace = await this.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${workspaceId}`);
    }
    if (workspace.archivedAt) {
      await this.workspaceRecovery.restore(workspaceId);
    } else if (input.archivedAt) {
      await this.workspaceProvisioning.ensureWorkspaceRecordUnarchived(workspace, input.archivedAt);
    }
    await this.publishRecoveredWorkspace(workspaceId);
  }

  private async handleWorkspaceClearAttentionRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.clear_attention.request" }>,
  ): Promise<void> {
    const { requestId, workspaceId } = request;
    const requestedWorkspaceIds = Array.isArray(workspaceId) ? workspaceId : [workspaceId];
    let agents: AgentSnapshotPayload[];
    try {
      agents = await this.listAgentPayloads({
        workspaceIds: requestedWorkspaceIds,
        includeBackground: true,
      });
    } catch (error) {
      const message = getErrorMessage(error);
      const results = requestedWorkspaceIds.map((requestedWorkspaceId) => ({
        workspaceId: requestedWorkspaceId,
        clearedAgentIds: [],
        success: false,
        error: message,
      }));
      this.emit({
        type: "workspace.clear_attention.response",
        payload: {
          requestId,
          workspaceId,
          clearedAgentIds: [],
          results,
          success: false,
          error: message,
        },
      });
      return;
    }
    const results: Array<{
      workspaceId: string;
      clearedAgentIds: string[];
      success: boolean;
      error: string | null;
    }> = [];

    for (const requestedWorkspaceId of requestedWorkspaceIds) {
      const clearedAgentIds: string[] = [];
      try {
        const workspace = await this.workspaceRegistry.get(requestedWorkspaceId);
        if (!workspace || workspace.archivedAt) {
          throw new Error(`Workspace not found: ${requestedWorkspaceId}`);
        }

        // Clearing attention is scoped to the workspace that OWNS the agent, by
        // workspaceId — never by comparing cwd strings. A sibling workspace
        // sharing the same directory keeps its own agents' attention.
        const clearableAgentIds = agents
          .filter((agent) => !agent.archivedAt)
          .filter((agent) => agent.workspaceId === workspace.workspaceId)
          .filter((agent) => agent.requiresAttention === true)
          .filter((agent) => (agent.pendingPermissions?.length ?? 0) === 0)
          .filter((agent) => agent.attentionReason !== "permission")
          .map((agent) => agent.id);

        for (const agentId of clearableAgentIds) {
          const liveAgent = this.agentManager.getAgent(agentId);
          if (liveAgent) {
            await this.agentManager.clearAgentAttention(agentId);
            clearedAgentIds.push(agentId);
            continue;
          }

          const record = await this.agentStorage.get(agentId);
          if (
            !record ||
            record.internal ||
            record.archivedAt ||
            record.requiresAttention !== true
          ) {
            continue;
          }
          await this.agentManager.clearAgentAttention(agentId);
          clearedAgentIds.push(agentId);
        }
        await this.clearWorkspaceTerminalAttention(workspace.workspaceId);

        await this.emitWorkspaceUpdateForWorkspaceId(workspace.workspaceId);
        results.push({
          workspaceId: requestedWorkspaceId,
          clearedAgentIds,
          success: true,
          error: null,
        });
      } catch (error) {
        const message = getErrorMessage(error);
        this.sessionLogger.error(
          { err: error, workspaceId: requestedWorkspaceId },
          "Failed to clear workspace attention",
        );
        results.push({
          workspaceId: requestedWorkspaceId,
          clearedAgentIds,
          success: false,
          error: message,
        });
      }
    }

    const clearedAgentIds = results.flatMap((result) => result.clearedAgentIds);
    const failedResults = results.filter((result) => !result.success);
    this.emit({
      type: "workspace.clear_attention.response",
      payload: {
        requestId,
        workspaceId,
        clearedAgentIds,
        results,
        success: failedResults.length === 0,
        error:
          failedResults.length === 0
            ? null
            : failedResults
                .map((result) => result.error)
                .filter((error) => error !== null)
                .join("; "),
      },
    });
  }

  private async handleWorkspaceMarkUnreadRequest(
    request: Extract<SessionInboundMessage, { type: "workspace.mark_unread.request" }>,
  ): Promise<void> {
    const { requestId, workspaceId } = request;
    let markedAgentId: string | null = null;
    try {
      const workspace = await this.workspaceRegistry.get(workspaceId);
      if (!workspace || workspace.archivedAt) {
        throw new Error(`Workspace not found: ${workspaceId}`);
      }

      const agents = (
        await this.listAgentPayloads({
          workspaceIds: [workspaceId],
          includeBackground: true,
          includeAncestors: true,
        })
      ).filter((agent) => this.isProviderVisibleToClient(agent.provider));
      const agentsById = new Map(agents.map((agent) => [agent.id, agent] as const));
      const candidates = agents
        .filter((agent) => !agent.archivedAt && !agent.background)
        .filter((agent) => agent.workspaceId === workspace.workspaceId)
        .filter((agent) => resolveWorkspaceRootAgent(agent, agentsById)?.id === agent.id)
        .filter(
          (agent) =>
            agent.status === "idle" || agent.status === "closed" || agent.status === "error",
        )
        .filter((agent) => agent.requiresAttention !== true)
        .filter((agent) => (agent.pendingPermissions?.length ?? 0) === 0)
        .sort(
          (left, right) =>
            right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
        );
      const candidate = candidates[0];
      if (!candidate) {
        throw new Error(`Workspace has no read agent to mark unread: ${workspaceId}`);
      }

      await this.agentManager.markAgentUnread(candidate.id);
      markedAgentId = candidate.id;
      this.emit({
        type: "workspace.mark_unread.response",
        payload: {
          requestId,
          workspaceId,
          markedAgentId,
          success: true,
          error: null,
        },
      });
    } catch (error) {
      const message = getErrorMessage(error);
      this.sessionLogger.error({ err: error, workspaceId }, "Failed to mark workspace unread");
      this.emit({
        type: "workspace.mark_unread.response",
        payload: {
          requestId,
          workspaceId,
          markedAgentId,
          success: false,
          error: message,
        },
      });
    }
  }

  private async handleFetchAgent(agentIdOrIdentifier: string, requestId: string): Promise<void> {
    // An unknown agent is a null agent, not an error. Errors are for empty or ambiguous identifiers.
    const resolved = await this.resolveAgentIdentifier(agentIdOrIdentifier);
    if (!resolved.ok) {
      this.emit({
        type: "fetch_agent_response",
        payload: {
          requestId,
          agent: null,
          project: null,
          error: resolved.notFound ? null : resolved.error,
        },
      });
      return;
    }

    const agent = await this.getAgentPayloadById(resolved.agentId);
    const workspace = agent?.workspaceId
      ? (this.workspaceRegistry.peekSync?.(agent.workspaceId) ??
        (await this.workspaceRegistry.get(agent.workspaceId)))
      : null;
    if (
      !agent ||
      (workspace?.projectId === null && !this.supports(CLIENT_CAPS.projectlessWorkspaces))
    ) {
      this.emit({
        type: "fetch_agent_response",
        payload: { requestId, agent: null, project: null, error: null },
      });
      return;
    }

    const project = agent.workspaceId
      ? await this.buildProjectPlacementForWorkspaceId(agent.workspaceId)
      : null;
    this.emit({
      type: "fetch_agent_response",
      payload: { requestId, agent, project, error: null },
    });
  }

  private async handleFetchAgentTimelineRequest(
    msg: Extract<SessionInboundMessage, { type: "fetch_agent_timeline_request" }>,
    source?: object,
  ): Promise<void> {
    const direction: AgentTimelineFetchDirection = msg.direction ?? (msg.cursor ? "after" : "tail");
    const projection = "projected" as const;
    const cursor = msg.cursor ? this.readWireCursor(msg.cursor, source) : undefined;

    try {
      const historySource = await this.resolveAgentHistorySource(msg.agentId);
      const historyProvider =
        historySource.kind === "live"
          ? historySource.agent.provider
          : historySource.record.provider;

      const fetchedControlTimeline = await this.agentManager.fetchTimeline(msg.agentId, {
        direction,
        cursor,
        limit: msg.limit,
        wholeTurns: msg.wholeTurns,
        mergeWindow: msg.mergeWindow,
      });
      const record =
        historySource.kind === "stored"
          ? historySource.record
          : await this.agentStorage.get(msg.agentId);
      const agentPayload = this.projectTimelineAgent({
        agentId: msg.agentId,
        source: historySource,
        record,
      });
      const selectedTimeline = {
        timeline: fetchedControlTimeline,
        entries: fetchedControlTimeline.rows,
        startSeq: fetchedControlTimeline.startSeq,
        endSeq: fetchedControlTimeline.endSeq,
        hasOlder: fetchedControlTimeline.hasOlder,
        hasNewer: fetchedControlTimeline.hasNewer,
      };
      const epoch = this.wireEpoch(
        fetchedControlTimeline.epoch,
        fetchedControlTimeline.retirementCount,
        source,
      );
      const startCursor =
        selectedTimeline.startSeq !== null ? { epoch, seq: selectedTimeline.startSeq } : null;
      const endCursor =
        selectedTimeline.endSeq !== null ? { epoch, seq: selectedTimeline.endSeq } : null;
      const entries = selectedTimeline.entries.filter((entry) =>
        this.supportsTimelineItem(entry.item, source),
      );

      const response: SessionOutboundMessage = {
        type: "fetch_agent_timeline_response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          agent: agentPayload,
          direction,
          projection,
          epoch,
          reset: fetchedControlTimeline.reset,
          staleCursor: fetchedControlTimeline.staleCursor,
          gap: fetchedControlTimeline.gap,
          window: selectedTimeline.timeline.window,
          startCursor,
          endCursor,
          hasOlder: selectedTimeline.hasOlder,
          hasNewer: selectedTimeline.hasNewer,
          ...(msg.mergeWindow === true ? { mergeWindow: true } : {}),
          ...(this.appliesRewinds(source)
            ? { retirements: fetchedControlTimeline.retirements }
            : {}),
          activeSegmentStartSeq: fetchedControlTimeline.activeSegmentStartSeq,
          entries: entries.map((entry) => {
            const payloadEntry = {
              // A row keeps the provider that wrote it; older rows have none.
              provider: entry.provider ?? historyProvider,
              item: entry.item,
              timestamp: entry.timestamp,
              seqStart: entry.seqStart,
              seqEnd: entry.seqEnd,
              sourceSeqRanges: entry.sourceSeqRanges,
              turnMetrics: entry.turnMetrics,
              turnId: undefined as string | undefined,
              collapsed: (
                source
                  ? this.supportsForSource(CLIENT_CAPS.reasoningMergeEnum, source)
                  : this.supports(CLIENT_CAPS.reasoningMergeEnum)
              )
                ? entry.collapsed
                : entry.collapsed.filter((value) => value !== "reasoning_merge"),
            };
            payloadEntry.turnId = entry.turnId;
            return payloadEntry;
          }),
          error: null,
        },
      };
      if (source && this.onMessageToSource) {
        try {
          const authorized = this.delivery.authorizeReply(response, source);
          if (authorized) await this.onMessageToSource(source, authorized);
        } catch (error) {
          if (error instanceof Error && error.message === "Logical message too large") throw error;
          return;
        }
      } else {
        this.emit(response);
      }
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId: msg.agentId },
        "Failed to handle fetch_agent_timeline_request",
      );
      this.emitForSource(
        {
          type: "fetch_agent_timeline_response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            agent: null,
            direction,
            projection,
            epoch: "",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 0, maxSeq: 0, nextSeq: 0 },
            startCursor: null,
            endCursor: null,
            hasOlder: false,
            hasNewer: false,
            ...(msg.mergeWindow === true ? { mergeWindow: true } : {}),
            entries: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleAgentTimelineAppendRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.append.request" }>,
  ): Promise<void> {
    const pluginId = this.pluginId ?? parsePluginClientId(this.clientId);
    if (!pluginId) throw new Error("Only plugin sessions can append plugin timeline items");
    assertPluginTimelineKind(msg.item.kind);
    assertPluginTimelineDataSize(msg.item.data);
    const { seq, epoch, retirementCount } = await this.agentManager.appendTimelineItem(
      msg.agentId,
      { ...msg.item, pluginId },
    );
    this.emit({
      type: "agent.timeline.append.response",
      payload: { requestId: msg.requestId, seq, epoch: this.wireEpoch(epoch, retirementCount) },
    });
  }

  private async handleAgentTimelineSearchRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.search.request" }>,
    source?: object,
  ): Promise<void> {
    try {
      await this.loadAgentHistoryPayload(msg.agentId);
      const result = await this.agentManager.searchTimeline(msg.agentId, {
        query: msg.query,
        cursor: msg.cursor,
      });
      const epoch = this.wireEpoch(result.epoch, result.retirementCount, source);
      this.emitForSource(
        {
          type: "agent.timeline.search.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch,
            locations: result.locations,
            nextCursor: result.nextCursor,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.timeline.search.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch: "",
            locations: [],
            nextCursor: null,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleAgentTimelineListPromptsRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.timeline.list_prompts.request" }>,
    source?: object,
  ): Promise<void> {
    try {
      await this.loadAgentHistoryPayload(msg.agentId);
      const { head, rows } = await this.agentManager.getTimelinePrompts(msg.agentId);
      const index = buildTimelinePromptIndex(
        this.wireEpoch(head.epoch, head.retirementCount, source),
        rows,
      );
      this.emitForSource(
        {
          type: "agent.timeline.list_prompts.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            ...index,
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId: msg.agentId },
        "Failed to handle agent.timeline.list_prompts.request",
      );
      this.emitForSource(
        {
          type: "agent.timeline.list_prompts.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            epoch: "",
            prompts: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  /**
   * Provider children are part of their parent's history: a stored parent, archived or not, is
   * read without resuming its provider.
   */
  private async loadProviderSubagentParent(parentAgentId: string): Promise<void> {
    const source = await loadAgentHistory(parentAgentId, {
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      logger: this.sessionLogger,
      purpose: "history",
    });
    if (source.kind === "stored" && source.record.internal) {
      throw new Error(`Unknown agent '${parentAgentId}'`);
    }
  }

  private async handleProviderSubagentListRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider_subagents.list.request" }>,
  ): Promise<void> {
    try {
      await this.loadProviderSubagentParent(msg.parentAgentId);
      this.emit({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: msg.requestId,
          parentAgentId: msg.parentAgentId,
          subagents: await this.agentManager.listProviderSubagents(msg.parentAgentId, {
            includeArchived: msg.includeArchived === true,
          }),
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: msg.requestId,
          parentAgentId: msg.parentAgentId,
          subagents: [],
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleProviderSubagentArchiveRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider_subagents.archive.request" }>,
  ): Promise<void> {
    try {
      await this.loadProviderSubagentParent(msg.parentAgentId);
      const { archived, skippedIds } = await this.agentManager.archiveProviderSubagents(
        msg.parentAgentId,
        {
          ...(msg.subagentIds !== undefined ? { subagentIds: msg.subagentIds } : {}),
          ...(msg.parentSubagentId !== undefined ? { parentSubagentId: msg.parentSubagentId } : {}),
        },
      );
      this.emit({
        type: "agent.provider_subagents.archive.response",
        payload: {
          requestId: msg.requestId,
          parentAgentId: msg.parentAgentId,
          archived,
          skippedIds,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "agent.provider_subagents.archive.response",
        payload: {
          requestId: msg.requestId,
          parentAgentId: msg.parentAgentId,
          archived: [],
          skippedIds: [],
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleAgentBackgroundWorkStopRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.background_work.stop.request" }>,
  ): Promise<void> {
    let error: string | null = null;
    try {
      const target = await this.resolveVisibleAgent(msg.agentId);
      if ("error" in target) throw new Error(target.error);
      await this.agentManager.stopAgentBackgroundWork({
        agentId: msg.agentId,
        itemId: msg.itemId,
        stopToken: msg.stopToken,
        canManageAutomation: this.authorization.allowsPermission("automation.manage"),
      });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    this.emit({
      type: "agent.background_work.stop.response",
      payload: {
        requestId: msg.requestId,
        agentId: msg.agentId,
        itemId: msg.itemId,
        error,
      },
    });
  }

  private async handleAgentBackgroundWorkListRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.background_work.list.request" }>,
  ): Promise<void> {
    try {
      this.emit({
        type: "agent.background_work.list.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          items: await this.readAgentBackgroundWork(msg.agentId),
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "agent.background_work.list.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          items: [],
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private resolveAgentQueue(options: SessionOptions): AgentQueueBackend {
    if (options.agentQueue) return options.agentQueue;
    return createAgentQueueBackend({
      agentMessages: this.agentMessages,
      onError: (error, { agentId }) =>
        this.sessionLogger.error({ err: error, agentId }, "Failed to emit agent queue update"),
    });
  }

  private handleAgentQueueSyncRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.queue.sync.request" }>,
    source?: object,
  ): Promise<void> {
    return handleSyncRequest({
      resource: AgentQueueCollection,
      backend: this.agentQueue,
      delivery: this.delivery,
      emitForSource: (message, target) => this.emitForSource(message, target),
      request: msg,
      sourceSocket: source,
      authorize: async ({ agentId }) => {
        const target = await this.resolveVisibleAgent(agentId);
        if ("error" in target) throw new SyncRefusedError("not_found", target.error);
      },
      allow: ({ agentId }) =>
        !this.authorization.hasScope() || this.scopeResolver.allowsAgentIdSync(agentId),
    });
  }

  private handleArchivedWorkspaceHeadSyncRequest(
    msg: Extract<SessionInboundMessage, { type: "workspace.archive.sync.request" }>,
    source?: object,
  ): Promise<void> {
    const showsProjectless = source
      ? this.supportsForSource(CLIENT_CAPS.projectlessWorkspaces, source)
      : this.supports(CLIENT_CAPS.projectlessWorkspaces);
    const allowsArchived = (item: { workspaceId: string; projectId: string | null }): boolean =>
      this.scopeResolver.allowsArchivedWorkspace(item);
    const projectDelta = <
      TDelta extends {
        upserts: Array<{ seq: number; value: { workspaceId: string; projectId: string | null } }>;
        removals: Array<{ id: string; seq: number }>;
        meta?: unknown;
      },
    >(
      delta: TDelta,
    ): TDelta => ({
      ...delta,
      upserts: delta.upserts.filter((entry) => allowsArchived(entry.value)),
      removals: delta.removals.filter(
        (entry) => !this.authorization.hasScope() || this.scopeResolver.allowsWorkspaceId(entry.id),
      ),
    });
    return handleSyncRequest({
      resource: ArchivedWorkspaceHead,
      // A client that cannot show a projectless workspace reads a head that never holds one.
      backend: showsProjectless
        ? this.archiveHeads.workspaces
        : this.archiveHeads.workspacesWithProject,
      delivery: this.delivery,
      emitForSource: (message, target) => this.emitForSource(message, target),
      request: msg,
      sourceSocket: source,
      authorize: () => {},
      projectResponse: (result) => {
        if (!this.authorization.hasScope()) return result;
        if (result.mode === "snapshot") {
          return {
            ...result,
            snapshot: {
              ...result.snapshot,
              items: result.snapshot.items.filter((entry) => allowsArchived(entry.value)),
            },
          };
        }
        return { ...result, delta: projectDelta(result.delta) };
      },
      projectLive: (delta) => {
        if (!this.authorization.hasScope()) return delta;
        const filtered = projectDelta(delta);
        if (
          filtered.upserts.length === 0 &&
          filtered.removals.length === 0 &&
          filtered.meta === undefined
        ) {
          return null;
        }
        return filtered;
      },
    });
  }

  private handleArchivedAgentHeadSyncRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.archive.sync.request" }>,
    source?: object,
  ): Promise<void> {
    return handleSyncRequest({
      resource: ArchivedAgentHead,
      backend: this.archiveHeads.agents,
      delivery: this.delivery,
      emitForSource: (message, target) => this.emitForSource(message, target),
      request: msg,
      sourceSocket: source,
      authorize: async ({ workspaceId }) => {
        if (!(await this.workspaceRegistry.get(workspaceId))) {
          throw new SyncRefusedError("not_found", "Workspace not found");
        }
      },
      allow: ({ workspaceId }) =>
        !this.authorization.hasScope() || this.scopeResolver.allowsWorkspaceId(workspaceId),
    });
  }

  private handleLiveHeartbeatsSyncRequest(
    msg: Extract<SessionInboundMessage, { type: "heartbeat.live.sync.request" }>,
    source?: object,
  ): Promise<void> {
    const visibleTargets = new Map<string, ScopedLocationTarget>();
    const trackTarget = (schedule: ScheduleSummary): ScopedLocationTarget | undefined => {
      if (schedule.target.type !== "agent") return undefined;
      return this.scopeResolver.getAgentSync(schedule.target.agentId);
    };
    const seedVisibleTargets = (items: ReadonlyArray<{ value: ScheduleSummary }>): void => {
      visibleTargets.clear();
      for (const entry of items) {
        const location = trackTarget(entry.value);
        if (location) visibleTargets.set(entry.value.id, location);
      }
    };
    const recordVisible = (schedule: ScheduleSummary): boolean => {
      const location = trackTarget(schedule);
      if (!location || !this.scopeResolver.allowsLocationSync(location)) {
        visibleTargets.delete(schedule.id);
        return false;
      }
      visibleTargets.set(schedule.id, location);
      return true;
    };
    const allowsRemoval = (scheduleId: string): boolean => {
      const location = visibleTargets.get(scheduleId);
      visibleTargets.delete(scheduleId);
      return location !== undefined && this.scopeResolver.allowsLocationSync(location);
    };
    const projectDelta = (
      delta: SyncCollectionDelta<ScheduleSummary, null>,
    ): SyncCollectionDelta<ScheduleSummary, null> => {
      if (!this.authorization.hasScope()) {
        for (const entry of delta.upserts) {
          const location = trackTarget(entry.value);
          if (location) visibleTargets.set(entry.value.id, location);
          else visibleTargets.delete(entry.value.id);
        }
        for (const entry of delta.removals) {
          visibleTargets.delete(entry.id);
        }
        return delta;
      }
      const upserts = delta.upserts.filter((entry) => recordVisible(entry.value));
      const removals = delta.removals.filter((entry) => allowsRemoval(entry.id));
      return { ...delta, upserts, removals };
    };
    // Scoped sessions always sync from a small filtered snapshot so cursor catch-up never drops
    // removals for deleted agents or leaks foreign tombstones, and visibleTargets starts accurate.
    const request = this.authorization.hasScope() ? { ...msg, sync: undefined } : msg;
    return handleSyncRequest({
      resource: LiveHeartbeatCollection,
      backend: this.liveHeartbeats,
      delivery: this.delivery,
      emitForSource: (message, target) => this.emitForSource(message, target),
      request,
      sourceSocket: source,
      authorize: async () => {
        if (!this.authorization.allowsPermission("automation.manage")) {
          throw new SyncRefusedError(
            "forbidden",
            "Session is not authorized for heartbeat.live.sync.request",
          );
        }
        // Unrestricted cursor-resume subscriptions only receive changes since their cursor; seed
        // unchanged live items so a later applyScope narrowing still recognizes their removals.
        if (request.subscribe && request.sync && !this.authorization.hasScope()) {
          const current = await this.liveHeartbeats.read({});
          if (current.mode === "snapshot") {
            seedVisibleTargets(current.snapshot.items);
          }
        }
      },
      allow: () => this.authorization.allowsPermission("automation.manage"),
      projectResponse: (result) => {
        if (result.mode === "snapshot") {
          if (!this.authorization.hasScope()) {
            seedVisibleTargets(result.snapshot.items);
            return result;
          }
          visibleTargets.clear();
          const items = result.snapshot.items.filter((entry) => recordVisible(entry.value));
          return { ...result, snapshot: { ...result.snapshot, items } };
        }
        return { ...result, delta: projectDelta(result.delta) };
      },
      projectLive: (delta) => {
        const projected = projectDelta(delta);
        if (
          this.authorization.hasScope() &&
          projected.upserts.length === 0 &&
          projected.removals.length === 0 &&
          projected.meta === undefined
        ) {
          return null;
        }
        return projected;
      },
    });
  }

  private async handleAgentQueueWithdrawRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.queue.withdraw.request" }>,
  ): Promise<void> {
    try {
      const target = await this.resolveVisibleAgent(msg.agentId);
      if ("error" in target) throw new Error(target.error);
      const result = await this.agentMessages.withdraw(msg.agentId, msg.messageId);
      if (result.status === "withdrawn") await this.agentQueue.flush({ agentId: msg.agentId });
      this.emit({
        type: "agent.queue.withdraw.response",
        payload:
          result.status === "withdrawn"
            ? {
                requestId: msg.requestId,
                agentId: msg.agentId,
                messageId: msg.messageId,
                withdrawn: true,
                item: toQueuedAgentMessagePayload(result.item),
                reason: null,
                error: null,
              }
            : {
                requestId: msg.requestId,
                agentId: msg.agentId,
                messageId: msg.messageId,
                withdrawn: false,
                item: null,
                reason: result.status,
                error: null,
              },
      });
    } catch (error) {
      this.emit({
        type: "agent.queue.withdraw.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          messageId: msg.messageId,
          withdrawn: false,
          item: null,
          reason: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async handleAgentQueuePromoteRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.queue.promote.request" }>,
  ): Promise<void> {
    try {
      const target = await this.resolveVisibleAgent(msg.agentId);
      if ("error" in target) throw new Error(target.error);
      const outcome = await this.agentMessages.promote(
        msg.agentId,
        msg.messageId,
        msg.activeTurnBehavior,
      );
      if (outcome.status === "promoted") {
        const dispatchedIds = [...(await outcome.dispatched)];
        await this.agentQueue.flush({ agentId: msg.agentId });
        this.emit({
          type: "agent.queue.promote.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            messageId: msg.messageId,
            promoted: true,
            dispatchedIds,
            reason: null,
            error: null,
          },
        });
        return;
      }
      this.emit({
        type: "agent.queue.promote.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          messageId: msg.messageId,
          promoted: false,
          reason: outcome.status,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "agent.queue.promote.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          messageId: msg.messageId,
          promoted: false,
          reason: null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async readAgentBackgroundWork(agentId: string): Promise<AgentBackgroundWorkItem[]> {
    const target = await this.resolveVisibleAgent(agentId);
    if ("error" in target) throw new Error(target.error);
    if (!this.agentManager.getAgentBackgroundWorkSummary(agentId)) {
      throw new Error("Background work inventory is unavailable");
    }
    return this.projectBackgroundWorkItems(this.agentManager.listAgentBackgroundWork(agentId));
  }

  private async resolveVisibleAgent(
    agentId: string,
  ): Promise<{ agent: ManagedAgent | null; record: StoredAgentRecord | null } | { error: string }> {
    const record = await this.agentStorage.get(agentId);
    const agent = this.agentManager.getAgent(agentId);
    if ((!agent && !record) || agent?.internal || record?.internal) {
      return { error: `Unknown agent '${agentId}'` };
    }
    if (record?.archivedAt) {
      return { error: `Agent is archived: ${agentId}` };
    }
    return { agent, record };
  }

  private async handleProviderSubagentTimelineRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider_subagents.timeline.get.request" }>,
    source?: object,
  ): Promise<void> {
    const direction: AgentTimelineFetchDirection = msg.direction ?? (msg.cursor ? "after" : "tail");
    try {
      await this.loadProviderSubagentParent(msg.parentAgentId);
      const descriptor = await this.agentManager.getProviderSubagent(
        msg.parentAgentId,
        msg.subagentId,
      );
      if (!descriptor) {
        throw new Error("Provider subagent not found");
      }
      // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove after 2027-03-14.
      const supportsProjection = source
        ? this.supportsForSource(CLIENT_CAPS.projectedSubagentTimeline, source)
        : this.supports(CLIENT_CAPS.projectedSubagentTimeline);
      const timeline = await this.agentManager.fetchProviderSubagentTimeline(
        msg.parentAgentId,
        msg.subagentId,
        {
          direction,
          cursor: msg.cursor,
          limit: msg.limit ?? (direction === "after" ? 0 : 200),
        },
      );
      const rows = timeline.rows.filter((row) => this.supportsTimelineItem(row.item, source));
      this.emitForSource(
        {
          type: "agent.provider_subagents.timeline.get.response",
          payload: {
            requestId: msg.requestId,
            parentAgentId: msg.parentAgentId,
            subagentId: msg.subagentId,
            provider: descriptor.provider,
            direction,
            epoch: timeline.epoch,
            projection: "projected",
            startCursor:
              timeline.startSeq === null ? null : { epoch: timeline.epoch, seq: timeline.startSeq },
            endCursor:
              timeline.endSeq === null ? null : { epoch: timeline.epoch, seq: timeline.endSeq },
            reset: timeline.reset,
            staleCursor: timeline.staleCursor,
            gap: timeline.gap,
            window: timeline.window,
            hasOlder: supportsProjection && timeline.hasOlder,
            hasNewer: supportsProjection && timeline.hasNewer,
            descriptor,
            rows: supportsProjection
              ? rows.map((row) => ({
                  item: row.item,
                  timestamp: row.timestamp,
                  seq: row.seqEnd,
                  seqStart: row.seqStart,
                  seqEnd: row.seqEnd,
                  sourceSeqRanges: row.sourceSeqRanges,
                }))
              : [
                  {
                    seq: timeline.window.maxSeq,
                    timestamp: new Date().toISOString(),
                    item: {
                      type: "assistant_message",
                      text: "Please upgrade the Paseo app to view this subagent conversation.",
                    },
                  },
                ],
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      this.emitForSource(
        {
          type: "agent.provider_subagents.timeline.get.response",
          payload: {
            requestId: msg.requestId,
            parentAgentId: msg.parentAgentId,
            subagentId: msg.subagentId,
            provider: null,
            direction,
            epoch: "",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 0, maxSeq: 0, nextSeq: 0 },
            hasOlder: false,
            hasNewer: false,
            descriptor: null,
            rows: [],
            error: error instanceof Error ? error.message : String(error),
          },
        },
        source,
      );
    }
  }

  private async handleAgentForkContextRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.fork_context.request" }>,
  ): Promise<void> {
    try {
      const agentPayload = await this.loadAgentHistoryPayload(msg.agentId);
      const head = msg.boundaryCursor
        ? await this.agentManager.describeTimeline(msg.agentId)
        : null;
      const forkContext = await buildAgentForkContextAttachment({
        walkBack: (options) => this.agentManager.walkTimelineBack(msg.agentId, options),
        cursorBoundary:
          msg.boundaryCursor && head
            ? {
                timelineEpoch: this.wireEpoch(head.epoch, head.retirementCount),
                head,
                cursor: msg.boundaryCursor,
              }
            : null,
        boundaryMessageId: msg.boundaryMessageId,
        agentTitle: agentPayload.title,
        cwd: agentPayload.cwd,
      });

      this.emit({
        type: "agent.fork_context.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          attachment: forkContext.attachment,
          itemCount: forkContext.itemCount,
          boundaryCursor: forkContext.boundaryCursor,
          boundaryMessageId: forkContext.boundaryMessageId,
          error: null,
        },
      });
    } catch (error) {
      this.sessionLogger.error(
        { err: error, agentId: msg.agentId },
        "Failed to handle agent.fork_context.request",
      );
      this.emit({
        type: "agent.fork_context.response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          attachment: null,
          itemCount: 0,
          boundaryCursor: msg.boundaryCursor ?? null,
          boundaryMessageId: msg.boundaryMessageId ?? null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async describeAgentForMessagePolicy(agentId: string) {
    const agent = this.agentManager.getAgent(agentId);
    if (agent) {
      return {
        id: agentId,
        workspaceId: agent.workspaceId ?? null,
        provider: agent.provider,
        cwd: agent.cwd,
        title: agent.config.title ?? null,
      };
    }
    const stored = await this.agentStorage.get(agentId);
    return {
      id: agentId,
      workspaceId: stored?.workspaceId ?? null,
      provider: stored?.provider ?? "unknown",
      cwd: stored?.cwd ?? "",
      title: stored?.title ?? null,
    };
  }

  private async enforceInitialPromptPolicy(
    msg: CreateAgentRequestMessage,
    agentId: string | undefined,
    trimmedPrompt: string | undefined,
    requestedCwd: string,
  ): Promise<void> {
    if (!hasInitialCreationPrompt(msg)) return;
    await this.enforceAgentMessagePolicy({
      agentId: agentId ?? "",
      agent: {
        id: agentId ?? "",
        workspaceId: msg.workspaceId ?? null,
        provider: msg.config.provider,
        cwd: requestedCwd,
        title: msg.config.title ?? null,
      },
      text: trimmedPrompt ?? "",
      source: msg.callerAgentId ? "agent" : "user",
      caller: this.currentCaller(msg.callerAgentId),
    });
  }

  private async enforceAgentMessagePolicy(input: {
    agentId: string;
    agent?: {
      id: string;
      workspaceId: string | null;
      provider: string;
      cwd: string;
      title: string | null;
    };
    text: string;
    source: "user" | "agent" | "queue";
    activeTurnBehavior?: string;
    messageId?: string;
    caller?: DaemonCaller;
  }): Promise<void> {
    if (!this.pluginRuntime?.checkAgentMessageBefore) {
      return;
    }
    const agent = input.agent ?? (await this.describeAgentForMessagePolicy(input.agentId));
    const combined = await this.pluginRuntime.checkAgentMessageBefore(
      {
        agent,
        text: input.text,
        source: input.source,
        ...(input.activeTurnBehavior !== undefined
          ? { activeTurnBehavior: input.activeTurnBehavior }
          : {}),
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      },
      input.caller,
    );
    if (!combined.allowed) {
      throw new AccessPolicyError(combined.message);
    }
  }

  private async prepareAgentMessage(
    agentId: string,
    text: string,
    caller?: DaemonCaller,
  ): Promise<void> {
    await ensureAgentLoaded(agentId, {
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      logger: this.sessionLogger,
      ...(caller ? { caller } : {}),
    });
    const stored = await this.agentStorage.get(agentId);
    if (stored && !stored.title && !stored.lastUserMessageAt) {
      const { provisionalTitle } = resolveCreateAgentTitles({ initialPrompt: text });
      if (provisionalTitle) await this.agentManager.setTitle(agentId, provisionalTitle);
    }
  }

  /** An agent sender's message steers by default (or queues if its provider cannot steer). */
  private agentSenderBehavior(
    requested: AgentActiveTurnBehavior | undefined,
  ): AgentMessageBehavior {
    // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove after 2027-05-22 once client
    // floor >= v0.17.2. Older CLIs and connected hosts send steer for every default agent send,
    // meaning wait for the turn to end, so only their interrupt stays an interrupt.
    if (!this.supports(CLIENT_CAPS.agentActiveTurnBehaviors))
      return requested === "interrupt" ? "interrupt" : "queue";
    return requested ?? "steer";
  }

  private async handleAgentProviderSwitchRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.provider.switch.request" }>,
    source?: object,
  ): Promise<void> {
    const resolved = await this.resolveAgentIdentifier(msg.agentId);
    if (!resolved.ok) {
      this.emitForSource(
        {
          type: "agent.provider.switch.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            accepted: false,
            error: resolved.error,
          },
        },
        source,
      );
      return;
    }

    const agentId = resolved.agentId;
    try {
      const { prompt, uploadedImages, clientUploadedImages, attachments } =
        await resolveAgentPrompt({
          paseoHome: this.paseoHome,
          text: msg.text,
          images: msg.images,
          attachments: msg.attachments,
          logger: this.sessionLogger,
        });
      const providerSwitch: QueuedProviderSwitch = {
        provider: msg.provider,
        model: msg.model,
        modeId: msg.modeId,
        thinkingOptionId: msg.thinkingOptionId,
        providerOptions: msg.providerOptions,
      };
      const request = {
        kind: "provider_switch",
        provider: msg.provider,
        model: msg.model ?? null,
        modeId: msg.modeId ?? null,
        thinkingOptionId: msg.thinkingOptionId ?? null,
        providerOptions: msg.providerOptions ?? null,
        prompt,
        ...(clientUploadedImages.length > 0 ? { uploadedImages: clientUploadedImages } : {}),
      };
      if (msg.activeTurnBehavior === "queue") {
        await this.queueProviderSwitch(agentId, msg, providerSwitch, request, attachments);
        await this.agentQueue.flush({ agentId });
        const queuedAgent = await this.getAgentPayloadById(agentId);
        this.emitForSource(
          {
            type: "agent.provider.switch.response",
            payload: {
              requestId: msg.requestId,
              agentId,
              accepted: true,
              deliveryStatus: "queued",
              messageId: msg.messageId,
              ...(queuedAgent ? { agent: queuedAgent } : {}),
              error: null,
            },
          },
          source,
        );
        return;
      }
      let switchQueued = false;
      const identity = this.promptIdentity(this.accessSession?.promptAuthor());
      const send = async (beforeDispatch: () => Promise<void>): Promise<"queued" | void> => {
        await this.enforceAgentMessagePolicy({
          agentId,
          text: msg.text,
          source: "user",
          activeTurnBehavior: msg.activeTurnBehavior,
          messageId: msg.messageId,
          caller: identity?.caller,
        });
        // The switch takes its place in the agent's message order, so a message sent while the
        // target opens runs after it, on the target.
        const switched = await this.agentMessages.sendDirect(
          {
            recipientId: agentId,
            prompt,
            text: msg.text,
            attachments,
            uploadedImages,
            identity,
            messageId: msg.messageId,
            sessionMode: providerSwitch.modeId ?? undefined,
            providerSwitch,
            fingerprint: fingerprintRequest(request),
          },
          (joined) =>
            startProviderSwitchTurn({
              agentManager: this.agentManager,
              logger: this.sessionLogger,
              agentId,
              providerSwitch,
              prompt: joined.prompt,
              uploadedImages: joined.uploadedImages,
              authorsByMessageId: joined.authorsByMessageId,
              caller: identity?.caller,
              messageId: msg.messageId,
              beforeDispatch,
            }),
        );
        if (switched.disposition === "queued") {
          switchQueued = true;
          void switched.receipt.dispatched.catch((error) => {
            if (error instanceof Error && error.name === "AbortError") return;
            this.handleAgentRunError(agentId, error, "Failed to dispatch queued provider switch");
          });
          await this.agentQueue.flush({ agentId });
          return "queued";
        }
        if (switched.disposition === "dispatched") {
          return;
        }
        const stored = await this.agentStorage.get(agentId);
        if (stored && !stored.title && !stored.lastUserMessageAt) {
          const { provisionalTitle } = resolveCreateAgentTitles({ initialPrompt: msg.text });
          if (provisionalTitle) await this.agentManager.setTitle(agentId, provisionalTitle);
        }
        if (switched.disposition === "turn_started") {
          try {
            await waitForAgentRunStartWithTimeout(
              this.agentManager,
              agentId,
              switched.started,
              this.delivery.requestSignal,
            );
          } catch (startError) {
            const liveAgent = this.agentManager.getAgent(agentId) ?? switched.agent;
            throw new AgentProviderSwitchStartError(liveAgent, startError);
          }
        }
      };

      await this.messageReceipts.send({ agentId, messageId: msg.messageId, request, send });

      const agentPayload = await this.getAgentPayloadById(agentId);
      this.emitForSource(
        {
          type: "agent.provider.switch.response",
          payload: {
            requestId: msg.requestId,
            agentId,
            accepted: true,
            ...(switchQueued
              ? {
                  deliveryStatus: "queued" as const,
                  messageId: msg.messageId,
                }
              : {}),
            ...(agentPayload ? { agent: agentPayload } : {}),
            error: null,
          },
        },
        source,
      );
    } catch (error) {
      if (this.delivery.requestSignal.aborted) return;
      if (error instanceof AgentProviderSwitchStartError) {
        this.handleAgentRunError(
          agentId,
          error.cause ?? error,
          "Failed to start turn after provider switch",
        );
        const agentPayload =
          (await this.getAgentPayloadById(agentId)) ?? toAgentPayload(error.agent);
        this.emitForSource(
          {
            type: "agent.provider.switch.response",
            payload: {
              requestId: msg.requestId,
              agentId,
              accepted: false,
              agent: agentPayload,
              error: errorToFriendlyMessage(error),
            },
          },
          source,
        );
        return;
      }
      this.emitForSource(
        {
          type: "agent.provider.switch.response",
          payload: {
            requestId: msg.requestId,
            agentId,
            accepted: false,
            error: errorToFriendlyMessage(error),
          },
        },
        source,
      );
    }
  }

  /** Save a switch in the agent's message queue, to run once the running turn ends. */
  private async queueProviderSwitch(
    agentId: string,
    msg: Extract<SessionInboundMessage, { type: "agent.provider.switch.request" }>,
    providerSwitch: QueuedProviderSwitch,
    request: Record<string, unknown>,
    attachments: AgentAttachment[],
  ): Promise<void> {
    const identity = this.promptIdentity(this.accessSession?.promptAuthor());
    const sender = toQueuedSenderFromIdentity(identity);
    await this.messageReceipts.accept({
      agentId,
      messageId: msg.messageId,
      request,
      admit: async () => {
        await this.enforceAgentMessagePolicy({
          agentId,
          text: msg.text,
          source: "queue",
          activeTurnBehavior: "queue",
          messageId: msg.messageId,
          caller: identity?.caller,
        });
        await this.prepareAgentMessage(agentId, msg.text, identity?.caller);
        const receipt = await this.agentMessages.enqueue({
          recipientId: agentId,
          messageId: msg.messageId,
          fingerprint: fingerprintRequest(request),
          text: msg.text,
          attachments,
          ...(sender ? { author: sender } : {}),
          providerSwitch,
          activeTurnBehavior: "queue",
          clearPendingPermissions: false,
        });
        void receipt.dispatched.catch((error) => {
          if (error instanceof Error && error.name === "AbortError") return;
          this.handleAgentRunError(agentId, error, "Failed to dispatch queued provider switch");
        });
      },
    });
  }

  private async handleSendAgentMessageRequest(
    msg: Extract<SessionInboundMessage, { type: "send_agent_message_request" }>,
  ): Promise<void> {
    const resolved = await this.resolveAgentIdentifier(msg.agentId);
    if (!resolved.ok) {
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          accepted: false,
          error: resolved.error,
        },
      });
      return;
    }

    try {
      const agentId = resolved.agentId;
      // An empty id names nothing, the same as no id.
      const messageId = msg.messageId || undefined;

      const { prompt, uploadedImages, clientUploadedImages, attachments } =
        await resolveAgentPrompt({
          paseoHome: this.paseoHome,
          text: msg.text,
          images: msg.images,
          attachments: msg.attachments,
          logger: this.sessionLogger,
        });
      this.sessionLogger.trace(
        {
          agentId,
          messageId,
          activeTurnBehavior: msg.activeTurnBehavior,
          textPrefix: msg.text.slice(0, 80),
        },
        "agent.session.send_agent_message",
      );
      const requested = msg.activeTurnBehavior;
      const request = {
        prompt,
        ...(clientUploadedImages.length > 0 ? { uploadedImages: clientUploadedImages } : {}),
        sourceAgentId: msg.sourceAgentId,
        sourceAgentServerId: msg.sourceAgentServerId,
        sessionMode: msg.sessionMode,
        activeTurnBehavior: msg.activeTurnBehavior ?? (msg.sourceAgentId ? "steer" : "interrupt"),
      };
      const fingerprint = messageId ? fingerprintRequest(request) : undefined;
      // An agent's message never reads as a person's, and no client names its own author.
      const author = msg.sourceAgentId ? undefined : this.accessSession?.promptAuthor();
      const identity = this.promptIdentity(author, msg.sourceAgentId);
      const sender = toQueuedSenderFromIdentity(identity);
      let messageReceipt: AgentMessageReceipt | undefined;
      const enqueue = async () => {
        await this.enforceAgentMessagePolicy({
          agentId,
          text: msg.text,
          source: msg.sourceAgentId ? "agent" : "queue",
          activeTurnBehavior: msg.sourceAgentId ? this.agentSenderBehavior(requested) : "queue",
          messageId,
          caller: identity?.caller,
        });
        if (!msg.sourceAgentId) await this.prepareAgentMessage(agentId, msg.text, identity?.caller);
        const receipt = await this.agentMessages.enqueue({
          recipientId: agentId,
          messageId,
          fingerprint,
          text: msg.text,
          attachments,
          ...(sender ? { author: sender } : {}),
          ...(msg.sourceAgentId
            ? {
                source: {
                  kind: "agent-message" as const,
                  agentId: msg.sourceAgentId,
                  serverId: msg.sourceAgentServerId,
                  title: !msg.sourceAgentServerId
                    ? await resolveLocalSenderTitle(
                        msg.sourceAgentId,
                        this.agentManager,
                        this.agentStorage,
                      )
                    : undefined,
                },
              }
            : {}),
          activeTurnBehavior: msg.sourceAgentId ? this.agentSenderBehavior(requested) : "queue",
          sessionMode: msg.sessionMode,
          clearPendingPermissions: false,
        });
        messageReceipt = receipt;
        void receipt.dispatched.catch((error) => {
          if (error instanceof Error && error.name === "AbortError") return;
          this.handleAgentRunError(agentId, error, "Failed to dispatch queued agent message");
        });
      };
      const send = async (beforeDispatch: () => Promise<void>): Promise<"queued" | void> => {
        await this.enforceAgentMessagePolicy({
          agentId,
          text: msg.text,
          source: msg.sourceAgentId ? "agent" : "user",
          activeTurnBehavior: requested === "steer" ? "steer" : "interrupt",
          messageId,
          caller: identity?.caller,
        });
        if (!msg.sourceAgentId) await this.prepareAgentMessage(agentId, msg.text, identity?.caller);
        const result = await sendPromptToAgent({
          agentMessages: this.agentMessages,
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          agentId,
          prompt,
          text: msg.text,
          attachments,
          ...(uploadedImages.length > 0 ? { uploadedImages } : {}),
          identity,
          messageId,
          fingerprint,
          activeTurnBehavior: requested === "steer" ? "steer" : "interrupt",
          sessionMode: msg.sessionMode,
          clearPendingPermissions: true,
          beforeDispatch,
          logger: this.sessionLogger,
        });
        if (result.disposition === "queued") {
          messageReceipt = result.receipt;
          void result.receipt.dispatched.catch((error) => {
            if (error instanceof Error && error.name === "AbortError") return;
            this.handleAgentRunError(agentId, error, "Failed to dispatch queued agent message");
          });
          await this.agentQueue.flush({ agentId });
          return "queued";
        }
        if (result.disposition === "dispatched") {
          messageReceipt = result.receipt;
          return;
        }
        if (result.disposition === "turn_started") {
          await waitForAgentRunStartWithTimeout(
            this.agentManager,
            agentId,
            result.started,
            this.delivery.requestSignal,
          );
        }
      };
      if (msg.sourceAgentId || requested === "queue") {
        // The queue owns the message until it is delivered, so a retry is answered at once.
        if (messageId)
          await this.messageReceipts.accept({
            agentId,
            messageId,
            request,
            admit: enqueue,
          });
        else await enqueue();
        await this.agentQueue.flush({ agentId });
      } else if (messageId) {
        await this.messageReceipts.send({ agentId, messageId, request, send });
      } else {
        await send(async () => {});
      }

      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId,
          accepted: true,
          ...(messageReceipt ? projectAgentMessageReceipt(messageReceipt) : {}),
          error: null,
        },
      });
    } catch (error) {
      if (this.delivery.requestSignal.aborted) return;
      this.handleAgentRunError(resolved.agentId, error, "Failed to send agent message");
      this.emit({
        type: "send_agent_message_response",
        payload: {
          requestId: msg.requestId,
          agentId: resolved.agentId,
          accepted: false,
          error: errorToFriendlyMessage(error),
        },
      });
    }
  }

  private async handleWaitForFinish(
    agentIdOrIdentifier: string,
    requestId: string,
    timeoutMs?: number,
  ): Promise<void> {
    const sourceSignal = this.delivery.requestSignal;
    sourceSignal.throwIfAborted();
    const resolved = await this.resolveAgentIdentifier(agentIdOrIdentifier);
    if (!resolved.ok) {
      this.emit({
        type: "wait_for_finish_response",
        payload: {
          requestId,
          status: "error",
          final: null,
          error: resolved.error,
          lastMessage: null,
        },
      });
      return;
    }

    const agentId = resolved.agentId;
    const abortController = new AbortController();
    const hasTimeout = typeof timeoutMs === "number" && timeoutMs > 0;
    const timeoutHandle = hasTimeout
      ? setTimeout(() => {
          abortController.abort("timeout");
        }, timeoutMs)
      : null;

    try {
      const waitSignal = AbortSignal.any([abortController.signal, sourceSignal]);
      await this.agentMessages.waitForDispatch(agentId, waitSignal);
      await this.agentManager.waitForProviderSwitchUnlessAborted(agentId, waitSignal);

      const live = this.agentManager.getAgent(agentId);
      if (!live) {
        const settled = await this.readSettledAgent(agentId);
        if (!settled) {
          this.emit({
            type: "wait_for_finish_response",
            payload: {
              requestId,
              status: "error",
              final: null,
              error: `Agent not found: ${agentId}`,
              lastMessage: null,
            },
          });
          return;
        }
        const { record, lastMessage } = settled;
        const final = this.buildStoredAgentPayload(record);
        let status: "permission" | "error" | "idle";
        if (record.attentionReason === "permission") {
          status = "permission";
        } else if (record.lastStatus === "error") {
          status = "error";
        } else {
          status = "idle";
        }
        const error = resolveWaitForFinishError({ status, final });
        this.emit({
          type: "wait_for_finish_response",
          payload: { requestId, status, final, error, lastMessage },
        });
        return;
      }

      let result = await this.agentManager.waitForAgentEvent(agentId, {
        signal: AbortSignal.any([abortController.signal, sourceSignal]),
        waitForActive: true,
      });
      let final = await this.getAgentPayloadById(agentId);
      if (!final) {
        throw new Error(`Agent ${agentId} disappeared while waiting`);
      }

      let status: "permission" | "error" | "idle";
      if (result.permission) {
        status = "permission";
      } else if (result.status === "error") {
        status = "error";
      } else {
        status = "idle";
      }
      const error = resolveWaitForFinishError({ status, final });

      this.emit({
        type: "wait_for_finish_response",
        payload: { requestId, status, final, error, lastMessage: result.lastMessage },
      });
    } catch (error) {
      if (sourceSignal.aborted) return;
      const isAbort =
        error instanceof Error &&
        (error.name === "AbortError" || error.message.toLowerCase().includes("aborted"));
      if (!isAbort) {
        const message = errorToFriendlyMessage(error);
        this.sessionLogger.error({ err: error, agentId }, "wait_for_finish_request failed");
        const final = await this.getAgentPayloadById(agentId);
        this.emit({
          type: "wait_for_finish_response",
          payload: {
            requestId,
            status: "error",
            final,
            error: message,
            lastMessage: null,
          },
        });
        return;
      }

      const final = await this.getAgentPayloadById(agentId);
      if (!final) {
        throw new Error(`Agent ${agentId} disappeared while waiting`, { cause: error });
      }
      this.emit({
        type: "wait_for_finish_response",
        payload: { requestId, status: "timeout", final, error: null, lastMessage: null },
      });
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  /**
   * Emit a message to the client
   */
  // COMPAT(explicitEventSubscriptions): added in v0.8.0, remove legacy broadcasts after 2027-03-08.
  private wantsEvent(event: SessionEventSubscription, source?: object): boolean {
    // COMPAT(workspaceSetupObservation): added in v0.12.0, remove global setup delivery after 2027-04-19 once client floor >= v0.12.0.
    if (
      event === "workspace_setup_progress" &&
      source &&
      this.supportsForSource(CLIENT_CAPS.workspaceSetupObservation, source)
    )
      return false;
    for (const subscription of this.eventSubscriptions.values()) {
      if (
        (!source || subscription.owner.source === source) &&
        subscription.events.has(event) &&
        !(
          event === "workspace_setup_progress" &&
          this.supportsForSource(CLIENT_CAPS.workspaceSetupObservation, subscription.owner.source)
        )
      )
        return true;
    }
    if (!source && this.clientSources.size > 0) {
      return [...this.clientSources.keys()].some((candidate) => this.wantsEvent(event, candidate));
    }
    if (source && this.delivery.isModern(source)) return false;
    if (!source && !this.delivery.hasLegacySources()) return false;
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
    const capabilities = source
      ? (this.clientSources.get(source)?.capabilities ?? this.clientCapabilities)
      : this.clientCapabilities;
    return legacyWantsEvent(event, capabilities);
  }

  private emitEventToOwner(
    subscription: { owner: OwnedSubscription; notifications: boolean },
    message: SessionOutboundMessage,
    notified: Set<object>,
  ): void {
    if (
      message.type !== "agent_attention_required" &&
      message.type !== "terminal_attention_required" &&
      message.type !== "plugin.notification"
    ) {
      subscription.owner.emit(message);
      return;
    }
    const shouldNotify =
      message.payload.shouldNotify &&
      subscription.notifications &&
      !notified.has(subscription.owner.source);
    if (message.type === "agent_attention_required") {
      subscription.owner.emit({ ...message, payload: { ...message.payload, shouldNotify } });
    } else if (message.type === "terminal_attention_required") {
      subscription.owner.emit({ ...message, payload: { ...message.payload, shouldNotify } });
    } else {
      subscription.owner.emit({ ...message, payload: { ...message.payload, shouldNotify } });
    }
    if (shouldNotify) notified.add(subscription.owner.source);
  }

  private hasAnyLegacyProjectlessSource(): boolean {
    if (this.clientSources.size === 0) {
      return !this.supports(CLIENT_CAPS.projectlessWorkspaces);
    }
    for (const source of this.clientSources.keys()) {
      if (!this.supportsForSource(CLIENT_CAPS.projectlessWorkspaces, source)) {
        return true;
      }
    }
    return false;
  }

  private resolveAgentWorkspaceProjectlessState(agentId: string): boolean | "unknown" {
    const agent = this.agentManager.getAgent(agentId);
    const workspaceId = agent?.workspaceId;
    if (!workspaceId) return "unknown";
    const peeked = this.workspaceRegistry.peekSync?.(workspaceId);
    return peeked === undefined ? "unknown" : peeked !== null && peeked.projectId === null;
  }

  private async resolveAgentWorkspaceProjectless(agentId: string): Promise<boolean> {
    const workspaceId =
      this.agentManager.getAgent(agentId)?.workspaceId ??
      (await this.agentStorage.get(agentId).catch(() => null))?.workspaceId;
    if (!workspaceId) return false;
    const workspace =
      this.workspaceRegistry.peekSync?.(workspaceId) ??
      (await this.workspaceRegistry.get(workspaceId).catch(() => null));
    return workspace !== null && workspace.projectId === null;
  }

  private async emitSubscribedEventAfterLookup(
    agentId: string,
    message: SessionOutboundMessage,
    onlySource?: object,
  ): Promise<void> {
    const projectless = await this.resolveAgentWorkspaceProjectless(agentId);
    if (!this.isCleanedUp) {
      this.emitSubscribedEvent(message, onlySource, projectless);
    }
  }

  private shouldDeliverSubscribedEventToSource(
    event: SessionEventSubscription,
    source: object,
    isProjectlessAgent: boolean,
  ): boolean {
    if (isProjectlessAgent && !this.supportsForSource(CLIENT_CAPS.projectlessWorkspaces, source)) {
      return false;
    }
    return (
      event !== "workspace_setup_progress" ||
      !this.supportsForSource(CLIENT_CAPS.workspaceSetupObservation, source)
    );
  }

  private deliverSubscribedEventToLegacySources(
    event: SessionEventSubscription,
    message: SessionOutboundMessage,
    deliveredCount: number,
    delivered: ReadonlySet<object>,
    isProjectlessAgent: boolean,
    onlySource?: object,
  ): void {
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
    if (this.onMessageToSource && this.clientSources.size > 0) {
      for (const source of this.clientSources.keys()) {
        if (
          (onlySource && source !== onlySource) ||
          delivered.has(source) ||
          this.delivery.isModern(source) ||
          !this.shouldDeliverSubscribedEventToSource(event, source, isProjectlessAgent) ||
          !this.wantsEvent(event, source)
        )
          continue;
        const projected = this.projectOutboundForSource(message, source);
        if (projected) this.onMessageToSource(source, projected);
      }
      return;
    }
    if (
      deliveredCount === 0 &&
      !(isProjectlessAgent && !this.supports(CLIENT_CAPS.projectlessWorkspaces)) &&
      this.wantsEvent(event)
    ) {
      const projected = this.projectOutboundForSource(message);
      if (projected) this.onMessage(projected);
    }
  }

  private emitSubscribedEvent(
    message: SessionOutboundMessage,
    onlySource?: object,
    resolvedAgentProjectless?: boolean,
  ): boolean {
    const event = sessionEventCategory(message);
    if (!event) return false;
    if (!this.authorization.allowsOutbound(message)) return true;

    let isProjectlessAgent = resolvedAgentProjectless ?? false;
    const agentId = resolvedAgentProjectless === undefined ? subscribedAgentId(message) : null;
    if (agentId) {
      const state = this.resolveAgentWorkspaceProjectlessState(agentId);
      if (state === "unknown" && this.hasAnyLegacyProjectlessSource()) {
        void this.emitSubscribedEventAfterLookup(agentId, message, onlySource);
        return true;
      }
      isProjectlessAgent = state === true;
    }

    const delivered = new Set<object>();
    const notified = new Set<object>();
    for (const subscription of this.eventSubscriptions.values()) {
      if (
        !subscription.events.has(event) ||
        (onlySource && subscription.owner.source !== onlySource) ||
        !this.shouldDeliverSubscribedEventToSource(
          event,
          subscription.owner.source,
          isProjectlessAgent,
        )
      )
        continue;
      this.emitEventToOwner(subscription, message, notified);
      delivered.add(subscription.owner.source);
    }
    this.deliverSubscribedEventToLegacySources(
      event,
      message,
      delivered.size,
      delivered,
      isProjectlessAgent,
      onlySource,
    );
    return true;
  }

  private emit(msg: SessionOutboundMessage): void {
    if (!this.authorization.allowsOutbound(msg)) return;
    if (msg.type === "workspace_setup_progress") {
      const { workspaceId, subscriptionId: _subscriptionId, ...snapshot } = msg.payload;
      this.workspaceSetupObservation.publish(workspaceId, snapshot);
      return;
    }
    if (this.delivery.reply(msg)) return;
    if (this.emitSubscribedEvent(msg)) return;
    if (this.authorization.hasScope()) {
      const filtered = filterOutboundScope(msg, this.scopeResolver);
      if (!filtered) return;
      msg = filtered;
    }
    if (msg.type === "workspace_setup_status_response") {
      if (this.clientSources.size > 0 && this.onMessageToSource) {
        if (this.sessionLogger.isLevelEnabled?.("trace")) {
          this.sessionLogger.trace(
            {
              messageType: msg.type,
              payloadBytes: JSON.stringify(msg).length,
            },
            "agent.session.outbound",
          );
        }
        for (const [source] of this.clientSources) {
          this.onMessageToSource(source, this.messageForClient(msg, source));
        }
        return;
      }
    }
    msg = this.messageForClient(msg);
    // JSON.stringify(msg) is only computed when trace is enabled — it runs for
    // every outbound message otherwise, and trace is disabled by default.
    // Optional-chained because test logger stubs don't implement isLevelEnabled.
    if (this.sessionLogger.isLevelEnabled?.("trace")) {
      this.sessionLogger.trace(
        {
          messageType: msg.type,
          payloadBytes: JSON.stringify(msg).length,
        },
        "agent.session.outbound",
      );
    }
    this.onMessage(msg);
  }

  /** Single outbound projection choke point: filters collections, drops out-of-scope events, and adapts client caps. */
  private projectOutboundForSource(
    message: SessionOutboundMessage,
    source?: object,
  ): SessionOutboundMessage | null {
    if (this.authorization.hasScope()) {
      const filtered = filterOutboundScope(message, this.scopeResolver);
      if (!filtered) return null;
      message = filtered;
    }
    return this.messageForClient(message, source);
  }

  /** Adapts one outbound message to what the receiving client's capabilities can read. */
  private messageForClient(
    message: SessionOutboundMessage,
    source?: object,
  ): SessionOutboundMessage {
    const supportsWaiting = source
      ? this.supportsForSource(CLIENT_CAPS.workspaceWaitingStatus, source)
      : this.supports(CLIENT_CAPS.workspaceWaitingStatus);
    const supportsProjectless = source
      ? this.supportsForSource(CLIENT_CAPS.projectlessWorkspaces, source)
      : this.supports(CLIENT_CAPS.projectlessWorkspaces);
    return workspaceProjectlessForClient(
      workspaceStatusForClient(
        this.workspaceSetupMessageForClient(message, source),
        supportsWaiting,
      ),
      supportsProjectless,
    );
  }

  // COMPAT(workspaceSetupBlocked): added in v0.8.0, remove after 2027-03-07 once client floor >= v0.8.0.
  private workspaceSetupMessageForClient(
    message: SessionOutboundMessage,
    source?: object,
  ): SessionOutboundMessage {
    if (
      message.type !== "workspace_setup_progress" &&
      message.type !== "workspace_setup_status_response"
    )
      return message;
    const supportsBlocked = source
      ? this.supportsForSource(CLIENT_CAPS.workspaceSetupBlocked, source)
      : this.supports(CLIENT_CAPS.workspaceSetupBlocked);
    const snapshot =
      message.type === "workspace_setup_progress" ? message.payload : message.payload.snapshot;
    if (supportsBlocked || snapshot?.status !== "blocked") return message;
    const legacySnapshot = {
      ...snapshot,
      status: "failed" as const,
      error:
        "Workspace setup is blocked pending approval of code from a fork pull request. Update Paseo to review and run setup.",
    };
    return message.type === "workspace_setup_progress"
      ? { ...message, payload: { ...message.payload, ...legacySnapshot } }
      : { ...message, payload: { ...message.payload, snapshot: legacySnapshot } };
  }

  private emitBinary(frame: Uint8Array): void {
    if (!this.onBinaryMessage) {
      return;
    }
    try {
      this.onBinaryMessage(frame);
    } catch (error) {
      this.sessionLogger.error({ err: error }, "Failed to emit binary frame");
    }
  }

  private async emitBinaryReply(frame: Uint8Array, source?: object): Promise<void> {
    if (source && this.onBinaryMessageToSource) {
      this.delivery.authorizeBinaryReply(frame, source);
      await this.onBinaryMessageToSource(source, frame);
      return;
    }
    this.emitBinary(frame);
  }

  private observeSourceSend(send: () => void | Promise<void>): Promise<void> {
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(send());
    } catch (error) {
      pending = Promise.reject(error);
    }
    // Legacy producers fire and forget; owned streams await the same failure.
    void pending.catch((error) =>
      this.sessionLogger.warn({ err: error }, "Failed to emit source frame"),
    );
    return pending;
  }

  private emitForSource(msg: SessionOutboundMessage, source?: object): void {
    if (source && this.onMessageToSource) {
      const authorized = this.delivery.authorizeReply(msg, source);
      if (authorized) this.onMessageToSource(source, authorized);
      return;
    }
    this.emit(msg);
  }

  /**
   * Clean up session resources
   */
  public async cleanup(): Promise<void> {
    this.sessionLogger.trace({}, "agent.session.lifecycle.cleanup");
    this.isCleanedUp = true;
    this.unsubscribeSetupObservation();
    await this.delivery.close();

    if (this.unsubscribeAgentEvents) {
      this.unsubscribeAgentEvents();
      this.unsubscribeAgentEvents = null;
    }
    if (this.ownsAgentQueue) {
      this.agentQueue.close();
    }
    if (this.ownsArchiveHeads) {
      this.archiveHeads.close();
    }
    this.unsubscribeProjectMutations?.();
    this.unsubscribeProjectMutations = null;
    this.unsubscribePluginChanges?.();
    this.unsubscribePluginChanges = null;
    this.unsubscribeUsageReports?.();
    this.unsubscribeUsageReports = null;
    this.unsubscribeWorkspaceMutations?.();
    this.unsubscribeWorkspaceMutations = null;
    this.unsubscribeBeforeWorkspacePublish?.();
    this.unsubscribeBeforeWorkspacePublish = null;
    this.agentUpdates.dispose();
    await this.hubExecutionController?.cleanup();
    if (this.unsubscribeTerminalWorkspaceContributionEvents) {
      this.unsubscribeTerminalWorkspaceContributionEvents();
      this.unsubscribeTerminalWorkspaceContributionEvents = null;
    }
    if (this.unsubscribeProjectConfigChanges) {
      this.unsubscribeProjectConfigChanges();
      this.unsubscribeProjectConfigChanges = null;
    }
    this.providerCatalogSession.dispose();

    this.terminalController.dispose();

    this.checkoutSession.cleanup();

    this.workspaceObservation.dispose();
  }
}

interface CloneRepositoryInput {
  name: string;
  displayName: string;
  cloneUrl: string;
}

function normalizeCloneRepository(input: {
  repo: string;
  cloneProtocol?: "https" | "ssh";
}): CloneRepositoryInput {
  const trimmed = input.repo.trim();
  if (!trimmed) {
    throw new Error("Repository is required");
  }

  const remote = parseGitRemoteLocation(trimmed);
  if (remote) {
    const segments = remote.path.split("/").filter(Boolean);
    const name = segments.at(-1);
    // The remote can be any forge, so judge the last path segment as a checkout directory name:
    // GitLab and Gitea mint names GitHub's character class would reject.
    if (!name || !isValidCheckoutDirectoryName(name)) {
      throw new Error("Repository name contains invalid characters");
    }
    return { name, displayName: remote.path, cloneUrl: trimmed };
  }

  const [owner, rawName, ...extra] = trimmed.split("/");
  if (!owner || !rawName || extra.length > 0) {
    throw new Error("Repository must use owner/repo format or a git remote URL");
  }
  const name = rawName.endsWith(".git") ? rawName.slice(0, -4) : rawName;
  if (!isValidGitHubRepoSegment(owner) || !isValidGitHubRepoSegment(name)) {
    throw new Error("Repository contains invalid characters");
  }
  if (!input.cloneProtocol) {
    throw new Error("Clone protocol is required for owner/repo repository names");
  }
  const cloneUrl =
    input.cloneProtocol === "ssh"
      ? `git@github.com:${owner}/${name}.git`
      : `https://github.com/${owner}/${name}.git`;
  return {
    name,
    displayName: `${owner}/${name}`,
    cloneUrl,
  };
}

function isValidGitHubRepoSegment(value: string): boolean {
  return /^[A-Za-z0-9._-]+$/u.test(value);
}

function statusEventCategory(
  status: Extract<SessionOutboundMessage, { type: "status" }>["payload"]["status"],
): SessionEventSubscription | null {
  switch (status) {
    case "server_info":
      return "status.server_info";
    case "daemon_config_changed":
      return "status.daemon_config_changed";
    case "plugin_catalog_changed":
      return "status.plugin_catalog_changed";
    case "plugin_settings_changed":
      return "status.plugin_settings_changed";
    case "usage_report_changed":
      return "status.usage_report_changed";
    default:
      return null;
  }
}

function subscribedAgentId(message: SessionOutboundMessage): string | null {
  switch (message.type) {
    case "agent_attention_required":
    case "agent_permission_request":
    case "agent_permission_resolved":
    case "agent.background_work.update":
      return message.payload.agentId;
    case "agent.provider_subagents.update":
      return message.payload.kind === "upsert"
        ? message.payload.subagent.parentAgentId
        : message.payload.parentAgentId;
    default:
      return null;
  }
}

function sessionEventCategory(message: SessionOutboundMessage): SessionEventSubscription | null {
  switch (message.type) {
    case "project.update":
    case "providers_snapshot_update":
    case "agent_attention_required":
    case "agent_permission_request":
    case "agent_permission_resolved":
    case "checkout_status_update":
    case "script_status_update":
    case "workspace_setup_progress":
    case "agent.provider_subagents.update":
    case "agent.background_work.update":
    case "terminal_attention_required":
    case "plugin.notification":
    case "activity_log":
    case "hub.execution.agent.update":
    case "hub.execution.agent.stream":
      return message.type;
    case "status":
      return statusEventCategory(message.payload.status);
    default:
      return null;
  }
}

// COMPAT(ownedSubscriptions): added in v0.8.0, remove implicit event delivery after 2027-03-09.
function legacyWantsEvent(
  event: SessionEventSubscription,
  capabilities: ReadonlySet<ClientCapability>,
): boolean {
  if (event === "project.update" && !capabilities.has(CLIENT_CAPS.projectUpdates)) return false;
  switch (event) {
    case "project.update":
    case "providers_snapshot_update":
    case "agent_attention_required":
    case "agent_permission_request":
    case "agent_permission_resolved":
      return !capabilities.has(CLIENT_CAPS.explicitEventSubscriptions);
    case "agent.provider_subagents.update":
      return capabilities.has(CLIENT_CAPS.providerSubagents);
    // Old apps parse outbound messages strictly and do not know this type.
    case "agent.background_work.update":
    case "plugin.notification":
    // Older apps poll usage instead; this event only reaches sources that ask for it.
    case "status.usage_report_changed":
      return false;
    default:
      return true;
  }
}

function createHostSession(options: SessionOptions, session: Session): ConnectedHostSession | null {
  if (!options.connectedHosts) return null;
  return new ConnectedHostSession(
    options.connectedHosts,
    session.delivery,
    { sourceId: options.sourceId ?? "owner", manageSources: false },
    () => session.getPermissions(),
    (message) => session.publish(message),
    () => session.isRouted(),
    session.getSessionId(),
    (source) => options.getTransportBufferedAmount?.(source) ?? 0,
  );
}

function createTunnelSession(options: SessionOptions, session: Session): TunnelSession | null {
  if (!options.tunnelManager) return null;
  return new TunnelSession(options.tunnelManager, session.delivery, (message) =>
    session.publish(message),
  );
}

function createMcpServerSession(
  options: SessionOptions,
  session: Session,
): McpServerSession | null {
  if (!options.mcpServer) return null;
  return new McpServerSession(
    options.mcpServer,
    session.delivery,
    (message) => session.publish(message),
    () => session.getPermissions(),
  );
}

function createAccessSession(options: SessionOptions, session: Session): AccessSession | null {
  if (!options.accessService) return null;
  return new AccessSession({
    accessService: options.accessService,
    delivery: session.delivery,
    emit: (message) => session.publish(message),
    caller: () => ({
      ...options.getAccessCallerContext?.(),
      permissions: session.getPermissions(),
    }),
    logger: options.logger,
    onPolicyApplied: options.onAccessPolicyApplied,
    beforePolicyChange: options.beforeAccessPolicyChange,
    beforeInvitationCreate: options.beforeAccessInvitationCreate,
    onSessionEvict: options.onAccessSessionEvict,
    onSessionSetScope: options.onAccessSessionSetScope,
    onAccessDenied: (event) =>
      session.emitAccessDenied({
        operation: event.operation,
        requirement: event.requirement,
        reason: event.reason,
      }),
  });
}

const SCOPE_DENIAL_REQUIREMENT: PluginAccessRequirement = Object.freeze({ kind: "scope" });

function requirementFromPermissionRequirement(
  requirement: PermissionRequirement,
): PluginAccessRequirement {
  if (requirement === null) return { kind: "any_permission", permissions: [] };
  if (typeof requirement === "string")
    return { kind: "any_permission", permissions: [requirement] };
  if (Array.isArray(requirement)) {
    return { kind: "any_permission", permissions: [...requirement] };
  }
  return {
    kind: "all_permissions",
    permissions: [...(requirement as { readonly all: readonly DaemonPermission[] }).all],
  };
}

function hostSource(options: SessionOptions): string {
  return options.sourceId ?? "owner";
}

function assertNoExternalRequiredPluginMutation(
  currentPlugins:
    | Record<string, { source: string; path: string; enabled?: boolean; required?: boolean }>
    | undefined,
  patchedPlugins:
    | Record<string, { source: string; path: string; enabled?: boolean; required?: boolean }>
    | undefined,
): void {
  if (patchedPlugins === undefined) return;
  const previous = currentPlugins ?? {};
  const ids = new Set([...Object.keys(previous), ...Object.keys(patchedPlugins)]);
  for (const pluginId of ids) {
    const before = previous[pluginId];
    const after = patchedPlugins[pluginId];
    const wasRequired = before?.required === true;
    const isRequired = after?.required === true;
    if (wasRequired !== isRequired) {
      throw new Error(
        `Cannot change required flag for plugin "${pluginId}" via daemon config patch; use plugin.set_required instead`,
      );
    }
    if (
      wasRequired &&
      (!after ||
        before?.enabled !== after.enabled ||
        before?.path !== after.path ||
        before?.source !== after.source)
    ) {
      throw new Error(
        `Cannot modify required plugin "${pluginId}" via daemon config patch; use the plugin management commands instead`,
      );
    }
  }
}
