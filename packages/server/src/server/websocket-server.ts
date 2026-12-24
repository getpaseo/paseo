import { LRUCache } from "lru-cache";
import {
  FrameTransport,
  FrameTransportProtocolError,
  type FrameCodec,
} from "@getpaseo/protocol/frame-transport";
import { createNodeDeflateRawCodec } from "@getpaseo/protocol/node-frame-codec";
import { type WorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
  type AgentMessageDelivery,
  type AgentMessageQueueStore,
} from "./agent/agent-messages/index.js";
import { createAgentQueueBackend, type AgentQueueBackend } from "./session/agent-queue-source.js";
import { createArchiveHeads, type ArchiveHeads } from "./archive/index.js";
import {
  agentTakeoverHooks,
  sendPreparedPromptToAgent,
  waitForAgentRunStartWithTimeout,
  waitForQueuedRunStart,
} from "./agent/agent-prompt.js";
import { runQueuedProviderSwitch } from "./agent/provider-switch-turn.js";
import { loadAgentHistory } from "./agent/agent-loading.js";
import { createToolHosts } from "./agent/host-operations/index.js";
import type { PaseoMcpServer } from "./mcp-server/index.js";
import { DaemonLinkEndpoint, VirtualHostSocket } from "./connected-hosts/index.js";
import { ConnectedHosts } from "./connected-hosts/index.js";
import {
  buildConnectedClientsSnapshot,
  createConnectedClientsNotifier,
  sanitizeClientDisplayText,
  type ConnectedClientIdentity,
  type ConnectedClientRecord,
} from "./connected-clients.js";
import type { TunnelManager } from "./tunnels/index.js";
import { stat } from "node:fs/promises";
import {
  createWorkspaceBaseBranchService,
  type WorkspaceBaseBranchService,
} from "./session/workspace-base-branch/service.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  parseHelloRejectedAction,
  type CreationSnapshot,
  type HelloRejectedAction,
  type KnownHelloRejectedReason,
  type WSHelloRejectedMessage,
} from "@getpaseo/protocol/messages";
import {
  authenticateAndResolve,
  intersectOptionalCeilings,
  mergeAdmissionLimits,
  runAccessAdmission,
  sanitizeAccessHeaders,
} from "./plugins/access-policy.js";
import type {
  PluginAccessConnection,
  PluginAccessInvitationRequest,
  PluginAccessPolicyChangeRequest,
  PluginAccessTransport,
} from "@getpaseo/plugin/server";
import type { FileObserver } from "./file-explorer/observer.js";
import type { ProjectConfigStore } from "../utils/paseo-config-file.js";
import { CreationService } from "./creation/index.js";
import type { DaemonDatabase } from "./database/index.js";
import { MessageReceipts } from "./message-receipts/index.js";
import { WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage, Server as HTTPServer } from "http";
import { join } from "path";
import { getCachedHostMachineKind } from "./host-machine-kind.js";
import { getHostName } from "./host-name.js";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type {
  AgentAttentionEvent,
  AgentManager,
  AgentMetricsSnapshot,
} from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type pino from "pino";
import type { ProjectRegistry, WorkspaceRegistry } from "./workspace-registry.js";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import type { ScheduleService } from "./schedule/service.js";
import type { CheckoutDiffManager, CheckoutDiffMetrics } from "./checkout-diff-manager.js";
import {
  toWireDaemonConfig,
  type DaemonConfigStore,
  type MutableDaemonConfig,
} from "./daemon-config-store.js";
import {
  type ServerInfoStatusPayload,
  type ScriptStatusUpdateMessage,
  type SessionOutboundMessage,
  type WSHelloChallengeMessage,
  type WSHelloMessage,
  type WSHelloProofMessage,
  type WSInboundMessage,
  WSInboundMessageSchema,
  type ServerCapabilityState,
  type ServerCapabilities,
  type WSOutboundMessage,
  type WSTunnelHelloMessage,
  wrapSessionMessage,
} from "./messages.js";
import { NetworkTunnelService, type TunnelAdmission } from "./network-tunnel/index.js";
import {
  asUint8Array,
  decodeBinaryFrame,
  HOST_ROUTE_OPCODE,
  PluginFrameOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import { MAX_WEBSOCKET_MESSAGE_BYTES } from "@getpaseo/protocol/websocket-message-limit";
import { WS_CLOSE_DAEMON_AUTH_FAILED } from "@getpaseo/protocol/websocket-close-codes";
import {
  safeParseSkippingUnknownVariants,
  type WirePath,
} from "@getpaseo/protocol/validation/unknown-variants";
import type { HostnamesConfig } from "./hostnames.js";
import { isHostnameAllowed } from "./hostnames.js";
import {
  Session,
  type SessionLifecycleIntent,
  type SessionOptions,
  type SessionRuntimeMetrics,
} from "./session.js";
import type { HubRelationshipManagement } from "./hub/relationship-controller.js";
import { WorkspaceSetupObservation } from "./workspace-setup-observation.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import type { WorkspaceArchiveFactory } from "./workspace-archive/index.js";
import { terminalAttentionTitle, type TerminalAttentionReason } from "./terminal-attention.js";
import { ProjectIconStore } from "../utils/project-custom-icon.js";

function resolveWorkspaceArchiveOperations(
  operations: WorkspaceArchiveOperations | undefined,
): WorkspaceArchiveOperations {
  return operations ?? new WorkspaceArchiveOperations();
}

function resolveProjectIconStore(input: {
  store: ProjectIconStore | undefined;
  paseoHome: string;
  worktreesRoot: string | undefined;
}): ProjectIconStore {
  return (
    input.store ??
    new ProjectIconStore({
      paseoHome: input.paseoHome,
      worktreesRoot: input.worktreesRoot,
    })
  );
}

function resolveAgentMessageQueueStore(
  store: AgentMessageQueueStore | undefined,
): AgentMessageQueueStore {
  return store ?? createMemoryAgentMessageQueueStore();
}
import type { HubExecutionAgents } from "./hub/daemon-executions.js";
import { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { attachMutableProviderConfigOwner } from "./agent/mutable-provider-config-owner.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
  WorkspaceGitServiceMetrics,
} from "./workspace-git-service.js";
import type { GitCommandRuntimeMetricsSnapshot } from "../utils/git-command-runtime-metrics.js";
import { snapshotGitCommandRuntimeMetrics } from "../utils/run-git-command.js";
import { sharedSuspendGapDetector, SuspendGapDetector } from "../utils/suspend-gap-detector.js";
import type {
  PluginAccessAuthMethod,
  PluginAccessSessionCloseReason,
  PluginAccount,
  PluginCallOrigin,
} from "@getpaseo/plugin/server";
import {
  mapAccessChangeToAuditHook,
  resolvePluginActorAccount,
  toPluginAccount,
} from "./plugins/access-audit.js";
import { EMPTY_PLUGIN_ORIGIN, SYSTEM_PLUGIN_ACCOUNT } from "./authorization/index.js";
import type { PluginServerHost } from "@getpaseo/plugin/server";
import type { PluginScopedSessionIdentity } from "./plugins/runtime.js";
import type { PluginRpcCaller } from "./plugins/index.js";
import type { PluginNotificationDelivery } from "./plugins/notifications.js";
import { createPluginClientId, isPluginClientId } from "./plugins/plugin-session-identity.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { deriveProjectSlug } from "./workspace-git-metadata.js";
import {
  createPushNotifications,
  type PushNotifications,
  type PushNotificationSender,
} from "./push/index.js";
import type { ScriptHealthState } from "./script-health-monitor.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type { SpeechReadinessSnapshot, SpeechService } from "./speech/speech-runtime.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "./voice-types.js";
import {
  computeNotificationPlan,
  isPushEligibleAttentionReason,
  type ClientPresenceState,
  type NotificationPlan,
} from "./agent-attention-policy.js";
import {
  buildAgentAttentionNotificationPayload,
  findLatestPermissionRequest,
} from "@getpaseo/protocol/agent-attention-notification";
import { createGitHubService } from "../services/github-service.js";
import type { ForgeService } from "../services/forge-service.js";
import {
  extractHttpBearerToken,
  extractWsBearerProtocol,
  extractWsBearerToken,
  type DaemonAuthConfig,
} from "./auth.js";
import {
  DaemonPasswordStore,
  type DaemonPasswordChangeEvent,
} from "./auth/daemon-password-store.js";
import { isOwnerSocket } from "./owner-ipc.js";
import {
  AccessError,
  isValidEd25519PublicKeyB64,
  type AccessCallerContext,
  type AccessCallerIdentity,
  type AccessChallenge,
  type AccessService,
  type AccessSessionEvictTarget,
  type AccessTransport,
  type ProvenDeviceIdentity,
} from "./access/index.js";
import { resolveSessionAdmission } from "./session-admission-auth.js";
import {
  WebSocketRuntimeMetricsWindow,
  type WebSocketRuntimeCounters,
  type WebSocketRuntimeDiagnosticSnapshot,
} from "./websocket/runtime-metrics.js";
import { getProcessMemoryDiagnostics, getProcessUptimeSeconds } from "./process-diagnostics.js";
import {
  CLIENT_SHUTDOWN_RPC_REASON,
  normalizeClientRestartRpcReason,
} from "./lifecycle-reasons.js";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";

import type { SecurityMode } from "@getpaseo/relay/e2ee";
import type { BrowserToolsBroker } from "./browser-tools/broker.js";
import type { DaemonRuntimeConfig } from "./session/daemon/daemon-session.js";
import { DirectorySyncService } from "./directory-sync/index.js";
import {
  intersectPermissions,
  OWNER_PERMISSIONS,
  toWireSessionScope,
  type DaemonPermission,
  type SessionScope,
  type WireSessionScope,
} from "./authorization/index.js";
import type { WorkspaceLabelService } from "./workspace-labels/index.js";
import {
  APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS,
  ApplicationSocketLease,
  MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
  outboundFrameByteLength,
  physicalSocketHasCapacity,
  sendBoundedPhysicalFrameAndWait,
  sendBoundedPhysicalFrame,
} from "./websocket/physical-socket.js";

const WS_CLOSE_TRY_AGAIN_LATER = 1013;
const WS_CLOSE_INTERNAL_ERROR = 1011;
// Give clients intermediate messages that count as progress during large transfers.
const DIRECT_WEBSOCKET_FRAME_BYTES = 512 * 1024;

export interface ExternalSocketMetadata {
  transport: "relay" | "hub";
  externalSessionKey?: string;
  relayConnectionId?: string;
  /** Negotiated endpoint security for relay-carried sockets. */
  securityMode?: SecurityMode;
  hubDaemonId?: string;
}

export type SessionAuthMethod =
  | "local_credential"
  | "password"
  | "unprotected"
  | "header_bearer"
  | "hub"
  | "plugin"
  | "device_key";

export type WebSocketServerPluginRuntime = NonNullable<SessionOptions["pluginRuntime"]> & {
  needsAdmissionCheck?: () => boolean;
  authenticateAccess?: import("./plugins/index.js").PluginService["authenticateAccess"];
  checkAccessAdmitBefore?: import("./plugins/lifecycle/index.js").PluginLifecycle["checkAccessAdmitBefore"];
  checkAccessPolicyBefore?: import("./plugins/lifecycle/index.js").PluginLifecycle["checkAccessPolicyBefore"];
  checkAccessInvitationBefore?: import("./plugins/lifecycle/index.js").PluginLifecycle["checkAccessInvitationBefore"];
};

export interface SessionAdmission {
  principalId: string;
  accountId?: string;
  accountLabel?: string;
  credentialId?: string | null;
  permissions: readonly DaemonPermission[];
  permissionCeiling?: readonly DaemonPermission[];
  scope?: SessionScope;
  authMethod?: SessionAuthMethod;
  hubExecutionAgents?: HubExecutionAgents;
  provenDevice?: ProvenDeviceIdentity;
  expiresAt?: number;
  sessionMetadata?: Record<string, JsonValue>;
}

interface PendingChallengeState {
  hello: WSHelloMessage;
  challenge: AccessChallenge;
  device: ProvenDeviceIdentity;
  passwordVersionBefore: number;
}

interface SocketDetachDetails {
  code?: number;
  reason?: unknown;
  error?: Error;
}

/** Why the upgrade's password check refused the socket. */
interface UpgradeRefusal {
  reason: string;
  throttled: boolean;
}

interface PendingConnection {
  connectionLogger: pino.Logger;
  helloTimeout: ReturnType<typeof setTimeout> | null;
  identity: WebSocketConnectionIdentity;
  admission: SessionAdmission | null;
  /** Held until `hello` shows whether the device has a saved sign-in, which is checked first. */
  upgradeRefusal?: UpgradeRefusal;
  authenticating: boolean;
  challengeState?: PendingChallengeState;
}

interface WebSocketConnectionIdentity {
  connectionId: string;
  transport: "direct" | "relay" | "hub";
  peer: "loopback" | "local_ipc" | "external";
  browserOrigin: boolean;
  proxyForwarded?: boolean;
  localEndpoint?: string;
  host?: string;
  origin?: string;
  userAgent?: string;
  remoteAddress?: string;
  headers?: Record<string, string>;
  relayConnectionId?: string;
  securityMode?: SecurityMode;
  hubDaemonId?: string;
  clientId?: string;
  sessionId?: string;
  appVersion?: string;
}

interface WebSocketServerConfig {
  allowedOrigins?: Set<string>;
  hostnames?: HostnamesConfig;
  getAllowedOrigins?: () => Set<string>;
  getHostnames?: () => HostnamesConfig | undefined;
  daemonStatusRpc?: boolean;
  relayConfig?: boolean;
  startPaused?: boolean;
  monotonicNow?: () => number;
  suspendGapDetector?: SuspendGapDetector;
  workspaceFileObserver: FileObserver;
  projectConfigStore: ProjectConfigStore;
  /** Holds the creation and message receipts. Close it only after `closeReceiptStores`. */
  database: DaemonDatabase;
}

interface InflightRequestTracker {
  session: Session;
  sessionPeak: number;
  daemonPeak: number;
}

function resolveSuspendGapDetector(
  wsConfig: WebSocketServerConfig,
  monotonicNow: () => number,
): SuspendGapDetector {
  if (wsConfig.suspendGapDetector) return wsConfig.suspendGapDetector;
  if (wsConfig.monotonicNow) return new SuspendGapDetector({ now: monotonicNow });
  return sharedSuspendGapDetector;
}

type WebSocketRuntimeMetrics = SessionRuntimeMetrics & CheckoutDiffMetrics;
interface GitRuntimeMetrics {
  commands: GitCommandRuntimeMetricsSnapshot;
  workspaceService: WorkspaceGitServiceMetrics;
}
type WebSocketRuntimeDiagnosticPayload = WebSocketRuntimeDiagnosticSnapshot<
  WebSocketRuntimeMetrics,
  AgentMetricsSnapshot,
  GitRuntimeMetrics
>;
type WebSocketRuntimeMetricsLogPayload = Omit<WebSocketRuntimeDiagnosticPayload, "collectedAt">;

function resolveTerminalAttentionReason(input: {
  attentionReason?: TerminalActivity["attentionReason"];
  previousState: "working" | "idle" | "attention" | null;
  state: "working" | "idle" | "attention" | null;
}): TerminalAttentionReason | null {
  if (input.attentionReason === "finished") return "finished";
  if (input.attentionReason === "needs_input") return "needs_input";
  if (input.state === "attention") return "needs_input";
  if (input.previousState === "working" && input.state === "idle") return "finished";
  return null;
}

function createFallbackWorkspaceGitSnapshot(cwd: string): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: false,
      repoRoot: null,
      mainRepoRoot: null,
      worktreeRelativeCwd: null,
      currentBranch: null,
      remoteUrl: null,
      isPaseoOwnedWorktree: false,
      isDirty: null,
      baseRef: null,
      defaultBaseRef: null,
      baseRefBranch: null,
      aheadBehind: null,
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      upstreamState: "none",
      hasRemote: false,
      pullRemote: null,
      pushRemote: null,
      firstPushRemote: null,
      diffStat: null,
    },
    forge: {
      featuresEnabled: false,
      authState: "no_remote",
      pullRequest: null,
      error: null,
    },
  };
}

function createFallbackWorkspaceGitService(): WorkspaceGitService {
  return {
    registerWorkspace: () => ({
      unsubscribe: () => {},
    }),
    observeForge: () => ({
      unsubscribe: () => {},
    }),
    onSnapshotUpdated: () => ({
      unsubscribe: () => {},
    }),
    onSnapshotInvalidated: () => ({
      unsubscribe: () => {},
    }),
    getCheckout: async (cwd: string) => ({
      cwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    }),
    getGitSnapshot: async (cwd: string) => {
      const { cwd: snapshotCwd, git, forgeWeb } = createFallbackWorkspaceGitSnapshot(cwd);
      return { cwd: snapshotCwd, git, ...(forgeWeb ? { forgeWeb } : {}) };
    },
    getSnapshot: async (cwd: string) => createFallbackWorkspaceGitSnapshot(cwd),
    resolveForge: async () => null,
    getCheckoutDiff: async () => ({ diff: "" }),
    validateBranchRef: async () => ({ kind: "not-found" }),
    hasLocalBranch: async () => false,
    suggestBranchesForCwd: async () => [],
    listStashes: async () => [],
    listWorktrees: async () => [],
    invalidateWorktrees: () => {},
    getProjectSlug: async (cwd: string) => {
      const snapshot = createFallbackWorkspaceGitSnapshot(cwd);
      return deriveProjectSlug(cwd, snapshot.git.isGit ? snapshot.git.remoteUrl : null);
    },
    resolveRepoRoot: async (cwd: string) => cwd,
    resolveRepoRemoteUrl: async () => null,
    refresh: async () => {},
    requestWorkingTreeWatch: async () => ({
      repoRoot: null,
      unsubscribe: () => {},
    }),
    scheduleRefreshForCwd: () => {},
    onWorkspaceStateMayHaveChanged: () => {},
    markUnwatchedStateStale: () => {},
    invalidateForge: () => {},
    getMetrics: () => ({
      workspaceTargetCount: 0,
      workspaceListenerCount: 0,
      forgeListenerCount: 0,
      repositoryTargetCount: 0,
      repositoryWorkspaceLinkCount: 0,
      workingTreeWatchTargetCount: 0,
      workingTreeWatchListenerCount: 0,
      workspaceObservationSetupInFlightCount: 0,
      workingTreeWatchSetupInFlightCount: 0,
      workspaceRefreshInFlightCount: 0,
      workspaceRefreshQueuedCount: 0,
      workspaceRefreshAdmissionActiveCount: 0,
      workspaceRefreshAdmissionPendingCount: 0,
      workspaceObservationSetupAdmissionActiveCount: 0,
      workspaceObservationSetupAdmissionPendingCount: 0,
      fetchInFlightCount: 0,
      snapshotUpdatedListenerCount: 0,
      watcherErrorCallbackCount: 0,
      fileObserver: {
        activeObservationCount: 0,
        nativeHandleCount: 0,
        nativeTrackedFileCount: 0,
        pendingEventCount: 0,
        pendingReconciliationWorkCount: 0,
        pendingClassificationCount: 0,
        reconciliationInFlightCount: 0,
        reconciliationCount: 0,
        scopedReconciliationCount: 0,
        fullReconciliationCount: 0,
        reconciliationFailureCount: 0,
        observerFailureCount: 0,
        directoryLimitFailureCount: 0,
        nativeEventCount: 0,
        nativeChangeEventCount: 0,
        nativeRenameEventCount: 0,
        nativePathlessEventCount: 0,
        nativeClassificationCount: 0,
        nativeShallowScanCount: 0,
        lastReconciliationDurationMs: 0,
        maxReconciliationDurationMs: 0,
      },
    }),
    dispose: async () => {},
  };
}

function createNoopProjectRegistry(): ProjectRegistry {
  return {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => [],
    get: async () => null,
    getOrCreateActiveByRoot: async (input) => ({
      projectId: "prj_noop",
      rootPath: input.rootPath,
      kind: input.kind,
      displayName: input.displayName,
      projectKey: input.projectKey ?? null,
      customName: null,
      customIconRevision: null,
      createdAt: input.timestamp,
      updatedAt: input.timestamp,
      archivedAt: null,
    }),
    upsert: async () => {},
    update: async () => null,
    archive: async () => {},
    remove: async () => {},
  };
}

function createNoopWorkspaceRegistry(): WorkspaceRegistry {
  return {
    initialize: async () => {},
    hasPersistedState: async () => true,
    listAll: async () => [],
    listActive: async () => [],
    countAll: async () => 0,
    listArchived: async () => [],
    listUntrusted: async () => [],
    listByDirectories: async () => [],
    listNearDirectories: async () => [],
    peekNearDirectories: () => [],
    get: async () => null,
    update: async () => null,
    upsert: async () => {},
    archive: async () => false,
    remove: async () => {},
  };
}

/** Whether an admitted login rests on something other than the daemon password. */
function loginSurvivesPasswordChange(login: {
  authMethod?: SessionAuthMethod;
  credentialId?: string | null;
}): boolean {
  return (
    login.authMethod === "local_credential" ||
    login.authMethod === "hub" ||
    // An enrolled device signed in with its key, so the password is not what admitted it.
    Boolean(login.credentialId)
  );
}

function restsOnMoreThanPassword(connection: SessionConnection): boolean {
  return connection.authMethod === "plugin" || loginSurvivesPasswordChange(connection);
}

type PasswordChangeCloseReason =
  | "Password required"
  | "Incorrect password"
  | "Authentication required";

const CLOSE_REASON_AFTER_PASSWORD_CHANGE: Record<
  DaemonPasswordChangeEvent["action"],
  PasswordChangeCloseReason
> = {
  set: "Password required",
  changed: "Incorrect password",
  removed: "Authentication required",
};

function toServerCapabilityState(params: {
  state: SpeechReadinessSnapshot["dictation"];
  reason: string;
}): ServerCapabilityState {
  const { state, reason } = params;
  return {
    enabled: state.enabled,
    reason,
  };
}

function resolveCapabilityReason(params: {
  state: SpeechReadinessSnapshot["dictation"];
  readiness: SpeechReadinessSnapshot;
}): string {
  const { state, readiness } = params;
  if (state.available) {
    return "";
  }

  if (readiness.voiceFeature.reasonCode === "model_download_in_progress") {
    const baseMessage = readiness.voiceFeature.message.trim();
    if (baseMessage.includes("Try again in a few minutes")) {
      return baseMessage;
    }
    return `${baseMessage} Try again in a few minutes.`;
  }

  return state.message;
}

function buildServerCapabilities(params: {
  readiness: SpeechReadinessSnapshot | null;
}): ServerCapabilities | undefined {
  const readiness = params.readiness;
  if (!readiness) {
    return undefined;
  }
  return {
    voice: {
      dictation: toServerCapabilityState({
        state: readiness.dictation,
        reason: resolveCapabilityReason({
          state: readiness.dictation,
          readiness,
        }),
      }),
      voice: toServerCapabilityState({
        state: readiness.realtimeVoice,
        reason: resolveCapabilityReason({
          state: readiness.realtimeVoice,
          readiness,
        }),
      }),
    },
  };
}

function areServerCapabilitiesEqual(
  current: ServerCapabilities | undefined,
  next: ServerCapabilities | undefined,
): boolean {
  return JSON.stringify(current ?? null) === JSON.stringify(next ?? null);
}

function bufferFromWsData(data: Buffer | ArrayBuffer | Buffer[] | string): Buffer {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(item as ArrayBuffer))),
    );
  }
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data);
}

export interface WebSocketLike {
  maxFrameBytes?: number;
  supportsConcurrentWrites?: boolean;
  readyState: number;
  bufferedAmount?: number;
  send: (
    data: string | Uint8Array | ArrayBuffer,
    callback?: (error?: Error) => void,
  ) => void | Promise<void>;
  close: (code?: number, reason?: string) => void;
  terminate?: () => void;
  on: (event: "message" | "close" | "error", listener: (...args: unknown[]) => void) => void;
  once: (event: "close" | "error", listener: (...args: unknown[]) => void) => void;
}

interface SessionConnectionBase {
  hubExecutionAgents?: HubExecutionAgents;
  /** Effective ceiling across caller `sessionPermissions` and any plugin-imposed ceiling. */
  permissionCeiling?: readonly DaemonPermission[];
  /** Plugin-imposed ceiling retained monotonically across reconnect resumes. */
  pluginPermissionCeiling?: readonly DaemonPermission[];
  /** Plugin-imposed scope retained monotonically across reconnect resumes. */
  pluginSessionScope?: SessionScope;
  expiresAt?: number;
  expiryTimer?: ReturnType<typeof setTimeout> | null;
  sessionMetadata?: Record<string, JsonValue>;
  session: Session;
  principalId: string;
  accountId?: string;
  accountLabel?: string;
  credentialId?: string | null;
  provenDevice?: ProvenDeviceIdentity;
  authMethod: SessionAuthMethod;
  sessionKey: string;
  clientId: string;
  clientType: WSHelloMessage["clientType"];
  clientInfo: NonNullable<WSHelloMessage["clientInfo"]> | null;
  appVersion: string | null;
  clientCapabilities: Record<string, unknown> | null;
  connectedAt: string;
  viaSessionId: string | null;
  servesHostLink: boolean;
  lastIdentity: ConnectedClientIdentity | null;
  connectionLogger: pino.Logger;
  sockets: Set<WebSocketLike>;
}

interface ReconnectableSessionConnection extends SessionConnectionBase {
  lifecycle: "reconnectable";
  externalDisconnectCleanupTimeout: ReturnType<typeof setTimeout> | null;
}

type PluginSocketRegistration =
  | { kind: "service"; pluginId: string }
  | {
      kind: "caller";
      pluginId: string;
      parentSessionId?: string;
      transport?: AccessTransport;
      permissionCeiling?: readonly DaemonPermission[];
      scope?: SessionScope;
    };

interface PluginSessionConnection extends SessionConnectionBase {
  lifecycle: "ephemeral-plugin";
  pluginId: string;
  pluginScope: "service" | "caller";
  parentSessionId?: string;
  transportOverride?: AccessTransport;
}

type SessionConnection = ReconnectableSessionConnection | PluginSessionConnection;

interface SocketSessionOptions {
  principalId: string;
  pluginId?: string;
  accountId?: string;
  getAccessCallerContext?: SessionOptions["getAccessCallerContext"];
  getAuditOrigin?: SessionOptions["getAuditOrigin"];
  getPluginRpcCaller?: SessionOptions["getPluginRpcCaller"];
  onAccessSessionEvict?: SessionOptions["onAccessSessionEvict"];
  onAccessSessionSetScope?: SessionOptions["onAccessSessionSetScope"];
  onAccessPolicyApplied?: SessionOptions["onAccessPolicyApplied"];
  beforeAccessPolicyChange?: SessionOptions["beforeAccessPolicyChange"];
  beforeAccessInvitationCreate?: SessionOptions["beforeAccessInvitationCreate"];
  sourceId?: string;
  clientId: string;
  appVersion: string | null;
  clientCapabilities: Record<string, unknown> | null;
  permissions: readonly DaemonPermission[];
  connectionLogger: pino.Logger;
  onMessage: (message: SessionOutboundMessage) => void;
  onMessageToSource?: (source: object, message: SessionOutboundMessage) => void | Promise<void>;
  onBinaryMessage?: (frame: Uint8Array) => void;
  onBinaryMessageToSource?: (source: object, frame: Uint8Array) => Promise<void>;
  getTransportBufferedAmount?: (source?: object) => number | null;
  onLifecycleIntent?: (intent: SessionLifecycleIntent) => void;
  hubExecutionAgents?: HubExecutionAgents;
  hubRelationships?: HubRelationshipManagement;
  listConnectedClients?: SessionOptions["listConnectedClients"];
  observeConnectedClients?: SessionOptions["observeConnectedClients"];
  getSessionIdForTunnel?: () => string | undefined;
  getTunnelAdmission?: () => TunnelAdmission | undefined;
  getPasswordStatus?: SessionOptions["getPasswordStatus"];
  setDaemonPassword?: SessionOptions["setDaemonPassword"];
}

interface ClosePhysicalSocketParams {
  ws: WebSocketLike;
  logMessage: string;
  logFields?: Record<string, unknown>;
}

const SLOW_REQUEST_THRESHOLD_MS = 500;
const NOTIFIED_UNREAD_FINISH_MAX_ENTRIES = 2048;
const EXTERNAL_SESSION_DISCONNECT_GRACE_MS = 90_000;
const HELLO_TIMEOUT_MS = 15_000;
// Leave time for the rest of daemon cleanup before the worker's shutdown deadline.
const SHUTDOWN_SOCKET_CLOSE_GRACE_MS = 1_000;
const WS_CLOSE_HELLO_TIMEOUT = 4001;
const WS_CLOSE_INVALID_HELLO = 4002;
const WS_CLOSE_INCOMPATIBLE_PROTOCOL = 4003;
const WS_CLOSE_SERVER_SHUTDOWN = 1001;
const WS_PROTOCOL_VERSION = 1;
const WS_RUNTIME_METRICS_FLUSH_MS = 30_000;
const OWNER_SESSION_ADMISSION: SessionAdmission = {
  principalId: "owner",
  accountId: "owner",
  credentialId: null,
  permissions: OWNER_PERMISSIONS,
};

export class MissingDaemonVersionError extends Error {
  constructor() {
    super("VoiceAssistantWebSocketServer requires a non-empty daemonVersion.");
    this.name = "MissingDaemonVersionError";
  }
}

export interface HelloRejectionSpec {
  readonly reason: string;
  readonly accepts?: readonly string[];
  readonly message?: string;
  readonly authMethod?: PluginAccessAuthMethod;
  readonly action?: HelloRejectedAction;
}

// COMPAT(evolvableHelloRejection): added in v0.20.0, remove after 2027-06-03 once client floor >= v0.20.0.
// Only reasons defined in pre-device-auth clients may pass through as-is without
// downgrading to "password_required" or "incompatible_protocol".
const LEGACY_HELLO_REJECTED_REASON_SET = new Set<string>([
  "password_required",
  "incorrect_password",
  "incompatible_protocol",
]);

function resolveEffectiveHelloRejectionReason(
  hello: WSHelloMessage,
  rejection: HelloRejectionSpec,
): string {
  if (hello.capabilities?.[CLIENT_CAPS.evolvableHelloRejection] === true) {
    return rejection.reason;
  }
  const accepts = rejection.accepts ?? [];
  if (LEGACY_HELLO_REJECTED_REASON_SET.has(rejection.reason)) {
    return rejection.reason;
  }
  return accepts.includes("password") ? "password_required" : "incompatible_protocol";
}

export function formatHelloRejectedFrame(
  hello: WSHelloMessage,
  rejection: HelloRejectionSpec,
): WSHelloRejectedMessage | null {
  const accepts = rejection.accepts ? [...rejection.accepts] : [];
  if (hello.capabilities?.[CLIENT_CAPS.evolvableHelloRejection] === true) {
    const safeAction = parseHelloRejectedAction(rejection.action);
    return {
      type: "hello.rejected",
      reason: rejection.reason,
      accepts,
      ...(rejection.message ? { message: rejection.message } : {}),
      ...(safeAction ? { action: safeAction } : {}),
    };
  }
  // Older clients discard unknown frames, then use the close code and reason.
  // They never send hello.auth, so avoid sending an unknown envelope to them.
  if (!hello.auth && hello.capabilities?.[CLIENT_CAPS.helloRejection] !== true) {
    return null;
  }
  // COMPAT(evolvableHelloRejection): added in v0.20.0, remove after 2027-06-03 once client floor >= v0.20.0.
  const acceptsPassword = accepts.includes("password");
  const legacyReason = resolveEffectiveHelloRejectionReason(
    hello,
    rejection,
  ) as KnownHelloRejectedReason;
  const legacyAccepts =
    legacyReason !== "incompatible_protocol" && acceptsPassword ? ["password"] : [];
  return {
    type: "hello.rejected",
    reason: legacyReason,
    accepts: legacyAccepts,
  };
}

function closeReasonForHelloRejection(reason: string): string {
  switch (reason) {
    case "password_required":
      return "Password required";
    case "incorrect_password":
      return "Incorrect password";
    case "incompatible_protocol":
      return "Incompatible protocol version";
    case "auth_required":
      return "Authentication required";
    case "invalid_credential":
      return "Invalid credential";
    case "credential_revoked":
      return "Device access revoked";
    case "invalid_invite":
      return "Invalid invite";
    case "invite_expired":
      return "Invite expired";
    case "invite_used":
      return "Invite already used";
    case "account_revoked":
      return "Account revoked";
    default:
      return "Connection refused";
  }
}

interface RequiredWebSocketServices {
  scheduleService: ScheduleService;
  checkoutDiffManager: CheckoutDiffManager;
}

function requireWebSocketServices(params: {
  scheduleService?: ScheduleService;
  checkoutDiffManager?: CheckoutDiffManager;
}): RequiredWebSocketServices {
  const { scheduleService, checkoutDiffManager } = params;
  if (!scheduleService) {
    throw new Error("VoiceAssistantWebSocketServer requires a schedule service.");
  }
  if (!checkoutDiffManager) {
    throw new Error("VoiceAssistantWebSocketServer requires a checkout diff manager.");
  }
  return { scheduleService, checkoutDiffManager };
}

/**
 * WebSocket server that only accepts sockets + parses/forwards messages to the session layer.
 */
function initPushNotifications(
  logger: pino.Logger,
  paseoHome: string,
  pushNotifications?: PushNotifications,
  pushNotificationSender?: PushNotificationSender,
): { pushNotifications: PushNotifications; pushNotificationSender: PushNotificationSender } {
  const notifications =
    pushNotifications ??
    createPushNotifications({
      logger: logger.child({ module: "push" }),
      filePath: join(paseoHome, "push-tokens.json"),
    });
  return {
    pushNotifications: notifications,
    pushNotificationSender: pushNotificationSender ?? notifications,
  };
}

export class VoiceAssistantWebSocketServer {
  private readonly logger: pino.Logger;
  private readonly wss: WebSocketServer;
  private readonly hostLinks = new Map<WebSocketLike, DaemonLinkEndpoint>();
  private readonly networkTunnel = new NetworkTunnelService();
  private readonly handedOffTunnelSockets = new WeakSet<WebSocketLike>();
  private readonly ownerIpcSockets = new WeakSet<WebSocketLike>();
  private readonly pendingConnections: Map<WebSocketLike, PendingConnection> = new Map();
  private readonly sessions: Map<WebSocketLike, SessionConnection> = new Map();
  private readonly socketLocalEndpoints = new WeakMap<object, string>();
  private readonly socketViaSessionIds = new WeakMap<WebSocketLike, string>();
  private readonly socketIdentities: Map<WebSocketLike, WebSocketConnectionIdentity> = new Map();
  private readonly externalSessionsByKey: Map<string, ReconnectableSessionConnection> = new Map();
  private readonly pluginSockets = new WeakMap<WebSocketLike, PluginSocketRegistration>();
  private readonly pluginSocketCleanup = new WeakMap<WebSocketLike, () => void>();
  private readonly serverId: string;
  private readonly hostLabel: string;
  private readonly daemonVersion: string;
  private readonly daemonRuntimeConfig: DaemonRuntimeConfig | undefined;
  private readonly agentManager: AgentManager;
  private readonly agentStorage: AgentStorage;
  public readonly messageReceipts: MessageReceipts;
  readonly agentMessages: AgentMessageDelivery;
  /** Synced agent queues. Callers evict an agent's partition when it is archived or deleted. */
  readonly agentQueue: AgentQueueBackend;
  private readonly archiveHeads: ArchiveHeads;
  private readonly workspaceFileObserver: FileObserver;
  private readonly projectConfigStore: ProjectConfigStore;
  private readonly creationService: CreationService;
  private readonly projectRegistry: ProjectRegistry;
  private readonly projectIconStore: ProjectIconStore;
  private readonly workspaceRegistry: WorkspaceRegistry;
  private readonly workspaceBaseBranch: WorkspaceBaseBranchService;
  private readonly workspaceLabelService: WorkspaceLabelService | null;
  private readonly scheduleService: ScheduleService;
  private readonly checkoutDiffManager: CheckoutDiffManager;
  private readonly github: ForgeService;
  private readonly workspaceGitService: WorkspaceGitService;
  private readonly workspaceAutoName: WorkspaceAutoName;
  private readonly downloadTokenStore: DownloadTokenStore;
  private readonly paseoHome: string;
  private readonly connectedHosts: ConnectedHosts;
  private readonly connectedClientsNotifier = createConnectedClientsNotifier();

  toolHosts(permissions: readonly DaemonPermission[]) {
    return createToolHosts(this.connectedHosts, permissions);
  }
  private readonly passwordStore: DaemonPasswordStore;
  private readonly accessService: AccessService | undefined;
  private readonly worktreesRoot: string | undefined;
  private readonly daemonConfigStore: DaemonConfigStore;
  private readonly pushNotifications: PushNotifications;
  private readonly pushNotificationSender: PushNotificationSender;
  // Per agent, the unread finish (by its attention timestamp) that a notification was delivered for.
  private readonly notifiedUnreadFinishAt = new LRUCache<string, number>({
    max: NOTIFIED_UNREAD_FINISH_MAX_ENTRIES,
  });
  private readonly mcpBaseUrl: string | null;
  private speech!: SpeechService | null;
  private terminalManager!: TerminalManager | null;
  private scriptRuntimeStore!: WorkspaceScriptRuntimeStore | null;
  private getDaemonTcpPort!: (() => number | null) | null;
  private getDaemonTcpHost!: (() => string | null) | null;
  private resolveScriptHealth!:
    | ((workspaceId: string, scriptName: string) => ScriptHealthState | null)
    | null;
  private dictation!: {
    finalTimeoutMs?: number;
  } | null;
  private readonly voiceSpeakHandlers = new Map<string, VoiceSpeakHandler>();
  private readonly voiceCallerContexts = new Map<string, VoiceCallerContext>();
  private readonly workspaceSetupObservation = new WorkspaceSetupObservation();
  private readonly workspaceSetupRuntime: WorkspaceSetupRuntime;
  // One lane per workspace and per checkout across the daemon, so archive, undo, and restore
  // from any client or background caller coordinate through one boundary.
  private readonly workspaceArchiveOperations: WorkspaceArchiveOperations;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private onLifecycleIntent!: ((intent: SessionLifecycleIntent) => void) | null;
  private onBranchChanged!:
    | ((workspaceId: string, oldBranch: string | null, newBranch: string | null) => void)
    | null;
  private serverCapabilities: ServerCapabilities | undefined;
  private readonly runtimeMetrics = new WebSocketRuntimeMetricsWindow();
  private readonly monotonicNow: () => number;
  private readonly suspendGapDetector: SuspendGapDetector;
  private daemonInflightRequests = 0;
  private readonly sessionInflightCounts = new WeakMap<Session, number>();
  private readonly activeInflightTrackers = new Set<InflightRequestTracker>();
  private lastRuntimeMetricsSnapshot: WebSocketRuntimeDiagnosticPayload | null = null;
  private runtimeMetricsInterval: ReturnType<typeof setInterval> | null = null;
  private applicationSocketLeaseInterval: ReturnType<typeof setInterval> | null = null;
  private readonly applicationSocketLease = new ApplicationSocketLease<WebSocketLike>();
  private eventLoopDelayMonitor: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private unsubscribeSpeechReadiness: (() => void) | null = null;
  private unsubscribeDaemonConfigChange: (() => void) | null = null;
  private unsubscribePasswordChange: (() => void) | null = null;
  private unsubscribeAccessChange: (() => void) | null = null;
  // The eviction started by the latest policy change, for the RPC that made the change to report.
  private latestPolicyEviction: Promise<number> = Promise.resolve(0);
  private unsubscribeTerminalActivity: (() => void) | null = null;
  private unsubscribeWorkspaceMutations: (() => void) | null = null;
  private readonly browserToolsBroker: BrowserToolsBroker | null;
  private readonly hubRelationships: HubRelationshipManagement | null;
  private connectionLifecycle: "starting" | "accepting" | "stopping" = "accepting";
  private readonly advertiseDaemonStatusRpc: boolean;
  private readonly advertiseRelayConfig: boolean;
  private readonly directorySync = new DirectorySyncService();
  private readonly pluginRuntime: WebSocketServerPluginRuntime | undefined;
  private readonly tunnelManager: TunnelManager | null;
  private readonly orchestrationSkills: SessionOptions["orchestrationSkills"];

  private async validateCompletedCreation(snapshot: CreationSnapshot): Promise<void> {
    if (snapshot.workspace && snapshot.kind === "workspace") {
      const workspace = await this.workspaceRegistry.get(snapshot.workspace.id);
      if (!workspace) throw new Error("Previously created workspace no longer exists");
      const directory = await stat(workspace.cwd).catch(() => null);
      if (!directory?.isDirectory())
        throw Object.assign(new Error(`Directory not found: ${workspace.cwd}`), {
          code: "directory_not_found",
        });
    }
    if (
      snapshot.agentId &&
      !this.agentManager.getAgent(snapshot.agentId) &&
      !(await this.agentStorage.get(snapshot.agentId))
    ) {
      throw new Error("Previously created agent no longer exists");
    }
  }

  constructor(
    server: HTTPServer,
    logger: pino.Logger,
    serverId: string,
    agentManager: AgentManager,
    agentStorage: AgentStorage,
    downloadTokenStore: DownloadTokenStore,
    paseoHome: string,
    daemonConfigStore: DaemonConfigStore,
    mcpBaseUrl: string | null,
    wsConfig: WebSocketServerConfig,
    workspaceAutoName: WorkspaceAutoName,
    private readonly workspaceRuntimeStore: WorkspaceRuntimeStore,
    auth?: DaemonAuthConfig,
    speech?: SpeechService | null,
    terminalManager?: TerminalManager | null,
    dictation?: {
      finalTimeoutMs?: number;
    },
    daemonVersion?: string,
    onLifecycleIntent?: (intent: SessionLifecycleIntent) => void,
    projectRegistry?: ProjectRegistry,
    workspaceRegistry?: WorkspaceRegistry,
    scheduleService?: ScheduleService,
    checkoutDiffManager?: CheckoutDiffManager,
    scriptRuntimeStore?: WorkspaceScriptRuntimeStore | null,
    onBranchChanged?: (
      workspaceId: string,
      oldBranch: string | null,
      newBranch: string | null,
    ) => void,
    getDaemonTcpPort?: () => number | null,
    getDaemonTcpHost?: () => string | null,
    resolveScriptHealth?: (workspaceId: string, scriptName: string) => ScriptHealthState | null,
    workspaceGitService?: WorkspaceGitService,
    github?: ForgeService,
    pushNotificationSender?: PushNotificationSender,
    providerSnapshotManager?: ProviderSnapshotManager,
    daemonRuntimeConfig?: DaemonRuntimeConfig,
    browserToolsBroker?: BrowserToolsBroker | null,
    hubRelationships?: HubRelationshipManagement | null,
    workspaceSetupRuntime: WorkspaceSetupRuntime = new WorkspaceSetupRuntime(),
    pluginRuntime?: WebSocketServerPluginRuntime,
    orchestrationSkills?: SessionOptions["orchestrationSkills"],
    workspaceLabelService?: WorkspaceLabelService,
    workspaceArchiveOperations?: WorkspaceArchiveOperations,
    pushNotifications?: PushNotifications,
    tunnelManager?: TunnelManager | null,
    agentMessageQueueStore?: AgentMessageQueueStore,
    private readonly mcpServer?: PaseoMcpServer,
    private readonly createWorkspaceArchive?: WorkspaceArchiveFactory,
    projectIconStore?: ProjectIconStore,
  ) {
    this.logger = logger.child({ module: "websocket-server" });
    this.workspaceFileObserver = wsConfig.workspaceFileObserver;
    this.projectConfigStore = wsConfig.projectConfigStore;
    this.workspaceSetupRuntime = workspaceSetupRuntime;
    this.workspaceArchiveOperations = resolveWorkspaceArchiveOperations(workspaceArchiveOperations);
    this.advertiseDaemonStatusRpc = wsConfig.daemonStatusRpc !== false;
    this.advertiseRelayConfig = wsConfig.relayConfig !== false;
    this.connectionLifecycle = wsConfig.startPaused === true ? "starting" : "accepting";
    this.monotonicNow = wsConfig.monotonicNow ?? (() => performance.now());
    this.suspendGapDetector = resolveSuspendGapDetector(wsConfig, this.monotonicNow);
    this.serverId = serverId;
    if (typeof daemonVersion !== "string" || daemonVersion.trim().length === 0) {
      throw new MissingDaemonVersionError();
    }
    this.daemonVersion = daemonVersion.trim();
    this.daemonRuntimeConfig = daemonRuntimeConfig;
    this.browserToolsBroker = browserToolsBroker ?? null;
    this.hubRelationships = hubRelationships ?? null;
    this.pluginRuntime = pluginRuntime;
    this.tunnelManager = tunnelManager ?? null;
    this.orchestrationSkills = orchestrationSkills;
    this.agentManager = agentManager;
    this.agentStorage = agentStorage;
    this.agentMessages = createAgentMessageDelivery({
      store: resolveAgentMessageQueueStore(agentMessageQueueStore),
      paseoHome,
      recipientStatus: async (agentId) => {
        const record = await agentStorage.get(agentId);
        if (!record) return { status: "deleted" };
        return {
          status: record.archivedAt ? "archived" : "active",
          ...(record.archivedQueueIds?.length
            ? { clearedMessageIds: record.archivedQueueIds }
            : {}),
        };
      },
      onClearedMessageIdsPurged: (agentId, purgedIds) =>
        agentManager.removeArchivedQueueIds(agentId, purgedIds),
      readHistory: async (agentId) => {
        // Saved history is read without opening the provider, so it also reads when the
        // provider cannot be opened.
        await loadAgentHistory(agentId, {
          agentManager,
          agentStorage,
          logger: this.logger,
          purpose: "history",
        });
        return agentManager.getTimeline(agentId);
      },
      onDelivered: async ({ recipientId, id, fingerprint }) => {
        if (fingerprint)
          await this.messageReceipts.complete({
            agentId: recipientId,
            messageId: id,
            fingerprint,
          });
      },
      tryRunOutOfBand: (request, onAccepted) =>
        agentManager.tryRunOutOfBand(
          request.recipientId,
          request.prompt,
          {
            clientMessageId: request.messageIds[0],
            ...(request.uploadedImages.length > 0
              ? { uploadedImages: request.uploadedImages }
              : {}),
            ...(request.uploadedImagesByMessageId.size > 0
              ? { uploadedImagesByMessageId: request.uploadedImagesByMessageId }
              : {}),
            ...(request.authorsByMessageId.size > 0
              ? { authorsByMessageId: request.authorsByMessageId }
              : {}),
            caller: request.caller,
          },
          onAccepted,
        ),
      isRunning: (agentId) => agentManager.hasInFlightRun(agentId),
      canSteer: (agentId) => agentManager.canSteer(agentId),
      hasPendingPermission: (agentId) => agentManager.hasPendingPermissions(agentId),
      subscribe: (notify) =>
        agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state") notify(event.agent.id);
          },
          { replayState: false },
        ),
      ...agentTakeoverHooks(agentManager),
      onFollowUpCleared: (agentId) => agentManager.releasePendingTurnClaim(agentId),
      resolveSenderAccount: (sender) => {
        const resolved = this.accessService?.resolveAccount(
          sender.accountId,
          sender.permissionCeiling,
        );
        return resolved ? toPluginAccount(resolved) : null;
      },
      dispatch: async (batch) => {
        const send = {
          agentManager,
          agentStorage,
          agentId: batch.recipientId,
          prompt: batch.prompt,
          ...(batch.uploadedImages.length > 0 ? { uploadedImages: batch.uploadedImages } : {}),
          ...(batch.uploadedImagesByMessageId.size > 0
            ? { uploadedImagesByMessageId: batch.uploadedImagesByMessageId }
            : {}),
          ...(batch.authorsByMessageId.size > 0
            ? { authorsByMessageId: batch.authorsByMessageId }
            : {}),
          caller: batch.caller,
          activeTurnBehavior: batch.activeTurnBehavior,
          idleOnly: batch.idleOnly,
          admit: batch.admit,
          clearPendingPermissions: batch.clearPendingPermissions,
          unarchive: batch.unarchive,
          logger: this.logger,
        };
        const dispatch = batch.providerSwitch
          ? await runQueuedProviderSwitch({
              ...send,
              providerSwitch: batch.providerSwitch,
              messageId: batch.messageIds[0]!,
            })
          : await sendPreparedPromptToAgent({
              ...send,
              replaceRunning: batch.replaceRunning,
              sessionMode: batch.sessionMode,
              runOptions: { clientMessageId: batch.messageIds[0] },
            });
        if (dispatch.disposition === "turn_started")
          await waitForQueuedRunStart(agentManager, batch.recipientId, dispatch.started);
        return dispatch.disposition;
      },
      awaitStart: (agentId, started) =>
        waitForAgentRunStartWithTimeout(agentManager, agentId, started),
      onError: (err, batch) =>
        this.logger.error(
          { err, agentId: batch.recipientId, messageIds: batch.messageIds },
          "Agent message delivery failed",
        ),
    });
    agentManager.setQueuedFollowUpHook({
      hasReadyFollowUp: (agentId) => this.agentMessages.hasReadyFollowUp(agentId),
      onForegroundTurnFinalized: (agentId) => this.agentMessages.notifyTurnEnded(agentId),
    });
    this.agentQueue = createAgentQueueBackend({
      agentMessages: this.agentMessages,
      onError: (err, { agentId }) =>
        this.logger.error({ err, agentId }, "Failed to emit agent queue update"),
    });
    this.messageReceipts = new MessageReceipts({
      database: wsConfig.database,
      legacyDirectory: join(paseoHome, "agent-requests"),
      logger: this.logger,
    });
    this.creationService = new CreationService({
      database: wsConfig.database,
      legacyDirectory: join(paseoHome, "creations"),
      logger: this.logger.child({ module: "creation" }),
      findLegacyAgentCreation: (key) => this.messageReceipts.findLegacyAgentCreation(key),
      validateCompleted: (snapshot) => this.validateCompletedCreation(snapshot),
    });
    this.projectRegistry = projectRegistry ?? createNoopProjectRegistry();
    this.workspaceRegistry = workspaceRegistry ?? createNoopWorkspaceRegistry();
    this.unsubscribeWorkspaceMutations = this.forgetSetupOfInactiveWorkspaces();
    this.archiveHeads = createArchiveHeads({
      workspaceRegistry: this.workspaceRegistry,
      projectRegistry: this.projectRegistry,
      agentStorage: this.agentStorage,
      onError: (err, resource) =>
        this.logger.error({ err, resource }, "Failed to emit archive head update"),
    });
    this.workspaceLabelService = workspaceLabelService ?? null;
    const requiredServices = requireWebSocketServices({
      scheduleService,
      checkoutDiffManager,
    });
    this.scheduleService = requiredServices.scheduleService;
    this.checkoutDiffManager = requiredServices.checkoutDiffManager;
    this.github = github ?? createGitHubService();
    this.workspaceGitService = workspaceGitService ?? createFallbackWorkspaceGitService();
    this.worktreesRoot = daemonRuntimeConfig?.worktreesRoot;
    this.projectIconStore = resolveProjectIconStore({
      store: projectIconStore,
      paseoHome,
      worktreesRoot: this.worktreesRoot,
    });
    this.workspaceBaseBranch = createWorkspaceBaseBranchService({
      paseoHome,
      worktreesRoot: this.worktreesRoot,
      workspaceRegistry: this.workspaceRegistry,
      workspaceGitService: this.workspaceGitService,
    });
    this.workspaceAutoName = workspaceAutoName;
    this.downloadTokenStore = downloadTokenStore;
    this.paseoHome = paseoHome;
    this.hostLabel = getHostName();
    this.connectedHosts = new ConnectedHosts({
      home: paseoHome,
      self: { serverId, label: this.hostLabel, version: this.daemonVersion },
      logger: logger.child({ module: "connected-hosts" }),
    });
    this.passwordStore = this.resolvePasswordStore(auth, daemonConfigStore);
    this.accessService = auth?.accessService;
    this.daemonConfigStore = daemonConfigStore;
    this.bindAuthAndConfigListeners(providerSnapshotManager, speech);
    this.mcpBaseUrl = mcpBaseUrl;
    this.assignOptionalServices({
      speech,
      terminalManager,
      dictation,
      onLifecycleIntent,
      scriptRuntimeStore,
      onBranchChanged,
      getDaemonTcpPort,
      getDaemonTcpHost,
      resolveScriptHealth,
    });
    if (!providerSnapshotManager) {
      throw new Error("providerSnapshotManager is required");
    }
    this.providerSnapshotManager = providerSnapshotManager;
    this.serverCapabilities = buildServerCapabilities({
      readiness: this.speech?.getReadiness() ?? null,
    });

    const push = initPushNotifications(
      this.logger,
      paseoHome,
      pushNotifications,
      pushNotificationSender,
    );
    this.pushNotifications = push.pushNotifications;
    this.pushNotificationSender = push.pushNotificationSender;

    this.agentManager.setAgentAttentionCallback((params) => {
      void this.broadcastAgentAttention(params).catch((err) => {
        this.logger.warn({ err, agentId: params.agentId }, "Failed to broadcast agent attention");
      });
    });

    this.wss = this.createWebSocketServer(server, wsConfig, auth);
    this.startRuntimeMetricsInterval();
    this.startApplicationSocketLeaseInterval();

    this.logger.info("WebSocket server initialized on /ws");
  }

  private assignOptionalServices(params: {
    speech: SpeechService | null | undefined;
    terminalManager: TerminalManager | null | undefined;
    dictation: { finalTimeoutMs?: number } | undefined;
    onLifecycleIntent: ((intent: SessionLifecycleIntent) => void) | undefined;
    scriptRuntimeStore: WorkspaceScriptRuntimeStore | null | undefined;
    onBranchChanged:
      | ((workspaceId: string, oldBranch: string | null, newBranch: string | null) => void)
      | undefined;
    getDaemonTcpPort: (() => number | null) | undefined;
    getDaemonTcpHost: (() => string | null) | undefined;
    resolveScriptHealth:
      | ((workspaceId: string, scriptName: string) => ScriptHealthState | null)
      | undefined;
  }): void {
    this.speech = params.speech ?? null;
    this.terminalManager = params.terminalManager ?? null;
    if (this.terminalManager) {
      this.unsubscribeTerminalActivity = this.terminalManager.subscribeTerminalActivity((event) => {
        const reason = resolveTerminalAttentionReason({
          attentionReason: event.activity?.attentionReason,
          previousState: event.previous?.state ?? null,
          state: event.activity?.state ?? null,
        });
        if (!reason) {
          return;
        }
        void this.broadcastTerminalAttention({
          terminalId: event.terminalId,
          cwd: event.cwd,
          ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
          terminalName: event.name,
          reason,
        }).catch((err) => {
          this.logger.warn(
            { err, terminalId: event.terminalId },
            "Failed to broadcast terminal attention",
          );
        });
      });
    }
    this.dictation = params.dictation ?? null;
    this.onLifecycleIntent = params.onLifecycleIntent ?? null;
    this.scriptRuntimeStore = params.scriptRuntimeStore ?? null;
    this.onBranchChanged = params.onBranchChanged ?? null;
    this.getDaemonTcpPort = params.getDaemonTcpPort ?? null;
    this.getDaemonTcpHost = params.getDaemonTcpHost ?? null;
    this.resolveScriptHealth = params.resolveScriptHealth ?? null;
  }

  private createWebSocketServer(
    server: HTTPServer,
    wsConfig: WebSocketServerConfig,
    _auth: DaemonAuthConfig | undefined,
  ): WebSocketServer {
    const wss = new WebSocketServer({
      server,
      path: "/ws",
      maxPayload: MAX_WEBSOCKET_MESSAGE_BYTES,
      handleProtocols: (protocols) =>
        selectWebSocketProtocol(
          protocols,
          this.accessService?.isInviteMandatoryOn("direct") ??
            Boolean(this.passwordStore.getPasswordHash()),
        ),
      verifyClient: ({ req }, callback) => {
        this.verifyWsUpgrade(
          req,
          wsConfig.getAllowedOrigins?.() ?? wsConfig.allowedOrigins ?? new Set(),
          wsConfig.getHostnames?.() ?? wsConfig.hostnames,
          callback,
        );
      },
    });
    wss.on("connection", (ws, request) => {
      const socket = Object.assign(ws, { maxFrameBytes: DIRECT_WEBSOCKET_FRAME_BYTES });
      void this.attachAuthenticatedSocket(socket, request);
    });
    return wss;
  }

  private startRuntimeMetricsInterval(): void {
    this.suspendGapDetector.start();
    this.eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 10 });
    this.eventLoopDelayMonitor.enable();
    const runtimeMetricsInterval = setInterval(() => {
      this.flushRuntimeMetrics();
    }, WS_RUNTIME_METRICS_FLUSH_MS);
    this.runtimeMetricsInterval = runtimeMetricsInterval;
    (runtimeMetricsInterval as unknown as { unref?: () => void }).unref?.();
  }

  private startApplicationSocketLeaseInterval(): void {
    const interval = setInterval(() => {
      for (const ws of this.applicationSocketLease.listExpired()) {
        this.closePhysicalSocket({
          ws,
          logMessage: "Closing physical WebSocket with expired application lease",
        });
      }
    }, APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS);
    this.applicationSocketLeaseInterval = interval;
    (interval as unknown as { unref?: () => void }).unref?.();
  }

  // Main-loop stall visibility: terminal frames and agent traffic share one event
  // loop, so delay percentiles here are the ground truth for "the daemon is busy".
  private snapshotEventLoopDelay(): { p50Ms: number; p99Ms: number; maxMs: number } | null {
    const monitor = this.eventLoopDelayMonitor;
    if (!monitor) {
      return null;
    }
    const toMs = (nanoseconds: number): number => Math.round(nanoseconds / 1e5) / 10;
    const snapshot = {
      p50Ms: toMs(monitor.percentile(50)),
      p99Ms: toMs(monitor.percentile(99)),
      maxMs: toMs(monitor.max),
    };
    monitor.reset();
    return snapshot;
  }

  private verifyWsUpgrade(
    req: IncomingMessage,
    allowedOrigins: Set<string>,
    hostnames: HostnamesConfig | undefined,
    callback: (res: boolean, code?: number, message?: string) => void,
  ): void {
    if (this.connectionLifecycle !== "accepting") {
      callback(false, 503, "Server not ready");
      return;
    }

    const requestMetadata = extractSocketRequestMetadata(req);
    const origin = requestMetadata.origin;
    const requestHost = requestMetadata.host ?? null;
    if (requestHost && !isHostnameAllowed(requestHost, hostnames)) {
      this.incrementRuntimeCounter("hostRejected");
      this.logger.warn(
        { ...requestMetadata, host: requestHost },
        "Rejected connection from disallowed host",
      );
      callback(false, 403, "Host not allowed");
      return;
    }
    if (!origin || isDaemonOriginAllowed(origin, requestHost, allowedOrigins)) {
      callback(true);
    } else {
      this.incrementRuntimeCounter("originRejected");
      this.logger.warn({ ...requestMetadata, origin }, "Rejected connection from origin");
      callback(false, 403, "Origin not allowed");
    }
  }

  private bindAuthAndConfigListeners(
    providerSnapshotManager: ProviderSnapshotManager | undefined,
    speech: SpeechService | null | undefined,
  ): void {
    this.unsubscribePasswordChange = this.bindPasswordReloadListener();
    this.unsubscribeAccessChange = this.bindAccessChangeListener();
    this.unsubscribeSpeechReadiness =
      speech?.onReadinessChange((snapshot) => {
        this.publishSpeechReadiness(snapshot);
      }) ?? null;
    if (!providerSnapshotManager) {
      return;
    }
    const unsubscribeProviderConfig = attachMutableProviderConfigOwner({
      store: this.daemonConfigStore,
      providerSnapshotManager,
      updateProviderRegistry: (state) => this.agentManager.updateProviderRegistry(state),
    });
    const unsubscribeChange = this.daemonConfigStore.onChange((config) => {
      this.broadcastDaemonConfigChanged(config);
    });
    this.unsubscribeDaemonConfigChange = () => {
      unsubscribeProviderConfig();
      unsubscribeChange();
    };
  }

  private async attachAuthenticatedSocket(ws: WebSocket, request: IncomingMessage): Promise<void> {
    // Header validation is asynchronous. Buffer frames until the socket has a
    // pending hello handler so an eager client cannot lose its first message.
    ws.pause();
    try {
      // COMPAT(headerAuth): added in v0.9.1, remove after 2027-03-24.
      const protocol = extractWsBearerProtocol(request.headers["sec-websocket-protocol"]);
      const token =
        extractHttpBearerToken(request.headers.authorization) ?? extractWsBearerToken(protocol);
      const upgradeResult = await this.resolveWsUpgradeAdmission(ws, request, token);
      if (upgradeResult === "rejected") {
        return;
      }
      if (isOwnerSocket(request.socket)) this.ownerIpcSockets.add(ws);
      await this.attachSocket(ws, request, undefined, false, upgradeResult);
    } finally {
      ws.resume();
    }
  }

  private async resolveWsUpgradeAdmission(
    ws: WebSocket,
    request: IncomingMessage,
    token: string | null,
  ): Promise<SessionAdmission | UpgradeRefusal | null | "rejected"> {
    if (this.accessService) {
      const upgrade = await this.accessService.admitWsUpgrade({
        localIpc: isOwnerSocket(request.socket),
        bearerToken: token,
      });
      if (upgrade.kind === "rejected") {
        return { reason: upgrade.reason, throttled: upgrade.throttled };
      }
      return upgrade.kind === "admitted" ? upgrade.admission : null;
    }

    if (isOwnerSocket(request.socket)) {
      return { ...OWNER_SESSION_ADMISSION, authMethod: "local_credential" };
    }
    const password = this.passwordStore.getPasswordHash();
    if (!password || token === null) {
      return null;
    }
    const versionBefore = this.passwordStore.getVersion();
    const requestMetadata = extractSocketRequestMetadata(request);
    const verification = await this.passwordStore.verify(token);
    if (!verification.ok) {
      if (verification.throttled) {
        this.logger.warn(
          { ...requestMetadata, hasToken: true },
          "Throttled WebSocket connection due to password verification load",
        );
        ws.close(WS_CLOSE_TRY_AGAIN_LATER, "Too many password attempts");
        return "rejected";
      }
      this.logger.warn(
        { ...requestMetadata, hasToken: true },
        "Rejected WebSocket connection with invalid daemon password",
      );
      ws.close(WS_CLOSE_DAEMON_AUTH_FAILED, "Incorrect password");
      return "rejected";
    }
    if (this.passwordStore.getVersion() !== versionBefore && this.passwordStore.getPasswordHash()) {
      this.logger.warn(
        { ...requestMetadata, hasToken: true },
        "Rejected WebSocket connection after daemon password rotated during authentication",
      );
      ws.close(WS_CLOSE_DAEMON_AUTH_FAILED, "Incorrect password");
      return "rejected";
    }
    return {
      ...OWNER_SESSION_ADMISSION,
      authMethod: "header_bearer",
    };
  }

  public broadcast(message: WSOutboundMessage): void {
    // External setup producers (MCP and schedules) publish once, including when no
    // clients are connected. Session-owned observers perform the source routing.
    if (message.type === "session" && message.message.type === "workspace_setup_progress") {
      const { workspaceId, subscriptionId: _subscriptionId, ...snapshot } = message.message.payload;
      this.workspaceSetupObservation.publish(workspaceId, snapshot);
      return;
    }
    if (message.type === "session") {
      for (const connection of new Set(this.sessions.values())) {
        connection.session.publish(message.message);
      }
      return;
    }
    this.sendMessageToSockets(this.sessions.keys(), message);
  }

  public listSessions(): Session[] {
    return this.snapshotSessionConnections().map((connection) => connection.session);
  }

  public async publishWorkspaceUpdates(workspaceIds: Iterable<string>): Promise<void> {
    const ids = Array.from(workspaceIds);
    await Promise.all(
      this.listSessions().map(async (session) => {
        try {
          await session.emitWorkspaceUpdatesForExternalWorkspaceIds(ids);
        } catch (error) {
          this.logger.warn({ err: error }, "Failed to publish workspace updates");
        }
      }),
    );
  }

  public publishProjectUpdate(update: ProjectUpdate): void {
    for (const session of this.listSessions()) {
      void session
        .emitProjectUpdate(update)
        .catch((error) => this.logger.warn({ err: error }, "Failed to publish project update"));
    }
  }

  public publishScriptStatusUpdate(message: ScriptStatusUpdateMessage): void {
    for (const session of this.listSessions()) {
      session.emitServerMessage(message);
    }
  }

  public publishSpeechReadiness(readiness: SpeechReadinessSnapshot | null): void {
    this.updateServerCapabilities(buildServerCapabilities({ readiness }));
  }

  public updateServerCapabilities(capabilities: ServerCapabilities | null | undefined): void {
    const next = capabilities ?? undefined;
    if (areServerCapabilitiesEqual(this.serverCapabilities, next)) {
      return;
    }
    this.serverCapabilities = next;
    this.broadcastCapabilitiesUpdate();
  }

  public async attachExternalSocket(
    ws: WebSocketLike,
    metadata?: ExternalSocketMetadata,
    admission: SessionAdmission | null = null,
    initialHello?: WSHelloMessage,
  ): Promise<void> {
    if (metadata?.transport === "relay") {
      this.incrementRuntimeCounter("relayExternalSocketAttached");
    }
    await this.attachSocket(ws, undefined, metadata, false, admission, initialHello);
  }

  public describeHost(): PluginServerHost {
    return { id: this.serverId, label: this.hostLabel };
  }

  public async attachPluginSocket(
    pluginId: string,
    ws: WebSocketLike,
  ): Promise<{ closed: Promise<void> }> {
    const accountId = createPluginClientId(pluginId);
    const storedAccount = this.accessService?.ensureServiceAccount({
      id: accountId,
      label: pluginId,
      permissions: OWNER_PERMISSIONS,
      metadata: { pluginId },
    });
    if (storedAccount?.revokedAt !== undefined && storedAccount.revokedAt !== null) {
      throw new Error(`Plugin service account is revoked: ${accountId}`);
    }
    const permissions = storedAccount ? storedAccount.permissions : OWNER_PERMISSIONS;
    return this.attachRegisteredPluginSocket(
      ws,
      { kind: "service", pluginId },
      {
        principalId: accountId,
        accountId,
        accountLabel: pluginId,
        credentialId: null,
        permissions,
        authMethod: "plugin",
      },
    );
  }

  public async attachPluginScopedSocket(
    pluginId: string,
    caller: PluginScopedSessionIdentity,
    ws: WebSocketLike,
  ): Promise<{ closed: Promise<void> }> {
    const livePermissions = this.resolveScopedPermissions(caller);
    const liveScope = this.resolveScopedScope(caller);
    return this.attachRegisteredPluginSocket(
      ws,
      {
        kind: "caller",
        pluginId,
        parentSessionId: caller.parentSessionId,
        transport: caller.transport,
        permissionCeiling: caller.permissionCeiling,
        scope: liveScope,
      },
      {
        principalId: caller.principalId,
        accountId: caller.accountId,
        accountLabel: caller.accountLabel,
        credentialId: caller.credentialId,
        provenDevice: caller.provenDevice,
        authMethod: caller.authMethod,
        permissions: livePermissions,
        scope: liveScope,
      },
    );
  }

  private async attachRegisteredPluginSocket(
    ws: WebSocketLike,
    registration: PluginSocketRegistration,
    admission: SessionAdmission,
  ): Promise<{ closed: Promise<void> }> {
    if (this.connectionLifecycle === "stopping") {
      throw new Error(`Cannot attach plugin session while shutting down: ${registration.pluginId}`);
    }
    let resolve: () => void = () => undefined;
    const closed = new Promise<void>((finish) => {
      resolve = finish;
    });
    this.pluginSockets.set(ws, registration);
    this.pluginSocketCleanup.set(ws, resolve);
    try {
      await this.attachSocket(ws, undefined, undefined, true, admission);
    } catch (error) {
      this.pluginSockets.delete(ws);
      this.finishPluginSocketCleanup(ws);
      throw error;
    }
    return { closed };
  }

  public updatePrincipalPermissions(
    principalId: string,
    permissions: readonly DaemonPermission[],
  ): void {
    if (!permissions.includes("workspace.write")) {
      this.networkTunnel.revokePrincipal(principalId);
    }
    for (const [socket, link] of this.hostLinks) {
      if (this.sessions.get(socket)?.principalId === principalId) {
        link.close("permission_denied");
        this.hostLinks.delete(socket);
      }
    }
    for (const pending of this.pendingConnections.values()) {
      if (pending.admission?.principalId === principalId) {
        pending.admission = { ...pending.admission, permissions };
      }
    }
    for (const connection of this.snapshotSessionConnections()) {
      if (connection.principalId === principalId) {
        connection.session.setPermissions(
          intersectPermissions(permissions, connection.permissionCeiling),
        );
      }
    }
    this.connectedClientsNotifier.notify();
  }

  public prepareForShutdown(): void {
    this.connectionLifecycle = "stopping";
  }

  public beginAcceptingConnections(): void {
    if (this.connectionLifecycle === "starting") {
      this.connectionLifecycle = "accepting";
    }
  }

  /** An archived or removed workspace keeps no setup snapshot in daemon memory. */
  private forgetSetupOfInactiveWorkspaces(): (() => void) | null {
    return (
      this.workspaceRegistry.subscribeToMutations?.((mutation) => {
        if (mutation.kind === "archive" || mutation.kind === "remove") {
          this.workspaceSetupObservation.remove(mutation.workspaceId);
        }
      }) ?? null
    );
  }

  /** Imports receipts older daemons kept in JSON, before anything can create or send. */
  public async initializeReceiptStores(): Promise<void> {
    await this.messageReceipts.initialize();
    await this.creationService.initialize();
  }

  /** Stops receipt pruning. Must run before the database closes. */
  public closeReceiptStores(): void {
    this.messageReceipts.close();
    this.creationService.close();
  }

  public async close(): Promise<void> {
    this.prepareForShutdown();
    this.networkTunnel.close();
    this.agentQueue.close();
    this.archiveHeads.close();
    this.connectedClientsNotifier.close();
    await this.agentMessages.close();
    await this.connectedHosts.close();
    this.unsubscribeSpeechReadiness?.();
    this.unsubscribeSpeechReadiness = null;
    this.unsubscribeDaemonConfigChange?.();
    this.unsubscribeDaemonConfigChange = null;
    this.unsubscribePasswordChange?.();
    this.unsubscribePasswordChange = null;
    this.unsubscribeAccessChange?.();
    this.unsubscribeAccessChange = null;
    this.unsubscribeTerminalActivity?.();
    this.unsubscribeTerminalActivity = null;
    this.unsubscribeWorkspaceMutations?.();
    this.unsubscribeWorkspaceMutations = null;
    if (this.runtimeMetricsInterval) {
      clearInterval(this.runtimeMetricsInterval);
      this.runtimeMetricsInterval = null;
      this.suspendGapDetector.stop();
    }
    if (this.applicationSocketLeaseInterval) {
      clearInterval(this.applicationSocketLeaseInterval);
      this.applicationSocketLeaseInterval = null;
    }
    this.applicationSocketLease.clear();
    this.notifiedUnreadFinishAt.clear();
    this.flushRuntimeMetrics({ final: true });
    this.eventLoopDelayMonitor?.disable();
    this.eventLoopDelayMonitor = null;

    const uniqueConnections = this.snapshotSessionConnections();

    const pendingSockets = new Set<WebSocketLike>(this.pendingConnections.keys());
    for (const pending of this.pendingConnections.values()) {
      if (pending.helloTimeout) {
        clearTimeout(pending.helloTimeout);
        pending.helloTimeout = null;
      }
    }

    const cleanupPromises: Promise<void>[] = [];
    for (const connection of uniqueConnections) {
      if (connection.lifecycle === "reconnectable" && connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
        connection.externalDisconnectCleanupTimeout = null;
      }

      cleanupPromises.push(Promise.resolve(connection.session.cleanup()));
      for (const ws of connection.sockets) {
        cleanupPromises.push(this.closeSocketForShutdown(ws));
      }
    }

    for (const ws of pendingSockets) {
      cleanupPromises.push(this.closeSocketForShutdown(ws));
    }

    await Promise.all(cleanupPromises);
    this.closeReceiptStores();
    this.providerSnapshotManager.destroy();
    await this.checkoutDiffManager.dispose();
    await this.workspaceGitService.dispose();
    this.pendingConnections.clear();
    this.sessions.clear();
    this.socketIdentities.clear();
    this.externalSessionsByKey.clear();
    this.wss.close();
  }

  private async closeSocketForShutdown(ws: WebSocketLike): Promise<void> {
    if (ws.readyState === 3) return; // WebSocket.CLOSED

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => {
          try {
            ws.terminate?.();
            resolve();
          } catch (error) {
            reject(error);
          }
        }, SHUTDOWN_SOCKET_CLOSE_GRACE_MS);
        ws.once("close", () => resolve());
        ws.close();
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private sendToClient(ws: WebSocketLike, message: WSOutboundMessage): void {
    this.sendMessageToSockets([ws], message, true);
  }

  private sendMessageToSockets(
    sockets: Iterable<WebSocketLike>,
    message: WSOutboundMessage,
    reportRejection = false,
  ): void {
    const prepared = this.prepareJsonDelivery(sockets, message, reportRejection);
    if (!prepared) return;
    for (const ws of prepared.sockets) {
      this.sendFrameToClient(ws, prepared.payload, prepared.bytes, () => {
        this.runtimeMetrics.recordOutboundMessage(message, ws.bufferedAmount);
      });
    }
  }

  private prepareJsonDelivery(
    sockets: Iterable<WebSocketLike>,
    message: WSOutboundMessage,
    reportRejection: boolean,
  ): { sockets: WebSocketLike[]; payload: string; bytes: number } | null {
    const writableSockets = [...sockets].filter((ws) => {
      if (
        message.type === "session" &&
        this.sessions.get(ws)?.session.delivery.permits(ws, message.message) !== true
      ) {
        this.incrementRuntimeCounter("applicationJsonRejected");
        // Legacy broadcasts intentionally exclude modern sockets. Targeted failures are bugs.
        if (reportRejection)
          this.logger.warn(
            {
              messageType: message.message.type,
              status:
                message.message.type === "status" ? message.message.payload.status : undefined,
            },
            "ws_application_delivery_denied",
          );
        return false;
      }
      return this.ensureOutboundCapacity(ws, 0);
    });
    if (writableSockets.length === 0) {
      return null;
    }

    let payload: string;
    try {
      payload = JSON.stringify(message);
    } catch (err) {
      this.logger.warn({ err }, "ws_serialize_failed");
      return null;
    }

    return { sockets: writableSockets, payload, bytes: outboundFrameByteLength(payload) };
  }

  private sendHelloResponse(
    ws: WebSocketLike,
    connection: SessionConnection,
    hello: WSHelloMessage,
  ): void {
    // server_info goes out before chunking or a codec applies, as a plain text frame. The client
    // learns our support from it, so it cannot decode an encoded server_info, and the relay E2EE
    // downgrade check reads it as text. frame-compression.e2e.test.ts guards this.
    this.sendToClient(ws, this.createServerInfoMessage(connection));
    const transport = this.frameSocket(ws);
    transport.enabled = hello.capabilities?.[CLIENT_CAPS.binaryChunkingV1] === true;
    // COMPAT(frameCodecs): added in v0.20.0; older clients omit frame_codecs and stay uncompressed.
    const clientCodecs = hello.capabilities?.[CLIENT_CAPS.frameCodecs];
    transport.codec = Array.isArray(clientCodecs)
      ? this.frameCodecs.find((codec) => clientCodecs.includes(codec.id))
      : undefined;
  }

  private readonly frameCodecs: readonly FrameCodec[] = [createNodeDeflateRawCodec()];
  private readonly frameSockets = new WeakMap<WebSocketLike, FrameTransport>();

  private frameSocket(ws: WebSocketLike): FrameTransport {
    let transport = this.frameSockets.get(ws);
    if (!transport) {
      transport = new FrameTransport({
        frameBytes: ws.maxFrameBytes ?? 32 * 1024 * 1024,
        supportsConcurrentWrites: ws.supportsConcurrentWrites,
        onFailure: (err) =>
          this.closePhysicalSocket({
            ws,
            logMessage: "Closing physical WebSocket after outbound framing failure",
            logFields: { err },
          }),
        onProtocolError: () => {
          ws.close(1002, "Invalid frame transport");
        },
        send: (frame, waitForDrain) => {
          const params = {
            socket: ws,
            frame,
            onHighWater: () => this.closeAtOutboundHighWater(ws),
          };
          if (waitForDrain)
            return sendBoundedPhysicalFrameAndWait(params).then((sent) => {
              if (!sent) throw new Error("Source is closed");
              return undefined;
            });
          if (!sendBoundedPhysicalFrame(params)) throw new Error("Source is closed");
        },
        deliver: (frame) =>
          this.handleRawMessage(ws, typeof frame === "string" ? frame : Buffer.from(frame)),
      });
      this.frameSockets.set(ws, transport);
    }
    return transport;
  }

  private socketBufferedAmount(ws: WebSocketLike): number | null {
    const queued = this.frameSockets.get(ws)?.queuedByteLength ?? 0;
    if (typeof ws.bufferedAmount === "number") return ws.bufferedAmount + queued;
    return queued > 0 ? queued : null;
  }

  private sendSocketFrame(
    ws: WebSocketLike,
    frame: string | Uint8Array,
    bytes: number,
    waitForDrain = false,
  ): Promise<void> {
    const transport = this.frameSocket(ws);
    const admittedBytes = transport.isWriting
      ? bytes
      : Math.min(bytes, ws.maxFrameBytes ?? 32 * 1024 * 1024);
    if (!this.ensureOutboundCapacity(ws, admittedBytes))
      return Promise.reject(new Error("Source is closed"));
    return transport.send(frame, { waitForDrain, byteLength: bytes });
  }

  private async sendMessageToClientAndWait(
    ws: WebSocketLike,
    message: WSOutboundMessage,
  ): Promise<void> {
    const prepared = this.prepareJsonDelivery([ws], message, true);
    if (!prepared) throw new Error("Source message delivery unavailable");
    try {
      await this.sendSocketFrame(ws, prepared.payload, prepared.bytes, true);
      this.runtimeMetrics.recordOutboundMessage(message, ws.bufferedAmount);
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
      throw err;
    }
  }

  private sendBinaryToClient(ws: WebSocketLike, frame: Uint8Array, reportRejection = true): void {
    if (!this.sessions.get(ws)?.session.delivery.permitsBinary(ws, frame)) {
      this.incrementRuntimeCounter("applicationBinaryRejected");
      if (reportRejection)
        this.logger.warn({ bytes: frame.byteLength }, "ws_application_binary_delivery_denied");
      return;
    }
    this.sendFrameToClient(ws, frame, outboundFrameByteLength(frame), () => {
      this.runtimeMetrics.recordOutboundBinaryFrame(ws.bufferedAmount);
    });
  }

  private async sendBinaryToClientAndWait(ws: WebSocketLike, frame: Uint8Array): Promise<void> {
    if (!this.sessions.get(ws)?.session.delivery.permitsBinary(ws, frame)) {
      this.incrementRuntimeCounter("applicationBinaryRejected");
      this.logger.warn({ bytes: frame.byteLength }, "ws_application_binary_delivery_denied");
      return;
    }
    try {
      await this.sendSocketFrame(ws, frame, frame.byteLength, true);
      this.runtimeMetrics.recordOutboundBinaryFrame(ws.bufferedAmount);
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
      throw err;
    }
  }

  private sendFrameToClient(
    ws: WebSocketLike,
    frame: string | Uint8Array,
    frameBytes: number,
    recordSent: () => void,
  ): void {
    try {
      void this.sendSocketFrame(ws, frame, frameBytes).then(recordSent, (err) => {
        this.logger.warn({ err }, "ws_send_failed");
      });
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
    }
  }

  private ensureOutboundCapacity(ws: WebSocketLike, frameBytes: number): boolean {
    if (ws.readyState !== 1) return false;
    if (
      physicalSocketHasCapacity(
        { bufferedAmount: this.socketBufferedAmount(ws) ?? undefined },
        frameBytes,
      )
    )
      return true;

    this.closeAtOutboundHighWater(ws);
    return false;
  }

  private closeAtOutboundHighWater(ws: WebSocketLike): void {
    this.closePhysicalSocket({
      ws,
      logMessage: "Closing physical WebSocket at outbound high-water mark",
      logFields: {
        bufferedAmount: ws.bufferedAmount,
        maxBufferedBytes: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
      },
    });
  }

  private closePhysicalSocket(params: ClosePhysicalSocketParams): void {
    const { ws, logMessage, logFields } = params;
    this.applicationSocketLease.release(ws);
    if (ws.readyState !== 1) {
      return;
    }
    const identity = this.socketIdentities.get(ws);
    this.logger.warn(
      {
        ...(identity ? toConnectionLogFields(identity) : {}),
        ...logFields,
      },
      logMessage,
    );
    try {
      // A close frame queues behind application data, so it cannot enforce a
      // hard memory cutoff. Production transports expose terminate().
      if (ws.terminate) {
        ws.terminate();
      } else {
        ws.close();
      }
    } catch (err) {
      this.logger.warn(
        { err, ...(identity ? toConnectionLogFields(identity) : {}) },
        "ws_close_failed",
      );
    }
  }

  private sendToConnection(connection: SessionConnection, message: WSOutboundMessage): void {
    this.sendMessageToSockets(connection.sockets, message);
  }

  private sendBinaryToConnection(connection: SessionConnection, frame: Uint8Array): void {
    for (const ws of connection.sockets) {
      this.sendBinaryToClient(ws, frame, false);
    }
  }

  private async attachSocket(
    ws: WebSocketLike,
    request?: unknown,
    metadata?: ExternalSocketMetadata,
    allowDuringStartup = false,
    upgrade: SessionAdmission | UpgradeRefusal | null = null,
    initialHello?: WSHelloMessage,
  ): Promise<void> {
    if (
      this.connectionLifecycle === "stopping" ||
      (this.connectionLifecycle === "starting" && !allowDuringStartup)
    ) {
      try {
        ws.close(WS_CLOSE_SERVER_SHUTDOWN, "Server shutting down");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestMetadata = extractSocketRequestMetadata(request);
    const identity = createWebSocketConnectionIdentity(requestMetadata, metadata);
    if (requestMetadata.localEndpoint)
      this.socketLocalEndpoints.set(ws, requestMetadata.localEndpoint);
    this.socketIdentities.set(ws, identity);
    const connectionLogger = this.logger.child(toConnectionLogFields(identity));

    const pending: PendingConnection = {
      connectionLogger,
      helloTimeout: null,
      identity,
      admission: null,
      authenticating: false,
    };
    if (upgrade && "throttled" in upgrade) {
      pending.upgradeRefusal = upgrade;
    } else {
      pending.admission = upgrade;
    }
    const timeout = setTimeout(() => {
      if (this.pendingConnections.get(ws) !== pending) {
        return;
      }
      pending.helloTimeout = null;
      // A socket the upgrade refused closes as refused unless a saved sign-in is being proven.
      if (pending.upgradeRefusal && !pending.challengeState) {
        this.refuseUpgrade(ws, pending, pending.upgradeRefusal);
        return;
      }
      this.pendingConnections.delete(ws);
      pending.connectionLogger.warn(
        { ...toConnectionLogFields(identity), timeoutMs: HELLO_TIMEOUT_MS },
        "Closing connection due to missing hello",
      );
      try {
        ws.close(WS_CLOSE_HELLO_TIMEOUT, "Hello timeout");
      } catch {
        // ignore close errors
      }
    }, HELLO_TIMEOUT_MS);
    pending.helloTimeout = timeout;
    (timeout as unknown as { unref?: () => void }).unref?.();

    this.pendingConnections.set(ws, pending);
    this.incrementRuntimeCounter("connectedAwaitingHello");
    this.bindSocketHandlers(ws);

    pending.connectionLogger.info(
      {
        ...toConnectionLogFields(identity),
        totalPendingConnections: this.pendingConnections.size,
      },
      "Client connected; awaiting hello",
    );
    if (initialHello) await this.handleHelloSafely({ ws, message: initialHello, pending });
  }

  private createSessionConnection(params: {
    ws: WebSocketLike;
    clientId: string;
    clientType: WSHelloMessage["clientType"];
    clientInfo: NonNullable<WSHelloMessage["clientInfo"]> | null;
    servesHostLink: boolean;
    appVersion: string | null;
    clientCapabilities: Record<string, unknown> | null;
    connectionLogger: pino.Logger;
    lifecycle: HelloConnectionLifecycle;
    admission: SessionAdmission;
    identity: WebSocketConnectionIdentity;
  }): SessionConnection {
    const {
      ws,
      clientId,
      clientType,
      clientInfo,
      servesHostLink,
      appVersion,
      clientCapabilities,
      connectionLogger,
      lifecycle,
      admission,
      identity,
    } = params;
    let connection: SessionConnection | null = null;

    const session = this.createSocketSession({
      principalId: admission.principalId,
      pluginId: lifecycle.kind === "ephemeral-plugin" ? lifecycle.pluginId : undefined,
      accountId: admission.accountId,
      clientId,
      appVersion,
      clientCapabilities,
      permissions: admission.permissions,
      sourceId:
        lifecycle.kind === "ephemeral-plugin" && lifecycle.pluginScope === "service"
          ? `plugin:${lifecycle.pluginId}`
          : admission.principalId,
      connectionLogger,
      listConnectedClients: (options) =>
        this.listConnectedClientsForSession(connection?.session ?? null, options),
      observeConnectedClients: (listener) => this.connectedClientsNotifier.observe(listener),
      getSessionIdForTunnel: () => connection?.session.getSessionId(),
      getTunnelAdmission: () =>
        connection
          ? {
              credentialId: connection.credentialId ?? null,
              unprotected: connection.authMethod === "unprotected",
              viaRelay: this.connectionUsesRelayTransport(connection),
            }
          : undefined,
      getPasswordStatus: () => this.passwordStore.getStatus(),
      setDaemonPassword: (input) => {
        if (!connection) {
          throw new Error("Session connection is not initialized");
        }
        return this.handleSessionSetDaemonPassword(connection, input);
      },
      getAccessCallerContext: () => (connection ? this.accessCallerOf(connection) : {}),
      getAuditOrigin: () => (connection ? this.auditOriginOf(connection) : EMPTY_PLUGIN_ORIGIN),
      getPluginRpcCaller: () => {
        if (!connection) {
          throw new Error("Session connection is not initialized");
        }
        return this.pluginRpcCallerOf(connection);
      },
      onAccessSessionEvict: (caller, target) => this.evictAccessSessions(caller, target),
      onAccessSessionSetScope: (caller, sessionId, scope) =>
        this.setAccessSessionScope(caller, sessionId, scope),
      onAccessPolicyApplied: (event) => {
        if (!connection) {
          throw new Error("Session connection is not initialized");
        }
        this.adoptEnrolledCredential(connection, event.enrolledCredential);
        // The policy listener already started this change's eviction when the service emitted it.
        return this.latestPolicyEviction;
      },
      beforeAccessPolicyChange: (input) =>
        this.enforceAccessPolicyBefore({ kind: "policy", ...input }, connection ?? undefined),
      beforeAccessInvitationCreate: (input) =>
        this.enforceAccessInvitationBefore({ kind: "create", ...input }, connection ?? undefined),
      onMessage: (msg) => {
        if (!connection) {
          return;
        }
        this.sendToConnection(connection, wrapSessionMessage(msg));
      },
      onMessageToSource: async (source, msg) => {
        if (!connection || !connection.sockets.has(source as WebSocketLike)) {
          return;
        }
        await this.sendMessageToClientAndWait(source as WebSocketLike, wrapSessionMessage(msg));
      },
      onBinaryMessage: (frame) => {
        if (!connection) {
          return;
        }
        this.sendBinaryToConnection(connection, frame);
      },
      onBinaryMessageToSource: async (source, frame) => {
        if (!connection || !connection.sockets.has(source as WebSocketLike)) {
          throw new Error("File transfer source socket is no longer attached");
        }
        await this.sendBinaryToClientAndWait(source as WebSocketLike, frame);
      },
      getTransportBufferedAmount: (source) => {
        if (!connection) {
          return null;
        }
        if (source) return this.socketBufferedAmount(source as WebSocketLike);
        // Relay-attached sockets are a WebSocketLike that doesn't expose
        // bufferedAmount. Return null when no socket gives a signal so the
        // terminal fallback can't mistake "no signal" for "client keeping up";
        // a direct ws reports its real buffered bytes (0 when drained).
        let maxBuffered: number | null = null;
        for (const socket of connection.sockets) {
          const buffered = this.socketBufferedAmount(socket);
          if (buffered !== null) maxBuffered = Math.max(maxBuffered ?? 0, buffered);
        }
        return maxBuffered;
      },
      onLifecycleIntent: (intent) => {
        this.onLifecycleIntent?.(intent);
      },
      hubExecutionAgents: admission.hubExecutionAgents,
      hubRelationships: this.hubRelationships ?? undefined,
    });

    const base: SessionConnectionBase = {
      session,
      principalId: admission.principalId,
      accountId: admission.accountId,
      accountLabel: admission.accountLabel,
      credentialId: admission.credentialId,
      expiresAt: admission.expiresAt,
      expiryTimer: null,
      sessionMetadata: admission.sessionMetadata,
      provenDevice: admission.provenDevice,
      authMethod: admission.authMethod ?? "unprotected",
      hubExecutionAgents: admission.hubExecutionAgents,
      sessionKey: sessionConnectionKey(
        admission.principalId,
        clientId,
        admission.authMethod ?? "unprotected",
        admission.credentialId,
        admission.provenDevice,
      ),
      clientId,
      clientType,
      clientInfo,
      servesHostLink,
      appVersion,
      clientCapabilities,
      connectedAt: new Date().toISOString(),
      viaSessionId: this.socketViaSessionIds.get(ws) ?? null,
      lastIdentity: this.toConnectedClientIdentity(ws, identity),
      connectionLogger,
      sockets: new Set([ws]),
    };
    connection =
      lifecycle.kind === "ephemeral-plugin"
        ? {
            ...base,
            lifecycle: "ephemeral-plugin",
            pluginId: lifecycle.pluginId,
            pluginScope: lifecycle.pluginScope,
            ...(lifecycle.parentSessionId !== undefined
              ? { parentSessionId: lifecycle.parentSessionId }
              : {}),
            ...(lifecycle.transportOverride !== undefined
              ? { transportOverride: lifecycle.transportOverride }
              : {}),
          }
        : { ...base, lifecycle: "reconnectable", externalDisconnectCleanupTimeout: null };
    session.updateClientCapabilities(clientCapabilities, ws, appVersion);
    return connection;
  }

  private createSocketSession(options: SocketSessionOptions): Session {
    return new Session({
      accessService: this.accessService,
      getAccessCallerContext: options.getAccessCallerContext,
      getAuditOrigin: options.getAuditOrigin,
      getPluginRpcCaller: options.getPluginRpcCaller,
      onAccessSessionEvict: options.onAccessSessionEvict,
      onAccessSessionSetScope: options.onAccessSessionSetScope,
      onAccessPolicyApplied: options.onAccessPolicyApplied,
      beforeAccessPolicyChange: options.beforeAccessPolicyChange,
      beforeAccessInvitationCreate: options.beforeAccessInvitationCreate,
      connectedHosts: this.connectedHosts,
      tunnelManager: this.tunnelManager ?? undefined,
      mcpServer: this.mcpServer,
      getSourceLocalEndpoint: (source) => this.socketLocalEndpoints.get(source),
      isSourceLocalClient: (source) => this.isSourceLocalClient(source),
      sourceId: options.sourceId,
      browserToolsBroker: this.browserToolsBroker,
      clientId: options.clientId,
      pluginId: options.pluginId,
      principalId: options.principalId,
      appVersion: options.appVersion,
      clientCapabilities: options.clientCapabilities,
      permissions: options.permissions,
      onMessage: options.onMessage,
      onMessageToSource: options.onMessageToSource,
      onBinaryMessage: options.onBinaryMessage,
      onBinaryMessageToSource: options.onBinaryMessageToSource,
      getTransportBufferedAmount: options.getTransportBufferedAmount,
      onLifecycleIntent: options.onLifecycleIntent,
      logger: options.connectionLogger.child({ module: "session" }),
      publishWorkspaceArchiveUpdates: (workspaceIds) => this.publishWorkspaceUpdates(workspaceIds),
      onWorkspaceRecovered: async (workspace) => {
        await Promise.all(
          this.listSessions().map((activeSession) =>
            activeSession.refreshRecoveredWorkspaceForExternalMutation(workspace),
          ),
        );
      },
      publishScriptStatusUpdate: (message) => this.publishScriptStatusUpdate(message),
      downloadTokenStore: this.downloadTokenStore,
      createNetworkTunnelTicket: (permissions) =>
        this.networkTunnel.createTicket({
          principalId: options.principalId,
          permissions,
          sessionId: options.getSessionIdForTunnel?.(),
          admission: options.getTunnelAdmission?.(),
        }),
      pushNotifications: this.pushNotifications,
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      messageReceipts: this.messageReceipts,
      agentMessages: this.agentMessages,
      agentQueue: this.agentQueue,
      archiveHeads: this.archiveHeads,
      workspaceFileObserver: this.workspaceFileObserver,
      projectConfigStore: this.projectConfigStore,
      creationService: this.creationService,
      projectRegistry: this.projectRegistry,
      projectIconStore: this.projectIconStore,
      workspaceRegistry: this.workspaceRegistry,
      workspaceBaseBranch: this.workspaceBaseBranch,
      workspaceLabelService: this.workspaceLabelService ?? undefined,
      directorySync: this.directorySync,
      scheduleService: this.scheduleService,
      checkoutDiffManager: this.checkoutDiffManager,
      github: this.github,
      workspaceGitService: this.workspaceGitService,
      workspaceRuntimeStore: this.workspaceRuntimeStore,
      workspaceAutoName: this.workspaceAutoName,
      daemonConfigStore: this.daemonConfigStore,
      pluginRuntime: this.pluginRuntime,
      orchestrationSkills: this.orchestrationSkills,
      mcpBaseUrl: this.mcpBaseUrl,
      stt: () => this.speech?.resolveStt() ?? null,
      sttLanguage: this.speech?.resolveSttLanguage() ?? "en",
      tts: () => this.speech?.resolveTts() ?? null,
      speechModels: this.speech,
      terminalManager: this.terminalManager,
      providerSnapshotManager: this.providerSnapshotManager,
      hubExecutionAgents: options.hubExecutionAgents,
      hubRelationships: options.hubRelationships,
      scriptRuntimeStore: this.scriptRuntimeStore ?? undefined,
      workspaceSetupObservation: this.workspaceSetupObservation,
      workspaceSetupRuntime: this.workspaceSetupRuntime,
      workspaceArchiveOperations: this.workspaceArchiveOperations,
      createWorkspaceArchive: this.createWorkspaceArchive,
      onBranchChanged: this.onBranchChanged ?? undefined,
      getDaemonTcpPort: this.getDaemonTcpPort ?? undefined,
      getDaemonTcpHost: this.getDaemonTcpHost ?? undefined,
      resolveScriptHealth: this.resolveScriptHealth ?? undefined,
      voice: {
        turnDetection: () => this.speech?.resolveTurnDetection() ?? null,
      },
      voiceBridge: {
        registerVoiceSpeakHandler: (agentId, handler) => {
          if (this.voiceSpeakHandlers.has(agentId))
            throw new Error("Voice mode is already active for this agent");
          this.voiceSpeakHandlers.set(agentId, handler);
        },
        unregisterVoiceSpeakHandler: (agentId) => {
          this.voiceSpeakHandlers.delete(agentId);
        },
        registerVoiceCallerContext: (agentId, context) => {
          this.voiceCallerContexts.set(agentId, context);
        },
        unregisterVoiceCallerContext: (agentId) => {
          this.voiceCallerContexts.delete(agentId);
        },
      },
      dictation:
        this.dictation || this.speech
          ? {
              finalTimeoutMs: this.dictation?.finalTimeoutMs,
              stt: () => this.speech?.resolveDictationStt() ?? null,
              sttLanguage: this.speech?.resolveDictationSttLanguage(),
              getSpeechReadiness: () => this.speech!.getReadiness(),
            }
          : undefined,
      serverId: this.serverId,
      daemonVersion: this.daemonVersion,
      daemonRuntimeConfig: this.daemonRuntimeConfig,
      getWebSocketRuntimeMetrics: () => this.lastRuntimeMetricsSnapshot,
      listConnectedClients: options.listConnectedClients,
      observeConnectedClients: options.observeConnectedClients,
      getPasswordStatus: options.getPasswordStatus,
      setDaemonPassword: options.setDaemonPassword,
    });
  }

  private isSourceLocalClient(source?: object): boolean {
    if (!source) return false;
    const ws = source as WebSocketLike;
    if (this.socketViaSessionIds.has(ws) || ws instanceof VirtualHostSocket) return false;
    if (this.pluginSockets.has(ws)) return false;
    if (this.ownerIpcSockets.has(ws)) return true;
    const identity = this.socketIdentities.get(ws);
    if (!identity || identity.transport !== "direct" || identity.peer !== "loopback") {
      return false;
    }
    if (identity.proxyForwarded) return false;
    if (identity.host !== undefined && !isLoopbackHostHeader(identity.host)) return false;
    return true;
  }

  private toConnectedClientIdentity(
    ws: WebSocketLike,
    identity: WebSocketConnectionIdentity | undefined,
  ): ConnectedClientIdentity | null {
    if (!identity) return null;
    const localEndpoint = this.socketLocalEndpoints.get(ws);
    return {
      transport: identity.transport,
      peer: identity.peer,
      ...(identity.userAgent ? { userAgent: identity.userAgent } : {}),
      ...(identity.remoteAddress ? { remoteAddress: identity.remoteAddress } : {}),
      ...(localEndpoint ? { localEndpoint } : {}),
    };
  }

  private listConnectedClientsForSession(
    callerSession: Session | null,
    options?: { includeInternal?: boolean },
  ) {
    const allConnections = this.snapshotSessionConnections();

    const records: ConnectedClientRecord[] = [];
    for (const connection of allConnections) {
      let servesHostLink = connection.servesHostLink;
      let identity = connection.lastIdentity;
      let liveViaSessionId: string | null = null;
      for (const socket of connection.sockets) {
        if (this.hostLinks.has(socket)) servesHostLink = true;
        if (!liveViaSessionId) {
          liveViaSessionId = this.socketViaSessionIds.get(socket) ?? null;
        }
        const current = this.toConnectedClientIdentity(socket, this.socketIdentities.get(socket));
        if (current) identity = current;
      }
      const viaSessionId = connection.sockets.size > 0 ? liveViaSessionId : connection.viaSessionId;
      const liveAccountSummary =
        connection.accountId && this.accessService
          ? this.accessService.getAccountSummary(connection.accountId)
          : null;
      records.push({
        sessionId: connection.session.getSessionId(),
        clientId: connection.clientId,
        principalId: connection.principalId,
        ...(connection.accountId !== undefined
          ? {
              accountId: connection.accountId,
              accountLabel:
                liveAccountSummary?.label ??
                connection.accountLabel ??
                (connection.accountId === "owner" ? "Owner" : connection.accountId),
            }
          : {}),
        ...(connection.credentialId !== undefined ? { credentialId: connection.credentialId } : {}),
        authMethod: connection.authMethod,
        clientType: connection.clientType,
        clientInfo: connection.clientInfo,
        appVersion: connection.appVersion,
        permissions: connection.session.getPermissions(),
        connectedAt: connection.connectedAt,
        socketCount: connection.sockets.size,
        isCurrentSession: callerSession !== null && connection.session === callerSession,
        isEphemeralPlugin: connection.lifecycle === "ephemeral-plugin",
        pluginId: connection.lifecycle === "ephemeral-plugin" ? connection.pluginId : null,
        viaSessionId,
        servesHostLink,
        identity,
      });
    }

    return buildConnectedClientsSnapshot(records, {
      includeInternal: options?.includeInternal === true,
      isTailscaleEndpoint: (localEndpoint) =>
        this.daemonRuntimeConfig?.isTailscaleEndpoint?.(localEndpoint) === true,
    });
  }

  private clearPendingConnection(ws: WebSocketLike): PendingConnection | null {
    const pending = this.pendingConnections.get(ws);
    if (!pending) {
      return null;
    }
    if (pending.helloTimeout) {
      clearTimeout(pending.helloTimeout);
      pending.helloTimeout = null;
    }
    this.pendingConnections.delete(ws);
    return pending;
  }

  private async handleHello(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> {
    const { ws, message, pending } = params;

    const signsInWithSavedSignIn = this.signsInWithSavedSignIn(ws, message, pending);
    if (signsInWithSavedSignIn === null) {
      return;
    }
    if (pending.upgradeRefusal && !signsInWithSavedSignIn) {
      this.refuseUpgrade(ws, pending, pending.upgradeRefusal);
      return;
    }

    if (message.protocolVersion < 1) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn(
        {
          receivedProtocolVersion: message.protocolVersion,
          expectedProtocolVersion: WS_PROTOCOL_VERSION,
        },
        "Rejected hello due to protocol version mismatch",
      );
      await this.rejectHello(ws, message, { reason: "incompatible_protocol", accepts: [] });
      return;
    }

    // Admission can consume an invitation, so a hello that can never connect is refused first.
    if (!this.hasAcceptableClientId(ws, message, pending)) {
      return;
    }

    pending.authenticating = true;
    if (
      pending.admission &&
      (signsInWithSavedSignIn ||
        this.accessService?.helloSupersedesUpgrade(pending.admission, message))
    ) {
      pending.admission = null;
    }
    if (!pending.admission) {
      const admissionStatus = await this.admitPendingHello(
        ws,
        message,
        pending,
        signsInWithSavedSignIn,
      );
      if (admissionStatus !== "admitted") {
        return;
      }
    }

    const finalizing = this.finalizeHello({ ws, message, pending });
    if (finalizing) await finalizing;
  }

  /**
   * Whether this `hello` signs in with a saved sign-in although the device sent a host password, on
   * the upgrade or in `hello`. The saved sign-in wins whatever the password was. An invitation is
   * redeemed instead. `null` when the lookup failed and the socket is closed.
   */
  private signsInWithSavedSignIn(
    ws: WebSocketLike,
    hello: WSHelloMessage,
    pending: PendingConnection,
  ): boolean | null {
    const sentHostPassword =
      pending.upgradeRefusal !== undefined ||
      pending.admission?.authMethod === "header_bearer" ||
      (pending.admission === null && hello.auth?.kind === "password");
    if (
      !sentHostPassword ||
      hello.invite !== undefined ||
      hello.device === undefined ||
      hello.capabilities?.[CLIENT_CAPS.deviceAuth] !== true
    ) {
      return false;
    }
    return this.findSavedSignIn(ws, pending, hello.device.publicKeyB64);
  }

  /** `null` when the store could not answer, after closing the socket for the host's own fault. */
  private findSavedSignIn(
    ws: WebSocketLike,
    pending: PendingConnection,
    publicKeyB64: string,
  ): boolean | null {
    try {
      return this.accessService?.hasSavedSignIn(publicKeyB64) === true;
    } catch (error) {
      this.closeForInternalError(ws, pending, error);
      return null;
    }
  }

  /** Whether the host password a device sent, on the upgrade or in `hello`, would let it in. */
  private async hostPasswordLetsIn(
    hello: WSHelloMessage,
    pending: PendingConnection,
  ): Promise<boolean> {
    if (pending.upgradeRefusal) return false;
    // Then the upgrade accepted the one it read.
    if (hello.auth?.kind !== "password") return true;
    // A host without a password verifies anything, but no password is what let a device in there.
    if (!this.passwordStore.getPasswordHash()) return false;
    return (await this.passwordStore.verify(hello.auth.password)).ok;
  }

  private refuseUpgrade(
    ws: WebSocketLike,
    pending: PendingConnection,
    refusal: UpgradeRefusal,
  ): void {
    this.clearPendingConnection(ws);
    pending.connectionLogger.warn(
      { hasToken: true },
      refusal.throttled
        ? "Throttled WebSocket connection due to password verification load"
        : "Rejected WebSocket upgrade with invalid credentials",
    );
    try {
      ws.close(
        refusal.throttled ? WS_CLOSE_TRY_AGAIN_LATER : WS_CLOSE_DAEMON_AUTH_FAILED,
        refusal.reason,
      );
    } catch {
      // The transport may already be closed.
    }
  }

  private hasAcceptableClientId(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
  ): boolean {
    const clientId = message.clientId.trim();
    if (clientId.length === 0) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn("Rejected hello with empty clientId");
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return false;
    }

    const pluginRegistration = this.pluginSockets.get(ws);
    if (pluginRegistration?.kind === "caller") {
      return true;
    }
    const expectedPluginClientId =
      pluginRegistration?.kind === "service"
        ? createPluginClientId(pluginRegistration.pluginId)
        : null;
    if (
      (expectedPluginClientId !== null && clientId !== expectedPluginClientId) ||
      (expectedPluginClientId === null && isPluginClientId(clientId))
    ) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn({ clientId }, "Rejected reserved plugin clientId");
      ws.close(WS_CLOSE_INVALID_HELLO, "Invalid plugin clientId");
      return false;
    }
    return true;
  }

  private findReconnectableSession(
    pluginRegistration: PluginSocketRegistration | undefined,
    sessionKey: string,
  ): ReconnectableSessionConnection | undefined {
    return pluginRegistration ? undefined : this.externalSessionsByKey.get(sessionKey);
  }

  private finalizeHello(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> | void {
    const { ws, message, pending } = params;
    const clientId = message.clientId.trim();
    const pluginRegistration = this.pluginSockets.get(ws);
    const isCallerScopedPlugin = pluginRegistration?.kind === "caller";

    const admitted = applySessionPermissionCeiling(
      pending.admission,
      isCallerScopedPlugin ? undefined : message.sessionPermissions,
    );
    pending.admission = admitted;
    pending.identity.clientId = clientId;
    if (message.appVersion) {
      pending.identity.appVersion = message.appVersion;
    }
    const sessionKey = sessionConnectionKey(
      admitted.principalId,
      clientId,
      admitted.authMethod ?? "unprotected",
      admitted.credentialId,
      admitted.provenDevice,
    );
    const needsAdmitCheck =
      Boolean(this.pluginRuntime?.checkAccessAdmitBefore) &&
      (this.pluginRuntime?.needsAdmissionCheck?.() ?? true);
    const shouldCheckAdmit =
      !pluginRegistration && admitted.authMethod !== "local_credential" && needsAdmitCheck;
    if (!shouldCheckAdmit) {
      this.finishFinalizeHello({
        ws,
        message,
        pending,
        admitted,
        pluginRegistration,
        isCallerScopedPlugin,
        clientId,
        sessionKey,
      });
      return;
    }
    const existingBeforeAdmit = this.findReconnectableSession(pluginRegistration, sessionKey);
    return this.admitAndFinishFinalizeHello({
      ws,
      message,
      pending,
      admitted,
      existingBeforeAdmit,
      pluginRegistration,
      isCallerScopedPlugin,
      clientId,
      sessionKey,
    });
  }

  private async admitAndFinishFinalizeHello(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    admitted: SessionAdmission;
    existingBeforeAdmit: ReconnectableSessionConnection | undefined;
    pluginRegistration: PluginSocketRegistration | undefined;
    isCallerScopedPlugin: boolean;
    clientId: string;
    sessionKey: string;
  }): Promise<void> {
    const finalAdmitted = await this.applyAccessAdmitBefore(
      params.ws,
      params.message,
      params.pending,
      params.admitted,
      params.existingBeforeAdmit !== undefined,
      params.existingBeforeAdmit?.session.getSessionId(),
    );
    if (!finalAdmitted) return;
    this.finishFinalizeHello({ ...params, admitted: finalAdmitted });
  }

  private finishFinalizeHello(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    admitted: SessionAdmission;
    pluginRegistration: PluginSocketRegistration | undefined;
    isCallerScopedPlugin: boolean;
    clientId: string;
    sessionKey: string;
  }): void {
    const {
      ws,
      message,
      pending,
      admitted: finalAdmitted,
      pluginRegistration,
      isCallerScopedPlugin,
      clientId,
      sessionKey,
    } = params;
    pending.admission = finalAdmitted;
    this.clearPendingConnection(ws);
    const existing = this.findReconnectableSession(pluginRegistration, sessionKey);
    if (existing) {
      this.resumeSession({ ws, message, pending, existing });
      return;
    }

    const connectionLogger = pending.connectionLogger.child({ clientId });
    this.incrementRuntimeCounter("helloNew");
    const connection = this.createSessionConnection({
      ws,
      clientId,
      clientType: message.clientType,
      clientInfo: message.clientInfo ?? null,
      servesHostLink: message.hostLink === true,
      appVersion: message.appVersion ?? null,
      clientCapabilities: message.capabilities ?? null,
      connectionLogger,
      lifecycle: resolveHelloLifecycle(pluginRegistration),
      admission: finalAdmitted,
      identity: pending.identity,
    });
    this.applyInitialSessionPolicy(connection, finalAdmitted, pluginRegistration, message);
    connection.session.setRouted(message.routed === true);
    this.assignHostSource(
      connection,
      message,
      finalAdmitted.principalId,
      pluginRegistration?.kind === "service" ? pluginRegistration.pluginId : undefined,
    );
    this.sessions.set(ws, connection);
    if (connection.lifecycle === "reconnectable") {
      this.externalSessionsByKey.set(sessionKey, connection);
    }
    pending.identity.sessionId = connection.session.getSessionId();
    this.sendHelloResponse(ws, connection, message);
    this.connectedClientsNotifier.notify();
    if (!isCallerScopedPlugin) {
      this.emitAdmitAuditHook({
        outcome: "admitted",
        authMethod: finalAdmitted.authMethod ?? "unprotected",
        sessionId: connection.session.getSessionId(),
        credentialId: finalAdmitted.credentialId ?? null,
        resumed: false,
        accountId: finalAdmitted.accountId,
        origin: this.auditOriginOf(connection),
      });
    }
    connection.connectionLogger.info(
      {
        ...toConnectionLogFields(pending.identity),
        resumed: false,
        totalSessions: this.sessions.size,
      },
      "Client connected via hello",
    );
  }

  private applyInitialSessionPolicy(
    connection: SessionConnection,
    admission: SessionAdmission,
    pluginRegistration: PluginSocketRegistration | undefined,
    message: WSHelloMessage,
  ): void {
    const isCallerScopedPlugin = pluginRegistration?.kind === "caller";
    connection.pluginPermissionCeiling = isCallerScopedPlugin
      ? undefined
      : admission.permissionCeiling;
    connection.permissionCeiling = isCallerScopedPlugin
      ? pluginRegistration.permissionCeiling
      : intersectOptionalCeilings(message.sessionPermissions, connection.pluginPermissionCeiling);
    connection.session.setPermissions(
      intersectPermissions(admission.permissions, connection.permissionCeiling),
    );
    connection.pluginSessionScope = isCallerScopedPlugin ? undefined : admission.scope;
    connection.session.setScope(isCallerScopedPlugin ? pluginRegistration.scope : admission.scope);
    this.scheduleSessionExpiry(connection);
  }

  private handleHelloSafely(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> {
    return this.handleHello(params).catch((error: unknown) => {
      try {
        this.handleRawMessageError({
          ws: params.ws,
          data: "",
          error,
          log: params.pending.connectionLogger,
        });
      } catch {
        // The error reporter must not turn a connection failure into a process failure.
      } finally {
        try {
          params.ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
        } catch {
          // The transport may already be closed.
        }
      }
    });
  }

  private acceptsForHelloRejection(reason: string): string[] {
    if (this.accessService) {
      return this.accessService.acceptedAuthMethods(reason);
    }
    return reason === "password_required" || reason === "incorrect_password" ? ["password"] : [];
  }

  private async handleHelloResolutionRejection(
    ws: WebSocketLike,
    hello: WSHelloMessage,
    rejection: {
      reason: string;
      message?: string;
      authMethod?: PluginAccessAuthMethod;
      action?: HelloRejectedAction;
    },
  ): Promise<void> {
    if (rejection.reason === "throttled") {
      this.closeThrottledHello(ws);
      return;
    }
    await this.rejectHello(ws, hello, {
      reason: rejection.reason,
      accepts: this.acceptsForHelloRejection(rejection.reason),
      message: rejection.message,
      ...(rejection.authMethod !== undefined ? { authMethod: rejection.authMethod } : {}),
      ...(rejection.action !== undefined ? { action: rejection.action } : {}),
    });
  }

  private classifyAccessTransport(identity: WebSocketConnectionIdentity): PluginAccessTransport {
    if (identity.transport === "relay") return "relay";
    if (
      identity.localEndpoint &&
      this.daemonRuntimeConfig?.isTailscaleEndpoint?.(identity.localEndpoint) === true
    ) {
      return "tailscale";
    }
    return "direct";
  }

  private buildPluginAccessConnection(
    message: WSHelloMessage,
    identity: WebSocketConnectionIdentity,
  ): PluginAccessConnection {
    return {
      transport: this.classifyAccessTransport(identity),
      peer: identity.peer,
      ...(identity.remoteAddress ? { remoteAddress: identity.remoteAddress } : {}),
      ...(identity.host ? { host: identity.host } : {}),
      ...(identity.origin ? { origin: identity.origin } : {}),
      ...(identity.userAgent ? { userAgent: identity.userAgent } : {}),
      ...(identity.headers ? { headers: identity.headers } : {}),
      ...(message.auth?.kind === "plugin"
        ? {
            auth: {
              kind: "plugin" as const,
              ...(message.auth.pluginId !== undefined ? { pluginId: message.auth.pluginId } : {}),
              ...(message.auth.payload !== undefined ? { payload: message.auth.payload } : {}),
            },
          }
        : {}),
      clientId: message.clientId.trim(),
      clientType: message.clientType,
    };
  }

  private canTryPluginAccessAuthenticator(ws: WebSocketLike, message: WSHelloMessage): boolean {
    if (
      !this.pluginRuntime?.authenticateAccess ||
      !this.accessService ||
      this.pluginSockets.has(ws)
    ) {
      return false;
    }
    if (message.auth?.kind === "plugin") return true;
    return message.auth?.kind !== "password" && message.invite === undefined;
  }

  private async tryPluginAccessAuthenticator(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
    shown: { hello: WSHelloMessage; identity: WebSocketConnectionIdentity } = {
      hello: message,
      identity: pending.identity,
    },
  ): Promise<"admitted" | "rejected" | "abstain"> {
    if (!this.canTryPluginAccessAuthenticator(ws, shown.hello)) return "abstain";
    const outcome = await authenticateAndResolve({
      connection: this.buildPluginAccessConnection(shown.hello, shown.identity),
      authenticate: (conn) => this.pluginRuntime!.authenticateAccess!(conn),
      resolveIdentity: (identity) =>
        this.accessService!.resolvePluginAuthenticatedAccount(identity),
      requireMatch: message.auth?.kind === "plugin",
    });
    if (this.pendingConnections.get(ws) !== pending) return "rejected";
    if (outcome.kind === "abstain") return "abstain";
    if (outcome.kind === "rejected") {
      // An upgrade that refused the device stays the answer unless someone lets it in.
      if (pending.upgradeRefusal) {
        this.refuseUpgrade(ws, pending, pending.upgradeRefusal);
      } else {
        await this.rejectPendingHello(ws, message, outcome);
      }
      return "rejected";
    }
    pending.upgradeRefusal = undefined;
    pending.admission = outcome.admission;
    return "admitted";
  }

  /**
   * A saved sign-in does not take a device past the authenticators on the strength of a password
   * that did not let it in. They are asked first, as if it had sent none.
   */
  private async authenticateSavedSignIn(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
  ): Promise<"admitted" | "rejected" | "abstain"> {
    if (await this.hostPasswordLetsIn(message, pending)) return "abstain";
    if (this.pendingConnections.get(ws) !== pending) return "rejected";
    return this.tryPluginAccessAuthenticator(
      ws,
      message,
      pending,
      withoutHostPassword(message, pending.identity),
    );
  }

  private async rejectPendingHello(
    ws: WebSocketLike,
    message: WSHelloMessage,
    rejection: Parameters<VoiceAssistantWebSocketServer["handleHelloResolutionRejection"]>[2],
  ): Promise<void> {
    this.clearPendingConnection(ws);
    await this.handleHelloResolutionRejection(ws, message, rejection);
  }

  private async applyAccessAdmitBefore(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
    admitted: SessionAdmission,
    resumed: boolean,
    sessionId?: string,
  ): Promise<SessionAdmission | null> {
    const authMethod = admitted.authMethod ?? "unprotected";
    const accessService = this.accessService;
    const finalized = await runAccessAdmission({
      authMethod,
      transport: this.classifyAccessTransport(pending.identity),
      originTransport: pending.identity.transport === "relay" ? "relay" : "direct",
      sessionId,
      credentialId: admitted.credentialId ?? null,
      resumed,
      accountId: admitted.accountId,
      permissions: admitted.permissions,
      permissionCeiling: admitted.permissionCeiling,
      scope: admitted.scope,
      expiresAt: admitted.expiresAt,
      sessionMetadata: admitted.sessionMetadata,
      checkAccessAdmitBefore: this.pluginRuntime?.checkAccessAdmitBefore
        ? (request, context) => this.pluginRuntime!.checkAccessAdmitBefore!(request, context)
        : undefined,
      resolveActorAccount: (id) => resolvePluginActorAccount(accessService, id),
      refresh: accessService ? (params) => accessService.refreshAdmission(params) : undefined,
      isCancelled: () => this.pendingConnections.get(ws) !== pending,
    });
    if (!finalized) return null;
    if (finalized.kind === "rejected") {
      await this.rejectPendingHello(ws, message, finalized);
      return null;
    }
    return {
      ...admitted,
      permissions: finalized.permissions,
      ...(finalized.permissionCeiling !== undefined
        ? { permissionCeiling: finalized.permissionCeiling }
        : {}),
      ...(finalized.scope !== undefined ? { scope: finalized.scope } : {}),
      ...(finalized.accountLabel !== undefined ? { accountLabel: finalized.accountLabel } : {}),
      ...(finalized.expiresAt !== undefined ? { expiresAt: finalized.expiresAt } : {}),
      ...(finalized.sessionMetadata !== undefined
        ? { sessionMetadata: finalized.sessionMetadata }
        : {}),
    };
  }

  private scheduleSessionExpiry(connection: SessionConnection): void {
    if (connection.expiryTimer) {
      clearTimeout(connection.expiryTimer);
      connection.expiryTimer = null;
    }
    if (connection.expiresAt === undefined) return;
    const remainingMs = connection.expiresAt - Date.now();
    if (remainingMs <= 0) {
      void this.evictConnections([connection], {
        closeReason: "Session expired",
        logReason: "Session evicted after expiry elapsed",
        auditReason: "evicted",
        broadcastServerInfo: false,
      });
      return;
    }
    const MAX_TIMEOUT_MS = 2_147_483_647;
    const delayMs = Math.min(remainingMs, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      connection.expiryTimer = null;
      this.scheduleSessionExpiry(connection);
    }, delayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    connection.expiryTimer = timer;
  }

  private async enforceAccessPolicyBefore(
    request: PluginAccessPolicyChangeRequest,
    connection: SessionConnection | undefined,
  ): Promise<void> {
    if (!this.pluginRuntime?.checkAccessPolicyBefore) {
      return;
    }
    const combined = await this.pluginRuntime.checkAccessPolicyBefore(request, {
      account: resolvePluginActorAccount(this.accessService, connection?.accountId),
      origin: connection ? this.auditOriginOf(connection) : EMPTY_PLUGIN_ORIGIN,
    });
    if (!combined.allowed) {
      throw new AccessError("policy_denied", combined.message);
    }
  }

  private async enforceAccessInvitationBefore(
    request: PluginAccessInvitationRequest,
    connection: SessionConnection | undefined,
  ): Promise<void> {
    if (!this.pluginRuntime?.checkAccessInvitationBefore) {
      return;
    }
    const combined = await this.pluginRuntime.checkAccessInvitationBefore(request, {
      account: resolvePluginActorAccount(this.accessService, connection?.accountId),
      origin: connection ? this.auditOriginOf(connection) : EMPTY_PLUGIN_ORIGIN,
    });
    if (!combined.allowed) {
      throw new AccessError("policy_denied", combined.message);
    }
  }

  private async checkInvitationRedeemAllowed(invitation: {
    targetKind: "existing_account" | "new_account";
    targetAccountId: string | null;
  }): Promise<{ allowed: true } | { allowed: false; message: string }> {
    if (!this.pluginRuntime?.checkAccessInvitationBefore) {
      return { allowed: true };
    }
    return this.pluginRuntime.checkAccessInvitationBefore(
      {
        kind: "redeem",
        targetKind: invitation.targetKind,
        targetAccountId: invitation.targetAccountId,
      },
      { account: SYSTEM_PLUGIN_ACCOUNT, origin: EMPTY_PLUGIN_ORIGIN },
    );
  }

  private async admitPendingHello(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
    signsInWithSavedSignIn: boolean,
  ): Promise<"admitted" | "challenged" | "rejected"> {
    if (pending.admission) return "admitted";
    try {
      const passwordVersionBefore = this.passwordStore.getVersion();
      const pluginAuthResult = signsInWithSavedSignIn
        ? await this.authenticateSavedSignIn(ws, message, pending)
        : await this.tryPluginAccessAuthenticator(ws, message, pending);
      if (pluginAuthResult !== "abstain") {
        return pluginAuthResult;
      }
      if (message.device !== undefined && this.accessService) {
        return await this.issuePendingDeviceChallenge(ws, message, pending, passwordVersionBefore);
      }
      if (this.accessService) {
        return await this.resolveAccessHello(ws, message, pending);
      }
      return await this.resolveLegacySessionHello(ws, message, pending, passwordVersionBefore);
    } catch (error) {
      this.closeForInternalError(ws, pending, error);
      return "rejected";
    }
  }

  /** An internal failure says nothing about the credential, so it is not a rejection reason. */
  private closeForInternalError(
    ws: WebSocketLike,
    pending: PendingConnection,
    error: unknown,
  ): void {
    pending.connectionLogger.error({ err: error }, "Failed to resolve hello credential");
    if (this.pendingConnections.get(ws) !== pending) {
      return;
    }
    this.clearPendingConnection(ws);
    try {
      ws.close(WS_CLOSE_INTERNAL_ERROR, "Internal error");
    } catch {
      // The transport may already be closed.
    }
  }

  private async issuePendingDeviceChallenge(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
    passwordVersionBefore: number,
  ): Promise<"challenged" | "rejected"> {
    if (!this.accessService || !message.device) {
      return "rejected";
    }
    if (message.capabilities?.[CLIENT_CAPS.deviceAuth] !== true) {
      this.clearPendingConnection(ws);
      await this.rejectHello(ws, message, {
        reason: "invalid_credential",
        accepts: this.acceptsForHelloRejection("invalid_credential"),
        message: "device_auth capability is required when sending device credentials",
      });
      return "rejected";
    }
    if (!isValidEd25519PublicKeyB64(message.device.publicKeyB64)) {
      this.clearPendingConnection(ws);
      await this.rejectHello(ws, message, {
        reason: "invalid_credential",
        accepts: this.acceptsForHelloRejection("invalid_credential"),
        message: "Invalid device public key",
      });
      return "rejected";
    }
    const challenge = this.accessService.createChallenge();
    pending.challengeState = {
      hello: message,
      challenge,
      device: {
        alg: "ed25519",
        publicKeyB64: message.device.publicKeyB64,
        label: sanitizeClientDisplayText(message.device.label, 128) ?? message.clientType,
        clientType: message.clientType,
      },
      passwordVersionBefore,
    };
    pending.authenticating = false;
    const challengeFrame: WSHelloChallengeMessage = {
      type: "hello.challenge",
      nonce: challenge.nonce,
      daemonPublicKeyB64: challenge.daemonPublicKeyB64,
      serverId: this.serverId,
    };
    await ws.send(JSON.stringify(challengeFrame));
    return "challenged";
  }

  private async resolveAccessHello(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
  ): Promise<"admitted" | "rejected"> {
    const accessService = this.accessService;
    if (!accessService) {
      return "rejected";
    }
    const resolution = await accessService.resolveHello({
      hello: message,
      transport: pending.identity.transport === "relay" ? "relay" : "direct",
      beforeInvitationRedeem: (invitation) => this.checkInvitationRedeemAllowed(invitation),
    });
    if (this.pendingConnections.get(ws) !== pending) return "rejected";
    if (resolution.kind === "rejected") {
      this.clearPendingConnection(ws);
      await this.handleHelloResolutionRejection(ws, message, resolution);
      return "rejected";
    }
    pending.admission = resolution.admission;
    return "admitted";
  }

  private async resolveLegacySessionHello(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
    passwordVersionBefore: number,
  ): Promise<"admitted" | "rejected"> {
    const resolved = await resolveSessionAdmission({
      credential: message.auth,
      passwordHash: this.passwordStore.getPasswordHash(),
      verifyPassword: (candidate) => this.passwordStore.verify(candidate),
    });
    if (this.pendingConnections.get(ws) !== pending) return "rejected";
    if ("rejection" in resolved) {
      this.clearPendingConnection(ws);
      await this.handleHelloResolutionRejection(ws, message, { reason: resolved.rejection });
      return "rejected";
    }
    if (
      resolved.admission.authMethod !== "local_credential" &&
      resolved.admission.authMethod !== "hub" &&
      this.passwordStore.getVersion() !== passwordVersionBefore &&
      this.passwordStore.getPasswordHash()
    ) {
      this.clearPendingConnection(ws);
      await this.rejectHello(ws, message, {
        reason: message.auth ? "incorrect_password" : "password_required",
        accepts: ["password"],
      });
      return "rejected";
    }
    pending.admission = resolved.admission;
    return "admitted";
  }

  private handleHelloProofSafely(params: {
    ws: WebSocketLike;
    proof: WSHelloProofMessage;
    challengeState: PendingChallengeState;
    pending: PendingConnection;
  }): Promise<void> {
    return this.handleHelloProof(params).catch((error: unknown) => {
      try {
        this.handleRawMessageError({
          ws: params.ws,
          data: "",
          error,
          log: params.pending.connectionLogger,
        });
      } catch {
        // The error reporter must not turn a connection failure into a process failure.
      } finally {
        try {
          params.ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello.proof");
        } catch {
          // The transport may already be closed.
        }
      }
    });
  }

  private async handleHelloProof(params: {
    ws: WebSocketLike;
    proof: WSHelloProofMessage;
    challengeState: PendingChallengeState;
    pending: PendingConnection;
  }): Promise<void> {
    const { ws, proof, challengeState, pending } = params;
    const accessService = this.accessService;
    if (!accessService) {
      this.clearPendingConnection(ws);
      ws.close(WS_CLOSE_INVALID_HELLO, "Device authentication is not configured");
      return;
    }

    const verified = accessService.verifyChallengeProof({
      challenge: challengeState.challenge,
      publicKeyB64: challengeState.device.publicKeyB64,
      signatureB64: proof.signatureB64,
    });
    if (this.pendingConnections.get(ws) !== pending) {
      return;
    }
    if (!verified) {
      this.clearPendingConnection(ws);
      await this.rejectHello(ws, challengeState.hello, {
        reason: "invalid_credential",
        accepts: this.acceptsForHelloRejection("invalid_credential"),
        message: "Device signature verification failed",
        authMethod: "device_key",
      });
      return;
    }

    // Only a sign-in that still stands overrides the upgrade's refusal. One revoked while the proof
    // was in flight must not fall through to a password.
    if (pending.upgradeRefusal) {
      const stillSignedIn = this.findSavedSignIn(ws, pending, challengeState.device.publicKeyB64);
      if (stillSignedIn === null) {
        return;
      }
      if (!stillSignedIn) {
        this.refuseUpgrade(ws, pending, pending.upgradeRefusal);
        return;
      }
    }

    const resolution = await accessService.resolveHello({
      hello: challengeState.hello,
      transport: pending.identity.transport === "relay" ? "relay" : "direct",
      provenDevice: challengeState.device,
      beforeInvitationRedeem: (invitation) => this.checkInvitationRedeemAllowed(invitation),
    });
    if (this.pendingConnections.get(ws) !== pending) {
      return;
    }
    if (resolution.kind === "rejected") {
      this.clearPendingConnection(ws);
      await this.handleHelloResolutionRejection(ws, challengeState.hello, resolution);
      return;
    }
    // A saved sign-in does not rest on the password, so a change during the handshake is not a reason.
    if (
      resolution.admission.authMethod !== "device_key" &&
      this.passwordStore.getVersion() !== challengeState.passwordVersionBefore &&
      this.passwordStore.getPasswordHash() &&
      challengeState.hello.auth !== undefined
    ) {
      this.clearPendingConnection(ws);
      await this.rejectHello(ws, challengeState.hello, {
        reason: "incorrect_password",
        accepts: ["password"],
        authMethod: "password",
      });
      return;
    }
    pending.admission = resolution.admission;
    await this.finalizeHello({ ws, message: challengeState.hello, pending });
  }

  private closeThrottledHello(ws: WebSocketLike): void {
    try {
      ws.close(WS_CLOSE_TRY_AGAIN_LATER, "Too many password attempts");
    } catch {
      // Ignore a transport that closed while the rejection was sent.
    }
  }

  private async rejectHello(
    ws: WebSocketLike,
    hello: WSHelloMessage,
    rejection: HelloRejectionSpec,
  ): Promise<void> {
    const frame = formatHelloRejectedFrame(hello, rejection);
    if (frame) {
      try {
        await ws.send(JSON.stringify(frame));
      } catch {
        // The close reason remains the compatibility signal.
      }
    }
    const effectiveReason = resolveEffectiveHelloRejectionReason(hello, rejection);
    this.emitAdmitAuditHook({
      outcome: "rejected",
      authMethod: rejection.authMethod ?? inferRejectedAuthMethod(hello),
      reason: effectiveReason,
      origin: this.socketOriginOf(ws),
    });
    const closeReason = closeReasonForHelloRejection(effectiveReason);
    try {
      ws.close(
        effectiveReason === "incompatible_protocol"
          ? WS_CLOSE_INCOMPATIBLE_PROTOCOL
          : WS_CLOSE_DAEMON_AUTH_FAILED,
        closeReason,
      );
    } catch {
      // Ignore a transport that closed while the rejection was sent.
    }
  }

  private syncResumedConnectionIdentity(params: {
    ws: WebSocketLike;
    existing: ReconnectableSessionConnection;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): void {
    const { ws, existing, message, pending } = params;
    const admission = pending.admission!;
    const merged = mergeAdmissionLimits(
      {
        permissionCeiling: existing.pluginPermissionCeiling,
        scope: existing.pluginSessionScope,
        expiresAt: existing.expiresAt,
        sessionMetadata: existing.sessionMetadata,
      },
      {
        permissionCeiling: admission.permissionCeiling,
        scope: admission.scope,
        expiresAt: admission.expiresAt,
        sessionMetadata: admission.sessionMetadata,
      },
    );
    existing.pluginPermissionCeiling = merged.permissionCeiling;
    existing.permissionCeiling = intersectOptionalCeilings(
      message.sessionPermissions,
      existing.pluginPermissionCeiling,
    );
    existing.pluginSessionScope = merged.scope;
    existing.expiresAt = merged.expiresAt;
    existing.sessionMetadata = merged.sessionMetadata;
    existing.session.setPermissions(
      intersectPermissions(admission.permissions, existing.permissionCeiling),
    );
    existing.session.setScope(merged.scope);
    const parentId = existing.session.getSessionId();
    for (const candidate of this.snapshotSessionConnections()) {
      if (isScopedPluginConnectionOf(candidate, parentId)) {
        candidate.session.setScope(merged.scope);
      }
    }
    this.scheduleSessionExpiry(existing);
    existing.authMethod = admission.authMethod ?? existing.authMethod;
    // The credential and the proven device key are part of the session key, so a resume always
    // carries the credential and the proof the session was created with. The account can change.
    existing.accountId = admission.accountId;
    existing.accountLabel = admission.accountLabel;
    // The key is the same, but the device may have been renamed since the session started.
    existing.provenDevice = admission.provenDevice;
    existing.clientType = message.clientType;
    if (message.clientInfo) existing.clientInfo = message.clientInfo;
    if (message.hostLink) existing.servesHostLink = true;
    existing.viaSessionId = this.socketViaSessionIds.get(ws) ?? null;
    existing.lastIdentity = this.toConnectedClientIdentity(ws, pending.identity);
    existing.session.setRouted(message.routed === true);
    this.assignHostSource(existing, message, admission.principalId);
  }

  // Enrolling the caller's device during a policy change gives a live session its credential, so
  // the device's next reconnect must find that session under the key it will present.
  private rekeyReconnectableSession(connection: SessionConnection): void {
    if (connection.lifecycle !== "reconnectable") {
      return;
    }
    if (this.externalSessionsByKey.get(connection.sessionKey) === connection) {
      this.externalSessionsByKey.delete(connection.sessionKey);
    }
    connection.sessionKey = sessionConnectionKey(
      connection.principalId,
      connection.clientId,
      connection.authMethod,
      connection.credentialId,
      connection.provenDevice,
    );
    if (!this.externalSessionsByKey.has(connection.sessionKey)) {
      this.externalSessionsByKey.set(connection.sessionKey, connection);
    }
  }

  private resumeSession(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    existing: ReconnectableSessionConnection;
  }): void {
    const { ws, message, pending, existing } = params;
    this.incrementRuntimeCounter("helloResumed");
    if (existing.externalDisconnectCleanupTimeout) {
      clearTimeout(existing.externalDisconnectCleanupTimeout);
      existing.externalDisconnectCleanupTimeout = null;
    }
    for (const socket of existing.sockets) {
      this.hostLinks.get(socket)?.close("permission_denied");
      this.hostLinks.delete(socket);
    }
    this.syncResumedConnectionIdentity({ ws, existing, message, pending });
    const newAppVersion = message.appVersion ?? null;
    if (newAppVersion && newAppVersion !== existing.appVersion) {
      existing.appVersion = newAppVersion;
      existing.session.updateAppVersion(newAppVersion);
    }
    const newClientCapabilities = message.capabilities ?? null;
    // COMPAT(selectiveAgentTimeline): added in v0.1.106. Every capable resumed
    // hello resets membership before server_info so stale retained-session
    // state cannot leak. Remove after 2027-01-12.
    existing.session.updateClientCapabilities(newClientCapabilities, ws, newAppVersion);
    if (
      JSON.stringify(existing.clientCapabilities ?? null) !==
      JSON.stringify(newClientCapabilities ?? null)
    ) {
      existing.clientCapabilities = newClientCapabilities;
    }
    existing.sockets.add(ws);
    this.sessions.set(ws, existing);
    pending.identity.sessionId = existing.session.getSessionId();
    this.sendHelloResponse(ws, existing, message);
    this.connectedClientsNotifier.notify();
    this.emitAdmitAuditHook({
      outcome: "admitted",
      authMethod: existing.authMethod,
      sessionId: existing.session.getSessionId(),
      credentialId: existing.credentialId ?? null,
      resumed: true,
      accountId: existing.accountId,
      origin: this.auditOriginOf(existing),
    });
    pending.connectionLogger.info(
      {
        ...toConnectionLogFields(pending.identity),
        resumed: true,
        totalSessions: this.sessions.size,
      },
      "Client connected via hello",
    );
  }

  private assignHostSource(
    connection: SessionConnection,
    hello: WSHelloMessage,
    principalId: string,
    pluginId?: string,
  ): void {
    if (pluginId) return;
    const producer = hello.producer;
    const sourceId =
      hello.routed && producer
        ? `route:${[principalId, producer.serverId, producer.sourceId].map(encodeURIComponent).join(":")}`
        : principalId;
    connection.session.setHostSource(sourceId);
  }

  private resolveCurrentAccountPayload(
    connection: SessionConnection,
  ): ServerInfoStatusPayload["currentAccount"] | undefined {
    if (!connection.accountId || !this.accessService) {
      return undefined;
    }
    const summary = this.accessService.getAccountSummary(connection.accountId);
    if (summary) {
      return {
        id: summary.id,
        label: summary.label,
        avatarRevision: summary.avatarRevision,
      };
    }
    return {
      id: connection.accountId,
      label:
        connection.accountLabel ??
        (connection.accountId === "owner" ? "Owner" : connection.accountId),
      avatarRevision: null,
    };
  }

  private buildServerInfoStatusPayload(connection: SessionConnection): ServerInfoStatusPayload {
    const machineKind = getCachedHostMachineKind();
    const session = connection.session;
    const passwordStatus = this.passwordStore.getStatus();
    const currentAccount = this.resolveCurrentAccountPayload(connection);
    return {
      status: "server_info",
      protocolVersion: WS_PROTOCOL_VERSION,
      serverId: this.serverId,
      hostname: getHostName(),
      version: this.daemonVersion,
      ...(machineKind ? { machineKind } : {}),
      sourceId: session.getHostSourceId(),
      permissions: session.getPermissions(),
      // COMPAT(desktopManaged): added in v0.1.X, remove optional parsing after 2027-01-16.
      desktopManaged: this.daemonRuntimeConfig?.desktopManaged === true,
      passwordConfigured: passwordStatus.configured,
      passwordManagedByEnv: passwordStatus.managedByEnv,
      localCredentialAuth: connection.authMethod === "local_credential",
      ...(currentAccount ? { currentAccount } : {}),
      currentCredentialId: connection.credentialId ?? null,
      ...(this.serverCapabilities ? { capabilities: this.serverCapabilities } : {}),
      features: {
        connectedHosts: true,
        hostMultiplexing: true,
        // COMPAT(relayProtectedSecurity): added in v0.13.0, remove gate after 2027-04-21.
        relayProtectedSecurity: true,
        usageSetting: true,
        usageSources: true,
        // COMPAT(daemonToolsConfig): added in v0.18.2, remove gate after 2027-06-01.
        daemonToolsConfig: true,
        providerInstallation: true,
        pluginAuthentication: true,
        // COMPAT(providerInstances): added in v0.23.0, remove gate after 2027-06-22.
        providerInstances: true,
        ownedSubscriptions: true,
        providerOptionControls: true,
        entityMetadata: true,
        diffSubscription: true,
        binaryChunkingV1: true,
        ...(this.frameCodecs.length > 0
          ? { frameCodecs: this.frameCodecs.map((codec) => codec.id) }
          : {}),
        agentRequestReceipts: true,
        workspaceRequestReceipts: true,
        creationLifecycle: true,
        hubAgentRpc: true,
        // COMPAT(toolPolicyEvaluation): added in v0.21.0; remove gate after 2027-06-08.
        toolPolicyEvaluation: true,
        backgroundWorkspaces: true,
        // COMPAT(backgroundAgents): added in v0.15.0; remove gate after 2027-05-03.
        backgroundAgents: true,
        workspaceBaseBranch: true,
        // COMPAT(checkoutWorktreeList): added after v0.16.2, remove gate after 2027-11-19.
        checkoutWorktreeList: true,
        // COMPAT(worktreeRefActions): added after v0.16.2, remove gate after 2027-11-19.
        worktreeRefActions: true,
        // COMPAT(directorySync): added in v0.3.x, remove gate after 2027-02-12.
        directorySync: true,
        // COMPAT(workspaceLabels): added in v0.5.0, remove after 2027-08-14.
        ...(this.workspaceLabelService ? { workspaceLabels: true } : {}),
        // COMPAT(discoveryQuery): added in v0.20.x, remove gate after 2027-06-06.
        discoveryQuery: true,
        terminalCollection: true,
        // COMPAT(workspaceSetupRun): added in v0.7.3, remove gate after 2027-09-02.
        workspaceSetupRun: true,
        workspaceSetupObservation: true,
        workspaceSortTimes: true,
        // COMPAT(providersSnapshot): keep optional until all clients rely on snapshot flow.
        providersSnapshot: true,
        // COMPAT(providersSnapshotCwd): added in v0.3.2, remove gate after 2027-02-10.
        providersSnapshotCwd: true,
        // COMPAT(checkoutForgeSetAutoMerge): added in v0.2.0-beta.1. Remove the
        // feature gate and legacy fallback after 2027-01-17 once the supported
        // daemon floor is >= v0.2.0.
        checkoutForgeSetAutoMerge: true,
        // COMPAT(checkoutGithubSetAutoMerge): added in v0.1.75 and retained as
        // the fallback for checkoutForgeSetAutoMerge. Stop advertising it after
        // 2027-01-17 once supported floors are >= v0.2.0.
        checkoutGithubSetAutoMerge: true,
        // COMPAT(githubCheckDetails): added in v0.1.92 and retained as the
        // fallback for forgeCheckDetails. Stop advertising it after 2027-01-17
        // once supported floors are >= v0.2.0.
        githubCheckDetails: true,
        // COMPAT(forgeCheckDetails): added in v0.2.0-beta.1. Remove the feature
        // gate and legacy fallback after 2027-01-17 once the supported daemon
        // floor is >= v0.2.0.
        forgeCheckDetails: true,
        // COMPAT(forgeSearch): added in v0.2.0-beta.1. Remove the feature gate
        // and legacy fallback after 2027-01-17 once the supported daemon floor
        // is >= v0.2.0.
        forgeSearch: true,
        // COMPAT(daemonStatusRpc): added in v0.1.76, remove gate after 2026-11-18.
        ...(this.advertiseDaemonStatusRpc ? { daemonStatusRpc: true } : {}),
        // COMPAT(daemonConfigReload): added in v0.4.0, remove gate after 2027-02-14.
        daemonConfigReload: true,
        // COMPAT(tailscale): added in v0.16.0, remove after 2027-05-25 once daemon floor >= v0.16.0.
        ...(this.advertiseDaemonStatusRpc && this.daemonRuntimeConfig?.setTailscaleEnabled
          ? { tailscale: true }
          : {}),
        // COMPAT(connectedClients): added in v0.19.0, remove gate after 2027-06-01.
        connectedClients: true,
        // COMPAT(speechSettings): added in v0.12.0, remove gate after 2027-04-18.
        speechSettings: true,
        // COMPAT(relayConfig): added in v0.2.6, remove gate after 2027-01-31.
        ...(this.advertiseRelayConfig ? { relayConfig: true } : {}),
        // COMPAT(pushTokenRevocation): added in v0.3.2, remove gate after 2027-02-10.
        pushTokenRevocation: true,
        // COMPAT(pushNotificationPreferences): added in v0.18.0, remove gate after 2027-06-01.
        pushNotificationPreferences: true,
        // COMPAT(pushNotificationHidePreviews): added in v0.22.0, remove gate after 2027-06-18.
        pushNotificationHidePreviews: true,
        // COMPAT(plugins): added in v0.3.0, remove gate after 2027-08-07.
        plugins: true,
        pluginManagement: true,
        // COMPAT(pluginRequired): added in v0.20.4, remove gate after 2027-06-09.
        pluginRequired: true,
        pluginGitManagement: true,
        pluginSourceInstallation: true,
        pluginSourceUpdates: true,
        // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
        pluginRegistry: true,
        // COMPAT(pluginRegistryScorecards): added in v0.18.2, remove gate after 2027-06-01.
        pluginRegistryScorecards: true,
        pluginLogs: true,
        // COMPAT(pluginThemes): added in v0.5.0, remove gate after 2027-08-20.
        pluginThemes: true,
        pluginSettings: true,
        pluginTimelineItems: true,
        // COMPAT(pluginSubscriptions): added in v0.15.0, remove gate after 2027-05-02.
        pluginSubscriptions: true,
        // COMPAT(pluginNotifications): added in v0.18.0, remove gate after 2027-06-01.
        pluginNotifications: true,
        // COMPAT(tunnelProviders): added in v0.18.0, remove gate after 2027-06-01.
        ...(this.tunnelManager ? { tunnelProviders: true } : {}),
        // COMPAT(workspaceScriptTunnels): added in v0.19.0, remove gate after 2027-06-01.
        ...(this.tunnelManager ? { workspaceScriptTunnels: true } : {}),
        // COMPAT(mcpServer): added in v0.21.4, remove gate after 2027-06-14.
        ...(this.mcpServer ? { mcpServer: true } : {}),
        // COMPAT(mcpServerOAuth): added in v0.21.4, remove gate after 2027-06-14.
        ...(this.mcpServer ? { mcpServerOAuth: true } : {}),
        // COMPAT(usageReportUpdates): added in v0.18.2, remove gate after 2027-05-27.
        usageReportUpdates: true,
        // COMPAT(skillManagement): added in v0.4.0, remove gate after 2027-08-16.
        skillManagement: true,
        // COMPAT(idleRuntimeCleanupSetting): added in v0.13.0, remove gate after 2027-04-26.
        idleRuntimeCleanupSetting: true,
        resumeOnStartupSetting: true,
        // COMPAT(metadataGenerationInstructions): added in v0.18.0, remove gate after 2027-06-01.
        metadataGenerationInstructions: true,
        // COMPAT(terminalRestoreModes): added in v0.1.81, remove gate after 2026-11-23.
        "terminal-restore-modes": true,
        // COMPAT(terminalInputModeReplay): added in v0.2.6, remove gate after 2027-02-02.
        "terminal-input-mode-replay": true,
        // COMPAT(terminalSizeOwnership): added in v0.2.6, remove gate after 2027-02-02.
        "terminal-size-ownership": true,
        // COMPAT(terminalPaletteOwnership): added in v0.18.0, remove gate after 2027-06-01.
        "terminal-palette-ownership": true,
        // COMPAT(terminalGraphemeWidths): added in v0.15.0, remove gate after 2027-05-01.
        "terminal-grapheme-widths": true,
        workspaceTerminals: true,
        // COMPAT(rewind): added in v0.1.X, drop the gate when floor >= v0.1.X.
        rewind: true,
        // COMPAT(timelineRewindOperations): added in v0.18.0, remove gate after 2027-05-25.
        timelineRewindOperations: true,
        // COMPAT(providerSwitching): added in v0.18.0, remove gate after 2027-05-25.
        providerSwitching: true,
        // COMPAT(agentTimelinePromptIndex): added in v0.2.X, drop the gate when floor >= v0.2.X.
        agentTimelinePromptIndex: true,
        // COMPAT(agentHistorySearch): added in v0.3.0, remove gate after 2027-02-07.
        agentHistorySearch: true,
        // COMPAT(checkoutRefresh): added in v0.1.86, remove gate after 2026-11-29.
        checkoutRefresh: true,
        // COMPAT(workspaceMultiplicity): added in v0.1.97, drop the gate when floor >= v0.1.97
        workspaceMultiplicity: true,
        // COMPAT(projectRemove): added in v0.1.97, drop the gate when floor >= v0.1.97.
        projectRemove: true,
        // COMPAT(projectAdd): added in v0.1.97, drop the gate when floor >= v0.1.97.
        projectAdd: true,
        // COMPAT(projectList): added in v0.2.4, drop the gate when floor >= v0.2.4.
        projectList: true,
        // COMPAT(projectSuggestions): added in v0.14.1, remove gate after 2027-05-01.
        projectSuggestions: true,
        // COMPAT(worktreeRestore): keep through 2027-01-11 for clients older than v0.1.105.
        worktreeRestore: true,
        // COMPAT(workspaceRecovery): added in v0.1.105, remove after 2027-01-11 once daemon floor >= v0.1.105.
        workspaceRecovery: true,
        // COMPAT(workspaceArchiveUndo): added in v0.15.3, remove gate after 2027-05-06.
        workspaceArchiveUndo: true,
        // COMPAT(workspaceArchiveList): added in v0.21.0, remove gate after 2027-06-07.
        workspaceArchiveList: true,
        // COMPAT(archiveHeads): added in v0.21.3, remove gate after 2027-06-13.
        archiveHeads: true,
        // COMPAT(archivedAgentsFilter): added in v0.21.0, remove gate after 2027-06-08.
        archivedAgentsFilter: true,
        // COMPAT(workspaceFileEditing): added in v0.2.0, remove after 2027-01-18 once daemon floor >= v0.2.0.
        workspaceFileEditing: true,
        // COMPAT(fileByteWrites): added in v0.13.0, remove gate after 2027-04-20.
        fileByteWrites: true,
        // COMPAT(providerUsageList): added in v0.1.98, drop the gate when daemon floor >= v0.1.98.
        providerUsageList: true,
        // COMPAT(agentDetach): added in v0.1.98, remove gate after 2026-12-19 once daemon floor >= v0.1.98.
        agentDetach: true,
        // COMPAT(agentThinkingUpdate): added in v0.2.4, remove gate after 2027-01-28.
        agentThinkingUpdate: true,
        // COMPAT(daemonDiagnostics): added in v0.1.100, remove gate after 2026-12-25 once daemon floor >= v0.1.100.
        daemonDiagnostics: true,
        // COMPAT(daemonSelfUpdate): added in v0.1.93, remove gate after 2026-12-13.
        daemonSelfUpdate: this.daemonRuntimeConfig?.desktopManaged !== true,
        // COMPAT(terminalsSurviveRestart): added in v0.12.0, remove gate after 2027-04-21.
        terminalsSurviveRestart: true,
        // COMPAT(agentForkContext): added in v0.1.102, remove gate after 2026-12-28.
        agentForkContext: true,
        // COMPAT(agentForkContextCursor): added in v0.1.108, remove gate after 2027-01-14.
        agentForkContextCursor: true,
        // COMPAT(providerSubagents): added in v0.1.107, remove gate after 2027-01-12.
        providerSubagents: true,
        // COMPAT(agentBackgroundWork): added after v0.11.0-beta.5, remove gate after 2027-04-06.
        agentBackgroundWork: true,
        // COMPAT(agentBackgroundWorkStop): added after v0.15.0, remove after 2027-05-03.
        agentBackgroundWorkStop: true,
        // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove gates after 2027-03-14; retain advertisement.
        projectedSubagentTimeline: true,
        wholeTurnTimeline: true,
        // COMPAT(providerSubagentNesting): added in v0.7, remove gate after 2027-03-04.
        providerSubagentNesting: true,
        // COMPAT(workspacePinning): added in v0.1.107, remove gate after 2027-01-12.
        workspacePinning: true,
        // COMPAT(workspaceMarkUnread): added in v0.5.0, remove after 2027-08-20.
        workspaceMarkUnread: true,
        // COMPAT(hubRelationship): added in v0.1.X, drop the gate when floor >= v0.1.X.
        hubRelationship: true,
        // COMPAT(projectGithubClone): added in v0.1.108, remove gate after 2027-01-15.
        projectGithubClone: true,
        // COMPAT(workspaceGithubRepositorySearch): added in v0.1.108, remove gate after 2027-01-15.
        workspaceGithubRepositorySearch: true,
        // COMPAT(projectCreateDirectory): added in v0.1.108, remove gate after 2027-01-15.
        projectCreateDirectory: true,
        // COMPAT(commitsList): added in v0.1.110, remove gate after 2027-01-16.
        commitsList: true,
        // COMPAT(commitBaseClassification): added in v0.2.0, remove gate after 2027-01-23.
        commitBaseClassification: true,
        // COMPAT(providerRemoval): added in v0.1.105, drop the gate when floor >= v0.1.105.
        providerRemoval: true,
        hopliteProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("hoplite"),
        // COMPAT(fxProvider): added after v0.15.3, remove after 2027-05-09 once host floor includes the bundled adapter.
        fxProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("fx"),
        // COMPAT(gooseProvider): added in v0.17.0, remove after 2027-05-20 once host floor includes the bundled adapter.
        gooseProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("goose"),
        // COMPAT(hermesProvider): added in v0.17.4, remove after 2027-05-23 once host floor includes the bundled adapter.
        hermesProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("hermes"),
        // COMPAT(importSessionWorkspaceTarget): added in v0.1.110, remove gate after 2027-01-16.
        importSessionWorkspaceTarget: true,
        // COMPAT(importSessionSearch): added in v0.7.3, remove gate after 2027-03-02.
        importSessionSearch: true,
        // COMPAT(forgeProviders): added in v0.2.0-beta.1. Drop the gate after
        // 2027-01-17 once the supported daemon floor is >= v0.2.0.
        forgeProviders: true,
        // COMPAT(selectiveAgentTimeline): added in v0.1.106, remove after 2027-01-12.
        selectiveAgentTimeline: true,
        // COMPAT(timelineFreshnessCheck): added after v0.15.3, remove after 2027-05-09.
        timelineFreshnessCheck: true,
        explicitEventSubscriptions: true,
        // COMPAT(canonicalSubmittedPrompts): added in v0.2.6, remove gate after 2027-01-30.
        canonicalSubmittedPrompts: true,
        agentMessageProvenance: true,
        agentMessageBatching: true,
        // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove gate after 2027-05-22.
        agentActiveTurnBehaviors: true,
        // COMPAT(nonAgentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
        nonAgentMessageQueue: true,
        // COMPAT(agentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
        agentMessageQueue: true,
        // COMPAT(stableProjectIdentity): added in v0.1.109, remove gate after 2027-01-15.
        stableProjectIdentity: true,
        // COMPAT(workspaceScriptManagement): added in v0.1.105, remove gate after 2027-01-10.
        workspaceScriptManagement: true,
        // COMPAT(projectCustomIcon): added in v0.2.0, remove after 2027-01-20.
        projectCustomIcon: true,
        // COMPAT(fsEntryOps): added in v0.3.0, remove gate after 2027-02-08.
        fsEntryOps: true,
        // COMPAT(fsEntryDuplicate): added in v0.3.0, remove gate after 2027-02-09.
        fsEntryDuplicate: true,
        // COMPAT(checkoutDiscardChanges): added in v0.3.0, remove gate after 2027-02-08.
        checkoutDiscardChanges: true,
        checkoutDiffAll: true,
        // COMPAT(agentProfiles): added in v0.3.2, remove gate after 2027-02-11.
        agentProfiles: true,
        // COMPAT(agentConfigApply): added in v0.3.2, remove gate after 2027-02-11.
        agentConfigApply: true,
        // COMPAT(networkTunnel): added in v0.17.6, remove gate after 2027-05-26.
        networkTunnel: true,
        // COMPAT(routedNetworkTunnel): added in v0.18.3, remove gate after 2027-06-01.
        routedNetworkTunnel: true,
        // COMPAT(providerShownModels): added in v0.18.1, remove gate after 2027-05-28.
        providerShownModels: true,
        // COMPAT(uploadedImageAttachments): added in v0.18.2, remove gate after 2027-06-01.
        uploadedImageAttachments: true,
        // COMPAT(daemonPasswordManagement): added in v0.19.x, remove gate after 2027-06-15.
        daemonPasswordManagement: true,
        // COMPAT(projectlessWorkspaces): added in v0.22.0, remove gate after 2027-06-10.
        projectlessWorkspaces: true,
        // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove gate after 2027-06-15.
        workspaceArchiveWarnings: true,
        // COMPAT(unarchiveAgent): added in v0.23.0, remove gate after 2027-06-16.
        unarchiveAgent: true,
        // COMPAT(providerSubagentArchive): added in v0.23.0, remove gate after 2027-06-16.
        providerSubagentArchive: true,
        ...(this.accessService ? { daemonAccounts: true } : {}),
      },
    };
  }

  private createServerInfoMessage(connection: SessionConnection): WSOutboundMessage {
    return {
      type: "session",
      message: {
        type: "status",
        payload: this.buildServerInfoStatusPayload(connection),
      },
    };
  }

  private createDaemonConfigChangedMessage(config: MutableDaemonConfig): WSOutboundMessage {
    return wrapSessionMessage({
      type: "status",
      payload: {
        status: "daemon_config_changed",
        config: toWireDaemonConfig(config),
      },
    });
  }

  private broadcastServerInfoUpdate(): void {
    for (const connection of new Set(this.sessions.values())) {
      if (
        ![...connection.sockets].some((socket) =>
          connection.session.wantsSourceEvent(socket, "status.server_info"),
        )
      )
        continue;
      connection.session.publish({
        type: "status",
        payload: this.buildServerInfoStatusPayload(connection),
      });
    }
  }

  private broadcastCapabilitiesUpdate(): void {
    this.broadcastServerInfoUpdate();
  }

  private async handleSessionSetDaemonPassword(
    connection: SessionConnection,
    input: { password: string | null; currentPassword?: string },
  ): Promise<{ passwordConfigured: boolean; disconnectedSessionCount: number }> {
    await this.enforceAccessPolicyBefore(
      { kind: "password", action: input.password ? "set" : "clear" },
      connection,
    );
    const result = await this.passwordStore.setPassword({
      password: input.password,
      currentPassword: input.currentPassword,
      isLocalCredential: connection.authMethod === "local_credential",
      // Removing a password leaves access control on, so only another login gets the caller back.
      canSignInWithoutPassword: () => restsOnMoreThanPassword(connection),
    });
    if (!result.changed) {
      return {
        passwordConfigured: result.passwordConfigured,
        disconnectedSessionCount: 0,
      };
    }
    const eviction = this.evictSessionsAfterPasswordChange({
      exceptSessionId: connection.session.getSessionId(),
      closeReason: CLOSE_REASON_AFTER_PASSWORD_CHANGE[result.action],
    });
    if (result.passwordConfigured) {
      const change = this.accessService?.recordPasswordLogin(this.accessCallerOf(connection));
      if (change) {
        this.adoptEnrolledCredential(connection, change.enrolledCredential);
      }
    }
    return {
      passwordConfigured: result.passwordConfigured,
      disconnectedSessionCount: await eviction,
    };
  }

  // A change the caller made may have enrolled its device; its live session now stands on that.
  private adoptEnrolledCredential(
    connection: SessionConnection,
    credential: { id: string } | null,
  ): void {
    if (!credential) {
      return;
    }
    connection.credentialId = credential.id;
    this.networkTunnel.bindSessionToCredential(connection.session.getSessionId(), credential.id);
    if (connection.authMethod === "unprotected") {
      connection.authMethod = "device_key";
    }
    this.rekeyReconnectableSession(connection);
  }

  private resolvePasswordStore(
    auth: DaemonAuthConfig | undefined,
    daemonConfigStore: DaemonConfigStore,
  ): DaemonPasswordStore {
    return (
      auth?.passwordStore ??
      new DaemonPasswordStore({
        initialHash: auth?.password,
        managedByEnv: auth?.managedByEnv === true,
        persistHash: (hash) => daemonConfigStore.persistAuthPasswordHash(hash),
      })
    );
  }

  private bindPasswordReloadListener(): () => void {
    return this.passwordStore.onChange((event) => {
      if (event.source !== "reload") return;
      this.evictInBackground(
        this.evictSessionsAfterPasswordChange({
          closeReason: CLOSE_REASON_AFTER_PASSWORD_CHANGE[event.action],
        }),
      );
      if (event.configured) {
        this.accessService?.recordPasswordLogin();
      }
    });
  }

  private bindAccessChangeListener(): (() => void) | null {
    if (!this.accessService) {
      return null;
    }
    const accessService = this.accessService;
    return accessService.subscribe((event) => {
      const audit = mapAccessChangeToAuditHook(event);
      if (audit && this.pluginRuntime) {
        this.pluginRuntime.emit(audit.name, audit.payload, {
          account: resolvePluginActorAccount(accessService, audit.accountId),
          origin: audit.origin,
        });
      }
      if (event.kind === "account_revoked") {
        this.evictInBackground(
          this.evictAccountSessions(event.accountId, {
            closeReason: "Account revoked",
            logReason: "Session evicted after daemon account revoked",
            auditReason: "revoked",
          }),
        );
        return;
      }
      if (event.kind === "credential_revoked") {
        this.networkTunnel.revokeCredential(event.credentialId);
        // A device may revoke the credential it is connected with. Its response is sent in the same
        // turn as this event, so the sockets close in the next one and the caller hears it worked.
        queueMicrotask(() => {
          this.evictInBackground(
            this.evictSessionsMatching({
              shouldEvict: (connection) => connection.credentialId === event.credentialId,
              shouldEvictPending: (_ws, pending) =>
                pending.admission?.credentialId === event.credentialId,
              closeReason: "Credential revoked",
              logReason: "Session evicted after device credential revoked",
              auditReason: "revoked",
              broadcastServerInfo: true,
            }),
          );
        });
        return;
      }
      if (event.kind === "account_updated") {
        if (event.permissionsChanged) {
          const nextPermissions = accessService.getAccountPermissions(event.accountId);
          if (nextPermissions) {
            this.updatePrincipalPermissions(event.accountId, nextPermissions);
          }
        }
        this.broadcastServerInfoUpdate();
        this.connectedClientsNotifier.notify();
        return;
      }
      if (event.kind === "policy_changed") {
        this.latestPolicyEviction = this.evictInBackground(
          this.evictSessionsForPolicy(accessService, event.originSessionId),
        );
      }
    });
  }

  // Eviction outlives the call that triggered it, so a failure is logged here. The promise is
  // returned unchanged for a caller that waits on it, such as the policy RPC, to see the failure.
  private evictInBackground(eviction: Promise<number>): Promise<number> {
    eviction.catch((error: unknown) => {
      this.logger.error({ err: error }, "Session eviction failed");
    });
    return eviction;
  }

  private async evictSessionsForPolicy(
    accessService: AccessService,
    exceptSessionId?: string,
  ): Promise<number> {
    const everywhere = accessService.isInviteMandatoryOn("direct");
    if (!accessService.isInviteMandatoryOn("relay")) {
      this.broadcastServerInfoUpdate();
      this.connectedClientsNotifier.notify();
      return 0;
    }
    // Tunnels outlive the session that issued them, so they are revoked by how they were admitted.
    this.networkTunnel.revokeUnprotected({ relayOnly: !everywhere, exceptSessionId });
    return this.evictSessionsMatching({
      shouldEvict: (connection) =>
        !this.shouldPreserveSessionOnPasswordChange(connection, exceptSessionId) &&
        connection.authMethod === "unprotected" &&
        (everywhere || this.connectionUsesRelayTransport(connection)),
      shouldEvictPending: (ws, pending) =>
        !this.isProtectedPendingExempt(ws, pending) &&
        pending.admission?.authMethod === "unprotected" &&
        (everywhere || pending.identity.transport === "relay"),
      closeReason: "Authentication required",
      logReason: everywhere
        ? "Session evicted after daemon protection enabled"
        : "Relay session evicted after relay authentication required",
      auditReason: "policy_changed",
      broadcastServerInfo: true,
    });
  }

  private accessCallerOf(connection: SessionConnection): AccessCallerIdentity {
    return {
      accountId: connection.accountId,
      provenDevice: connection.provenDevice,
      transport: this.accessTransportOf(connection),
      sessionId: connection.session.getSessionId(),
    };
  }

  private pluginRpcCallerOf(connection: SessionConnection): PluginRpcCaller {
    const { resolved, permissions: effectivePermissions } = this.resolveEffectiveCallerPermissions({
      accountId: connection.accountId,
      permissionCeiling: connection.permissionCeiling,
      fallbackPermissions: connection.session.getPermissions(),
    });
    const account: PluginAccount = resolved
      ? toPluginAccount(resolved)
      : {
          ...SYSTEM_PLUGIN_ACCOUNT,
          id: connection.accountId ?? connection.principalId,
          label: connection.accountLabel ?? connection.principalId,
          permissions: effectivePermissions,
        };
    const transport = this.accessTransportOf(connection);
    const origin: PluginCallOrigin = {
      sessionId: connection.session.getSessionId(),
      transport,
      ...(connection.sessionMetadata ? { sessionMetadata: { ...connection.sessionMetadata } } : {}),
    };
    return {
      account,
      origin,
      scopedSession: {
        principalId: connection.principalId,
        accountId: connection.accountId,
        accountLabel: connection.accountLabel,
        credentialId: connection.credentialId,
        provenDevice: connection.provenDevice,
        authMethod: connection.authMethod,
        permissionCeiling: connection.permissionCeiling,
        scope: connection.session.getScope(),
        parentSessionId: connection.session.getSessionId(),
        transport,
      },
    };
  }

  private socketOriginOf(ws: WebSocketLike): PluginCallOrigin {
    const identity = this.socketIdentities.get(ws);
    if (!identity) return EMPTY_PLUGIN_ORIGIN;
    if (identity.transport === "relay") return { transport: "relay" };
    if (identity.transport === "hub") return { transport: "hub" };
    return { transport: "direct" };
  }

  private emitAdmitAuditHook(
    input:
      | {
          outcome: "admitted";
          authMethod: PluginAccessAuthMethod;
          sessionId: string;
          credentialId: string | null;
          resumed: boolean;
          accountId?: string;
          origin: PluginCallOrigin;
        }
      | {
          outcome: "rejected";
          authMethod: PluginAccessAuthMethod;
          reason: string;
          origin: PluginCallOrigin;
        },
  ): void {
    if (!this.pluginRuntime) return;
    if (input.outcome === "admitted") {
      const { accountId, origin, ...payload } = input;
      this.pluginRuntime.emit("access.admit.after", payload, {
        account: resolvePluginActorAccount(this.accessService, accountId),
        origin,
      });
      return;
    }
    const { origin, ...payload } = input;
    this.pluginRuntime.emit("access.admit.after", payload, {
      account: SYSTEM_PLUGIN_ACCOUNT,
      origin,
    });
  }

  private auditOriginOf(connection: SessionConnection): PluginCallOrigin {
    const transport =
      connection.authMethod === "hub" || connection.lastIdentity?.transport === "hub"
        ? "hub"
        : this.accessTransportOf(connection);
    return {
      sessionId: connection.session.getSessionId(),
      transport,
      ...(connection.sessionMetadata ? { sessionMetadata: { ...connection.sessionMetadata } } : {}),
    };
  }

  private accessTransportOf(connection: SessionConnection): AccessTransport {
    if (connection.lifecycle === "ephemeral-plugin" && connection.transportOverride) {
      return connection.transportOverride;
    }
    if (connection.authMethod === "plugin") {
      return "plugin";
    }
    if (connection.authMethod === "local_credential") {
      return "local_ipc";
    }
    return this.connectionUsesRelayTransport(connection) ? "relay" : "direct";
  }

  private connectionUsesRelayTransport(connection: SessionConnection): boolean {
    if (connection.lastIdentity?.transport === "relay") {
      return true;
    }
    for (const socket of connection.sockets) {
      if (this.socketIdentities.get(socket)?.transport === "relay") {
        return true;
      }
    }
    return false;
  }

  private isProtectedPendingExempt(ws: WebSocketLike, pending: PendingConnection): boolean {
    return (
      // A device sign-in that nothing has admitted yet is judged against the new policy once its
      // proof arrives.
      (pending.challengeState !== undefined && pending.admission === null) ||
      (pending.admission !== null && loginSurvivesPasswordChange(pending.admission)) ||
      this.pluginSockets.get(ws)?.kind === "service"
    );
  }

  public async evictSessionsAfterPasswordChange(options: {
    exceptSessionId?: string;
    closeReason: PasswordChangeCloseReason;
  }): Promise<number> {
    // A password means access control, and tunnels outlive the session that issued them.
    this.networkTunnel.revokeUnprotected({
      relayOnly: false,
      exceptSessionId: options.exceptSessionId,
    });
    return this.evictSessionsMatching({
      shouldEvict: (connection) =>
        !this.shouldPreserveSessionOnPasswordChange(connection, options.exceptSessionId),
      shouldEvictPending: (ws, pending) => !this.isProtectedPendingExempt(ws, pending),
      closeReason: options.closeReason,
      logReason: "Session evicted after daemon password change",
      auditReason: "policy_changed",
      broadcastServerInfo: true,
    });
  }

  private snapshotSessionConnections(): SessionConnection[] {
    return [
      ...new Set<SessionConnection>([
        ...this.sessions.values(),
        ...this.externalSessionsByKey.values(),
      ]),
    ];
  }

  private evictAccountSessions(
    accountId: string,
    options: {
      closeReason: string;
      logReason: string;
      auditReason: PluginAccessSessionCloseReason;
    },
  ): Promise<number> {
    this.networkTunnel.revokePrincipal(accountId);
    return this.evictSessionsMatching({
      shouldEvict: (connection) =>
        connection.accountId === accountId || connection.principalId === accountId,
      shouldEvictPending: (_ws, pending) =>
        pending.admission?.accountId === accountId || pending.admission?.principalId === accountId,
      closeReason: options.closeReason,
      logReason: options.logReason,
      auditReason: options.auditReason,
      broadcastServerInfo: true,
    });
  }

  private async evictAccessSessions(
    caller: AccessCallerContext,
    target: AccessSessionEvictTarget,
  ): Promise<number> {
    if (target.kind === "account") {
      this.accessService?.authorizeSessionEvict(caller, [target.accountId]);
      return this.evictAccountSessions(target.accountId, {
        closeReason: "Session evicted",
        logReason: "Session evicted by access manager",
        auditReason: "evicted",
      });
    }
    const matched = this.snapshotSessionConnections().filter(
      (connection) =>
        connection.session.getSessionId() === target.sessionId ||
        isScopedPluginConnectionOf(connection, target.sessionId),
    );
    this.accessService?.authorizeSessionEvict(
      caller,
      matched.map((connection) => connection.accountId ?? connection.principalId),
    );
    return this.evictConnections(matched, {
      closeReason: "Session evicted",
      logReason: "Session evicted by access manager",
      auditReason: "evicted",
      broadcastServerInfo: true,
    });
  }

  private async setAccessSessionScope(
    caller: AccessCallerContext,
    sessionId: string,
    scope: SessionScope | null,
  ): Promise<{ sessionId: string; updated: boolean; scope: WireSessionScope | null }> {
    const matched = this.snapshotSessionConnections().filter(
      (connection) =>
        connection.session.getSessionId() === sessionId ||
        isScopedPluginConnectionOf(connection, sessionId),
    );
    this.accessService?.authorizeSessionEvict(
      caller,
      matched.map((connection) => connection.accountId ?? connection.principalId),
    );
    const normalized = toWireSessionScope(scope ?? undefined);
    for (const connection of matched) {
      if (!isScopedPluginConnectionOf(connection, sessionId)) {
        connection.pluginSessionScope = normalized ?? undefined;
      }
    }
    await Promise.all(matched.map((connection) => connection.session.applyScope(normalized)));
    return { sessionId, updated: matched.length > 0, scope: normalized };
  }

  private async evictSessionsMatching(options: {
    shouldEvict: (connection: SessionConnection) => boolean;
    shouldEvictPending?: (ws: WebSocketLike, pending: PendingConnection) => boolean;
    closeReason: string;
    logReason: string;
    auditReason: PluginAccessSessionCloseReason;
    broadcastServerInfo?: boolean;
  }): Promise<number> {
    const evictedConnections = this.snapshotSessionConnections().filter(options.shouldEvict);
    return this.evictConnections(evictedConnections, options);
  }

  private async evictConnections(
    evictedConnections: SessionConnection[],
    options: {
      shouldEvictPending?: (ws: WebSocketLike, pending: PendingConnection) => boolean;
      closeReason: string;
      logReason: string;
      auditReason: PluginAccessSessionCloseReason;
      broadcastServerInfo?: boolean;
    },
  ): Promise<number> {
    if (options.shouldEvictPending) {
      for (const [ws, pending] of Array.from(this.pendingConnections.entries())) {
        if (!options.shouldEvictPending(ws, pending)) {
          continue;
        }
        this.clearPendingConnection(ws);
        this.socketIdentities.delete(ws);
        this.applicationSocketLease.release(ws);
        try {
          ws.close(WS_CLOSE_DAEMON_AUTH_FAILED, options.closeReason);
        } catch {
          // ignore close errors on already-closing sockets
        }
      }
    }

    // Every matching session loses its sockets and tunnels before any cleanup is awaited, so a
    // slow or failing cleanup cannot leave a later session usable.
    for (const connection of evictedConnections) {
      this.detachEvictedSessionConnection(connection, options.closeReason);
    }
    const cleanups = await Promise.allSettled(
      evictedConnections.map((connection) =>
        this.cleanupConnection(connection, options.logReason, options.auditReason),
      ),
    );

    if (options.broadcastServerInfo !== false) {
      this.broadcastServerInfoUpdate();
    }
    this.connectedClientsNotifier.notify();
    const failedCleanup = cleanups.find((cleanup) => cleanup.status === "rejected");
    if (failedCleanup) {
      throw failedCleanup.reason;
    }
    return evictedConnections.filter((connection) => !isScopedPluginConnection(connection)).length;
  }

  private shouldPreserveSessionOnPasswordChange(
    connection: SessionConnection,
    exceptSessionId: string | undefined,
  ): boolean {
    return (
      connection.session.getSessionId() === exceptSessionId || restsOnMoreThanPassword(connection)
    );
  }

  private detachEvictedSessionConnection(connection: SessionConnection, closeReason: string): void {
    if (connection.lifecycle === "reconnectable") {
      if (connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
        connection.externalDisconnectCleanupTimeout = null;
      }
      if (this.externalSessionsByKey.get(connection.sessionKey) === connection) {
        this.externalSessionsByKey.delete(connection.sessionKey);
      }
    }
    for (const socket of Array.from(connection.sockets)) {
      this.hostLinks.get(socket)?.close("permission_denied");
      this.hostLinks.delete(socket);
      this.sessions.delete(socket);
      this.socketIdentities.delete(socket);
      this.applicationSocketLease.release(socket);
      try {
        socket.close(WS_CLOSE_DAEMON_AUTH_FAILED, closeReason);
      } catch {
        // ignore close errors
      }
    }
    this.networkTunnel.revokeSession(connection.session.getSessionId());
  }

  private broadcastDaemonConfigChanged(config: MutableDaemonConfig): void {
    this.broadcast(this.createDaemonConfigChangedMessage(config));
  }

  private bindSocketHandlers(ws: WebSocketLike): void {
    ws.on("message", (...args: unknown[]) => {
      if (this.handedOffTunnelSockets.has(ws)) return;
      const data = args[0] as Buffer | ArrayBuffer | Buffer[] | string;
      try {
        this.frameSocket(ws).receive(typeof data === "string" ? data : bufferFromWsData(data));
      } catch (error) {
        if (!(error instanceof FrameTransportProtocolError)) throw error;
        ws.close(1002, "Invalid frame transport");
      }
    });

    ws.on("close", async (...args: unknown[]) => {
      if (this.handedOffTunnelSockets.has(ws)) return;
      const code = args[0];
      const reason = args[1];
      await this.releaseSocket(ws, {
        code: typeof code === "number" ? code : undefined,
        reason,
      });
    });

    ws.on("error", async (...args: unknown[]) => {
      if (this.handedOffTunnelSockets.has(ws)) return;
      const error = args[0];
      const err = error instanceof Error ? error : new Error(String(error));
      const active = this.sessions.get(ws);
      const pending = this.pendingConnections.get(ws);
      const log = active?.connectionLogger ?? pending?.connectionLogger ?? this.logger;
      log.error({ err }, "Client error");
      await this.releaseSocket(ws, { error: err });
    });
  }

  /**
   * Socket teardown after error or close. Frames the peer sent before the socket failed still
   * apply, as they do uncompressed, so the session stays attached until they are delivered.
   * Responses to them stop at the closed socket.
   */
  private async releaseSocket(ws: WebSocketLike, details: SocketDetachDetails): Promise<void> {
    const transport = this.frameSockets.get(ws);
    await transport?.flushInbound();
    transport?.close();
    await this.detachSocket(ws, details);
  }

  public resolveVoiceSpeakHandler(callerAgentId: string): VoiceSpeakHandler | null {
    return this.voiceSpeakHandlers.get(callerAgentId) ?? null;
  }

  public resolveVoiceCallerContext(callerAgentId: string): VoiceCallerContext | null {
    return this.voiceCallerContexts.get(callerAgentId) ?? null;
  }

  private async detachSocket(ws: WebSocketLike, details: SocketDetachDetails): Promise<void> {
    this.hostLinks.get(ws)?.close();
    this.hostLinks.delete(ws);

    this.applicationSocketLease.release(ws);
    const identity = this.socketIdentities.get(ws);
    const identityFields = identity ? toConnectionLogFields(identity) : {};
    const pending = this.clearPendingConnection(ws);
    if (pending) {
      this.incrementRuntimeCounter("pendingDisconnected");
      pending.connectionLogger.info(
        {
          ...identityFields,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
        },
        "Pending client disconnected",
      );
      this.socketIdentities.delete(ws);
      this.finishPluginSocketCleanup(ws);
      return;
    }

    const connection = this.sessions.get(ws);
    if (!connection) {
      if (identity) {
        this.logger.info(
          {
            ...identityFields,
            code: details.code,
            reason: stringifyCloseReason(details.reason),
          },
          "Client socket closed without active session",
        );
        this.socketIdentities.delete(ws);
      }
      this.finishPluginSocketCleanup(ws);
      return;
    }

    this.sessions.delete(ws);
    connection.sockets.delete(ws);
    connection.session.clearAgentTimelineSubscription(ws);
    this.socketIdentities.delete(ws);
    this.connectedClientsNotifier.notify();

    if (connection.sockets.size === 0) {
      if (connection.lifecycle === "ephemeral-plugin") {
        this.pluginSockets.delete(ws);
        await this.cleanupConnection(connection, "Plugin session disconnected", "disconnect");
        this.finishPluginSocketCleanup(ws);
        return;
      }
      if (connection.session.isRouted()) {
        await this.cleanupConnection(connection, "Routed session disconnected", "disconnect");
        return;
      }
      // Shutdown owns cleanup of reconnectable sessions, including sockets closed by close().
      if (this.connectionLifecycle === "stopping") return;
      this.incrementRuntimeCounter("sessionDisconnectedWaitingReconnect");
      if (connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
      }
      const timeout = setTimeout(() => {
        if (connection.externalDisconnectCleanupTimeout !== timeout) {
          return;
        }
        connection.externalDisconnectCleanupTimeout = null;
        void this.cleanupConnection(
          connection,
          "Client disconnected (grace timeout)",
          "disconnect",
        );
      }, EXTERNAL_SESSION_DISCONNECT_GRACE_MS);
      connection.externalDisconnectCleanupTimeout = timeout;

      connection.connectionLogger.info(
        {
          ...identityFields,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
          reconnectGraceMs: EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
        },
        "Client disconnected; waiting for reconnect",
      );
      return;
    }

    if (connection.sockets.size > 0) {
      this.incrementRuntimeCounter("sessionSocketDisconnectedAttached");
      connection.connectionLogger.info(
        {
          ...identityFields,
          remainingSockets: connection.sockets.size,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
        },
        "Client socket disconnected; session remains attached",
      );
      return;
    }

    await this.cleanupConnection(connection, "Client disconnected", "disconnect");
    this.finishPluginSocketCleanup(ws);
  }

  private finishPluginSocketCleanup(ws: WebSocketLike): void {
    const resolve = this.pluginSocketCleanup.get(ws);
    if (!resolve) return;
    this.pluginSocketCleanup.delete(ws);
    resolve();
  }

  private async cleanupConnection(
    connection: SessionConnection,
    logMessage: string,
    auditReason: PluginAccessSessionCloseReason,
  ): Promise<void> {
    this.incrementRuntimeCounter("sessionCleanup");
    if (connection.expiryTimer) {
      clearTimeout(connection.expiryTimer);
      connection.expiryTimer = null;
    }
    if (connection.lifecycle === "reconnectable" && connection.externalDisconnectCleanupTimeout) {
      clearTimeout(connection.externalDisconnectCleanupTimeout);
      connection.externalDisconnectCleanupTimeout = null;
    }

    for (const socket of connection.sockets) {
      this.sessions.delete(socket);
      this.socketIdentities.delete(socket);
    }
    connection.sockets.clear();
    if (connection.lifecycle === "reconnectable") {
      const existing = this.externalSessionsByKey.get(connection.sessionKey);
      if (existing === connection) {
        this.externalSessionsByKey.delete(connection.sessionKey);
      }
    }

    connection.connectionLogger.trace(
      { clientId: connection.clientId, totalSessions: this.sessions.size },
      logMessage,
    );
    await connection.session.cleanup();
    if (this.pluginRuntime && !isScopedPluginConnection(connection)) {
      this.pluginRuntime.emit(
        "access.session.close.after",
        {
          sessionId: connection.session.getSessionId(),
          reason: auditReason,
        },
        {
          account: resolvePluginActorAccount(this.accessService, connection.accountId),
          origin: this.auditOriginOf(connection),
        },
      );
    }
    this.connectedClientsNotifier.notify();
  }

  private handleInvalidInboundMessage(args: {
    ws: WebSocketLike;
    parsed: unknown;
    parsedMessage: { success: false; error: { message: string } } & Record<string, unknown>;
    pendingConnection: PendingConnection | undefined;
    activeConnection: SessionConnection | undefined;
    log: pino.Logger;
  }): void {
    const { ws, parsed, parsedMessage, pendingConnection, activeConnection, log } = args;
    this.incrementRuntimeCounter("validationFailed");
    if (pendingConnection) {
      pendingConnection.connectionLogger.warn(
        { error: parsedMessage.error.message },
        "Rejected pending message before hello",
      );
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestInfo = extractRequestInfoFromUnknownWsInbound(parsed);
    const isUnknownSchema =
      requestInfo?.requestId != null &&
      typeof parsed === "object" &&
      parsed != null &&
      "type" in parsed &&
      (parsed as { type?: unknown }).type === "session";

    log.warn(
      {
        clientId: activeConnection?.clientId,
        requestId: requestInfo?.requestId,
        requestType: requestInfo?.requestType,
        error: parsedMessage.error.message,
      },
      "WS inbound message validation failed",
    );

    activeConnection?.session.delivery.protocolFailure(ws, {
      ...requestInfo,
      error: isUnknownSchema
        ? `Unknown request, try upgrading the daemon (currently v${this.daemonVersion})`
        : `Invalid message: ${parsedMessage.error.message}`,
      code: isUnknownSchema ? "unknown_schema" : "invalid_message",
    });
  }

  private maybeHandleBinaryFrame(params: {
    ws: WebSocketLike;
    buffer: Buffer;
    activeConnection: SessionConnection | undefined;
    log: pino.Logger;
  }): boolean {
    const { ws, buffer, activeConnection, log } = params;
    const asBytes = asUint8Array(buffer);
    if (!asBytes) {
      return false;
    }
    const decodedFrame = decodeBinaryFrame(asBytes);
    if (asBytes[0] === HOST_ROUTE_OPCODE && !decodedFrame) {
      ws.close(1008, "Invalid host routing frame");
      return true;
    }
    if (decodedFrame?.kind === "host_route" && this.hostLinks.get(ws)?.binary(decodedFrame.frame))
      return true;
    if (!decodedFrame) {
      return false;
    }
    if (!activeConnection) {
      this.incrementRuntimeCounter("binaryBeforeHelloRejected");
      log.warn("Rejected binary frame before hello");
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Session message before hello");
      } catch {
        // ignore close errors
      }
      return true;
    }
    let handling: Promise<void>;
    if (decodedFrame.kind === "plugin") {
      const { frame } = decodedFrame;
      if (frame.opcode !== PluginFrameOpcode.Input) return true;
      handling = this.dispatchSessionMessage(ws, activeConnection, {
        type: "session",
        message: {
          type: "plugin.rpc.invoke.request",
          requestId: frame.requestId,
          pluginId: frame.pluginId,
          method: frame.method,
          input: frame.payload,
        },
      });
    } else {
      handling = activeConnection.session.handleBinaryFrame(decodedFrame, ws);
    }
    void Promise.resolve(handling).catch((error: unknown) => {
      this.handleRawMessageError({
        ws,
        data: buffer,
        error,
        log: activeConnection.connectionLogger,
      });
    });
    return true;
  }

  private handlePendingConnectionMessage(params: {
    ws: WebSocketLike;
    message: WSInboundMessage;
    pendingConnection: PendingConnection;
  }): void {
    const { ws, message, pendingConnection } = params;
    const refusal = pendingConnection.upgradeRefusal;
    // A refused socket gets to say `hello`, and then only to prove a saved sign-in.
    if (refusal && !pendingConnection.challengeState && message.type !== "hello") {
      this.refuseUpgrade(ws, pendingConnection, refusal);
      return;
    }
    if (
      message.type === "hello" &&
      !pendingConnection.authenticating &&
      !pendingConnection.challengeState
    ) {
      void this.handleHelloSafely({
        ws,
        message,
        pending: pendingConnection,
      });
      return;
    }

    if (
      message.type === "hello.proof" &&
      !pendingConnection.authenticating &&
      pendingConnection.challengeState
    ) {
      const challengeState = pendingConnection.challengeState;
      // The challenge stays on the pending connection: it marks a device sign-in still in flight.
      pendingConnection.authenticating = true;
      void this.handleHelloProofSafely({
        ws,
        proof: message,
        challengeState,
        pending: pendingConnection,
      });
      return;
    }

    if (
      message.type === "tunnel_hello" &&
      !pendingConnection.authenticating &&
      !pendingConnection.challengeState
    ) {
      this.handleTunnelHello({
        ws,
        message,
        pending: pendingConnection,
      });
      return;
    }

    pendingConnection.connectionLogger.warn(
      {
        messageType: message.type,
      },
      "Rejected pending message before hello",
    );
    this.incrementRuntimeCounter("pendingMessageRejectedBeforeHello");
    this.clearPendingConnection(ws);
    try {
      ws.close(WS_CLOSE_INVALID_HELLO, "Session message before hello");
    } catch {
      // ignore close errors
    }
  }

  private handleTunnelHello(params: {
    ws: WebSocketLike;
    message: WSTunnelHelloMessage;
    pending: PendingConnection;
  }): void {
    const { ws, message, pending } = params;
    this.clearPendingConnection(ws);
    this.socketIdentities.delete(ws);
    this.applicationSocketLease.release(ws);

    const redeemed = this.networkTunnel.redeemTicket(message.ticket);
    if (!redeemed) {
      pending.connectionLogger.warn("Rejected tunnel_hello with invalid or expired ticket");
      this.rejectTunnelHello(
        ws,
        "invalid_ticket",
        "Tunnel ticket is invalid, expired, or already used",
      );
      return;
    }

    // The relay is where an unauthenticated peer is turned away, so a ticket that an open-mode
    // session issued unauthenticated cannot be redeemed there once the relay requires auth.
    const viaRelay = pending.identity.transport === "relay";
    if (
      viaRelay &&
      redeemed.admission?.unprotected === true &&
      this.accessService?.isInviteMandatoryOn("relay") === true
    ) {
      pending.connectionLogger.warn(
        { principalId: redeemed.principalId },
        "Rejected relay tunnel_hello from an unauthenticated session",
      );
      this.rejectTunnelHello(
        ws,
        "unauthorized",
        "The relay requires authentication to open network tunnels",
      );
      return;
    }

    // A socket admitted before its first frame (a routed host channel or a Hub
    // socket) also carries the authority ceiling it was admitted with.
    const admittedCeiling = pending.admission?.permissions ?? null;
    if (
      !redeemed.permissions.includes("workspace.write") ||
      (admittedCeiling && !admittedCeiling.includes("workspace.write"))
    ) {
      pending.connectionLogger.warn(
        { principalId: redeemed.principalId },
        "Rejected tunnel_hello lacking workspace.write permission",
      );
      this.rejectTunnelHello(
        ws,
        "unauthorized",
        "Principal is not authorized to open network tunnels",
      );
      return;
    }

    // Mark handed off synchronously before attaching TunnelSession so subsequent
    // binary frames (including pipelined frames on EncryptedRelaySocket) bypass
    // WebSocketServer and FrameTransport completely.
    this.handedOffTunnelSockets.add(ws);
    this.frameSockets.delete(ws);
    this.networkTunnel.attachTunnelSocket(ws, {
      principalId: redeemed.principalId,
      sessionId: redeemed.sessionId,
      // The tunnel came through the relay whatever transport its issuer used.
      admission: redeemed.admission
        ? { ...redeemed.admission, viaRelay: redeemed.admission.viaRelay || viaRelay }
        : undefined,
      logger: pending.connectionLogger,
    });
  }

  private rejectTunnelHello(ws: WebSocketLike, code: string, message: string): void {
    const closeSocket = () => {
      try {
        ws.close(WS_CLOSE_DAEMON_AUTH_FAILED, message);
      } catch {
        // ignore close errors
      }
    };
    try {
      const payload = JSON.stringify({ type: "tunnel_error", code, message });
      const sendResult = ws.send(payload);
      if (sendResult && typeof sendResult.then === "function") {
        void sendResult.catch(() => undefined).finally(closeSocket);
        return;
      }
    } catch {
      // fall through to close
    }
    closeSocket();
  }

  private resolveEffectiveCallerPermissions(identity: {
    accountId?: string;
    permissionCeiling?: readonly DaemonPermission[];
    fallbackPermissions: readonly DaemonPermission[];
  }): {
    resolved: ReturnType<AccessService["resolveAccount"]>;
    permissions: DaemonPermission[];
  } {
    if (identity.accountId && this.accessService) {
      const resolved = this.accessService.resolveAccount(
        identity.accountId,
        identity.permissionCeiling,
      );
      return { resolved, permissions: resolved?.permissions ?? [] };
    }
    return {
      resolved: null,
      permissions: intersectPermissions(identity.fallbackPermissions, identity.permissionCeiling),
    };
  }

  private resolveScopedPermissions(caller: PluginScopedSessionIdentity): DaemonPermission[] {
    return this.resolveEffectiveCallerPermissions({
      accountId: caller.accountId,
      permissionCeiling: caller.permissionCeiling,
      fallbackPermissions: caller.permissions,
    }).permissions;
  }

  private resolveScopedScope(caller: PluginScopedSessionIdentity): SessionScope | undefined {
    if (caller.parentSessionId) {
      for (const connection of this.snapshotSessionConnections()) {
        if (connection.session.getSessionId() === caller.parentSessionId) {
          return connection.session.getScope();
        }
      }
    }
    return caller.scope;
  }

  private isAnyPluginSocket(ws: WebSocketLike): boolean {
    return this.pluginSockets.has(ws);
  }

  private handleRawMessage(
    ws: WebSocketLike,
    data: Buffer | ArrayBuffer | Buffer[] | string,
  ): void {
    if (
      this.connectionLifecycle === "stopping" ||
      (this.connectionLifecycle === "starting" && !this.isAnyPluginSocket(ws))
    ) {
      return;
    }

    this.applicationSocketLease.renew(ws);

    const activeConnection = this.sessions.get(ws);
    const pendingConnection = this.pendingConnections.get(ws);
    const log =
      activeConnection?.connectionLogger ?? pendingConnection?.connectionLogger ?? this.logger;

    try {
      const buffer = bufferFromWsData(data);
      const binaryHandled = this.maybeHandleBinaryFrame({
        ws,
        buffer,
        activeConnection,
        log,
      });
      if (binaryHandled) {
        return;
      }

      const parsed = JSON.parse(buffer.toString());
      const parsedMessage = safeParseSkippingUnknownVariants(WSInboundMessageSchema, parsed);
      if (!parsedMessage.success) {
        this.handleInvalidInboundMessage({
          ws,
          parsed,
          parsedMessage,
          pendingConnection,
          activeConnection,
          log,
        });
        return;
      }

      const message = parsedMessage.data;
      this.recordInboundMessageType(message.type);
      logSkippedInboundElements(log, message, parsedMessage.skipped);

      if (message.type === "ping" && activeConnection) {
        // A plugin socket is IPC to a child this daemon already supervises, not
        // an abandonable application socket.
        if (!this.isAnyPluginSocket(ws)) {
          this.applicationSocketLease.claim(ws);
        }
        this.sendToClient(ws, { type: "pong" });
        return;
      }

      if (pendingConnection) {
        this.handlePendingConnectionMessage({
          ws,
          message,
          pendingConnection,
        });
        return;
      }

      if (message.type === "recording_state") {
        return;
      }

      if (!activeConnection) {
        this.incrementRuntimeCounter("missingConnectionForMessage");
        this.logger.error("No connection found for websocket");
        return;
      }

      if (isHandshakeMessage(message)) {
        this.incrementRuntimeCounter("unexpectedHelloOnActiveConnection");
        activeConnection.connectionLogger.warn(
          { messageType: message.type },
          "Received unexpected handshake on active connection",
        );
        try {
          ws.close(WS_CLOSE_INVALID_HELLO, "Unexpected hello");
        } catch {
          // ignore close errors
        }
        return;
      }

      if (message.type === "session") {
        void this.dispatchSessionMessage(ws, activeConnection, message).catch((error: unknown) => {
          this.handleRawMessageError({ ws, data, error, log: activeConnection.connectionLogger });
        });
      }
    } catch (error) {
      this.handleRawMessageError({ ws, data, error, log });
    }
  }

  private hostLink(ws: WebSocketLike, connection: SessionConnection): DaemonLinkEndpoint {
    let link = this.hostLinks.get(ws);
    if (!link) {
      link = new DaemonLinkEndpoint({
        identity: JSON.stringify([connection.principalId, connection.clientId]),
        permissions: () => connection.session.getPermissions(),
        routed: () => connection.session.isRouted(),
        bufferedAmount: () => this.socketBufferedAmount(ws),
        delivery: connection.session.delivery,
        admit: (socket, permissions) => {
          this.socketViaSessionIds.set(socket, connection.session.getSessionId());
          return this.attachSocket(socket, undefined, undefined, false, {
            principalId: connection.principalId,
            permissions,
            authMethod: connection.authMethod,
          });
        },
        onChannelsChanged: () => this.connectedClientsNotifier.notify(),
      });
      this.hostLinks.set(ws, link);
      connection.servesHostLink = true;
      this.connectedClientsNotifier.notify();
    }
    return link;
  }

  private async dispatchSessionMessage(
    ws: WebSocketLike,
    activeConnection: SessionConnection,
    message: Extract<WSInboundMessage, { type: "session" }>,
  ): Promise<void> {
    const link =
      message.message.type === "hosts.link.open.request" || this.hostLinks.has(ws)
        ? this.hostLink(ws, activeConnection)
        : null;
    if (link?.handles(message.message)) {
      await activeConnection.session.delivery.request(ws, message.message, () =>
        link.dispatch(message.message),
      );
      return;
    }
    this.recordInboundSessionRequestType(message.message.type);
    const controlRpc = getControlRpcLogInfo(message.message);
    if (controlRpc) {
      const identity = this.socketIdentities.get(ws);
      let connectionFields: Record<string, unknown>;
      if (identity) {
        connectionFields = toConnectionLogFields(identity);
      } else {
        connectionFields = { clientId: activeConnection.clientId };
      }
      activeConnection.connectionLogger.warn(
        {
          ...connectionFields,
          ...controlRpc,
        },
        "ws_control_rpc_received",
      );
    }
    const session = activeConnection.session;
    const sessionInflightAtStart = (this.sessionInflightCounts.get(session) ?? 0) + 1;
    this.sessionInflightCounts.set(session, sessionInflightAtStart);
    const daemonInflightAtStart = this.daemonInflightRequests + 1;
    this.daemonInflightRequests = daemonInflightAtStart;
    const tracker: InflightRequestTracker = {
      session,
      sessionPeak: sessionInflightAtStart,
      daemonPeak: daemonInflightAtStart,
    };
    for (const active of this.activeInflightTrackers) {
      if (active.session === session && sessionInflightAtStart > active.sessionPeak) {
        active.sessionPeak = sessionInflightAtStart;
      }
      if (daemonInflightAtStart > active.daemonPeak) {
        active.daemonPeak = daemonInflightAtStart;
      }
    }
    this.activeInflightTrackers.add(tracker);

    const startMs = this.monotonicNow();
    try {
      await session.handleMessage(message.message, ws);
    } finally {
      this.activeInflightTrackers.delete(tracker);
      this.daemonInflightRequests = Math.max(0, this.daemonInflightRequests - 1);
      const nextSessionInflight = (this.sessionInflightCounts.get(session) ?? 1) - 1;
      if (nextSessionInflight <= 0) {
        this.sessionInflightCounts.delete(session);
      } else {
        this.sessionInflightCounts.set(session, nextSessionInflight);
      }
    }
    const endMs = this.monotonicNow();
    const durationMs = endMs - startMs;
    this.recordRequestLatency(message.message.type, durationMs);

    if (durationMs >= SLOW_REQUEST_THRESHOLD_MS) {
      const suspend = this.suspendGapDetector.measureOverlap(startMs, endMs);
      activeConnection.connectionLogger.warn(
        {
          requestType: message.message.type,
          ...getPluginRpcLogFields(message.message),
          durationMs: Math.round(durationMs),
          inflightRequests: tracker.sessionPeak,
          inflightAtStart: sessionInflightAtStart,
          daemonInflightRequests: tracker.daemonPeak,
          daemonInflightAtStart,
          ...(suspend.spannedSuspend
            ? { spannedSuspend: true, suspendGapMs: suspend.suspendGapMs }
            : {}),
        },
        "ws_slow_request",
      );
    }
  }

  private handleRawMessageError(params: {
    ws: WebSocketLike;
    data: Buffer | ArrayBuffer | Buffer[] | string;
    error: unknown;
    log: pino.Logger;
  }): void {
    const { ws, data, error, log } = params;
    const err = error instanceof Error ? error : new Error(String(error));
    // Inbound frames can contain hello.auth.password or session secrets.
    log.error({ errorName: err.name }, "Failed to parse/handle message");

    if (this.pendingConnections.has(ws)) {
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestInfo = extractRequestInfoFromUnknownWsInbound(
      this.decodeRawMessagePayloadForError(data),
    );
    this.sessions.get(ws)?.session.delivery.protocolFailure(ws, {
      ...requestInfo,
      error: `Invalid message: ${err.message}`,
      code: "invalid_message",
    });
  }

  private decodeRawMessagePayloadForError(data: Buffer | ArrayBuffer | Buffer[] | string): unknown {
    try {
      return JSON.parse(bufferFromWsData(data).toString());
    } catch {
      return null;
    }
  }

  private incrementRuntimeCounter(counter: keyof WebSocketRuntimeCounters): void {
    this.runtimeMetrics.incrementCounter(counter);
  }

  private recordInboundMessageType(type: string): void {
    this.runtimeMetrics.recordInboundMessage(type);
  }

  private recordInboundSessionRequestType(type: string): void {
    this.runtimeMetrics.recordInboundSessionRequest(type);
  }

  private recordRequestLatency(type: string, durationMs: number): void {
    this.runtimeMetrics.recordRequestLatency(type, durationMs);
  }

  private collectSessionRuntimeMetrics(): WebSocketRuntimeMetrics {
    const uniqueConnections = new Set<SessionConnection>(this.externalSessionsByKey.values());
    let terminalDirectorySubscriptionCount = 0;
    let terminalSubscriptionCount = 0;
    let workspaceGitWatchedDirectoryCount = 0;
    let workspaceGitWorkspaceRecordCount = 0;
    let workspaceGitSubscriptionCount = 0;
    let inflightRequests = 0;
    let peakInflightRequests = 0;

    for (const connection of uniqueConnections) {
      const sessionMetrics = connection.session.getRuntimeMetrics();
      terminalDirectorySubscriptionCount += sessionMetrics.terminalDirectorySubscriptionCount;
      terminalSubscriptionCount += sessionMetrics.terminalSubscriptionCount;
      workspaceGitWatchedDirectoryCount += sessionMetrics.workspaceGitWatchedDirectoryCount;
      workspaceGitWorkspaceRecordCount += sessionMetrics.workspaceGitWorkspaceRecordCount;
      workspaceGitSubscriptionCount += sessionMetrics.workspaceGitSubscriptionCount;
      inflightRequests += sessionMetrics.inflightRequests;
      peakInflightRequests = Math.max(peakInflightRequests, sessionMetrics.peakInflightRequests);
      connection.session.resetPeakInflight();
    }

    return {
      ...this.checkoutDiffManager.getMetrics(),
      terminalDirectorySubscriptionCount,
      terminalSubscriptionCount,
      workspaceGitWatchedDirectoryCount,
      workspaceGitWorkspaceRecordCount,
      workspaceGitSubscriptionCount,
      inflightRequests,
      peakInflightRequests,
    };
  }

  private flushRuntimeMetrics(options?: { final?: boolean }): void {
    const runtimeMetrics = this.runtimeMetrics.snapshotAndReset();
    const activeConnections = new Set<SessionConnection>(this.sessions.values()).size;
    const activeSockets = this.sessions.size;
    const pendingConnections = this.pendingConnections.size;
    const reconnectGraceSessions = [...this.externalSessionsByKey.values()].filter(
      (connection) =>
        connection.sockets.size === 0 && connection.externalDisconnectCleanupTimeout !== null,
    ).length;
    const sessionMetrics = this.collectSessionRuntimeMetrics();
    const agentSnapshot = this.agentManager.getMetricsSnapshot();
    const gitCommandMetrics = snapshotGitCommandRuntimeMetrics();
    const loggedMetrics = {
      windowMs: runtimeMetrics.windowMs,
      final: Boolean(options?.final),
      sessions: {
        activeConnections,
        externalSessionKeys: this.externalSessionsByKey.size,
        reconnectGraceSessions,
      },
      sockets: {
        activeSockets,
        pendingConnections,
      },
      counters: runtimeMetrics.counters,
      inboundMessageTypesTop: runtimeMetrics.inboundMessageTypesTop,
      inboundSessionRequestTypesTop: runtimeMetrics.inboundSessionRequestTypesTop,
      outboundMessageTypesTop: runtimeMetrics.outboundMessageTypesTop,
      outboundSessionMessageTypesTop: runtimeMetrics.outboundSessionMessageTypesTop,
      outboundAgentStreamTypesTop: runtimeMetrics.outboundAgentStreamTypesTop,
      outboundAgentStreamAgentsTop: runtimeMetrics.outboundAgentStreamAgentsTop,
      outboundBinaryFrameTypesTop: runtimeMetrics.outboundBinaryFrameTypesTop,
      bufferedAmount: runtimeMetrics.bufferedAmount,
      eventLoopDelay: this.snapshotEventLoopDelay(),
      uptimeSeconds: getProcessUptimeSeconds(),
      memory: getProcessMemoryDiagnostics(),
      runtime: sessionMetrics,
      latency: runtimeMetrics.latency,
      agents: agentSnapshot,
      git: {
        commands: gitCommandMetrics,
        workspaceService: this.workspaceGitService.getMetrics(),
      },
    } satisfies WebSocketRuntimeMetricsLogPayload;

    this.lastRuntimeMetricsSnapshot = {
      collectedAt: new Date().toISOString(),
      ...loggedMetrics,
    };
    this.logger.info(loggedMetrics, "ws_runtime_metrics");
  }

  private getClientActivityState(session: Session, source: object): ClientPresenceState {
    const activity = session.getClientActivity(source);
    if (!activity) {
      return {
        appVisible: false,
        focusedAgentId: null,
        focusedTerminalId: null,
        lastActivityAtMs: null,
      };
    }

    return {
      appVisible: activity.appVisible,
      focusedAgentId: activity.focusedAgentId,
      focusedTerminalId: activity.focusedTerminalId,
      lastActivityAtMs: activity.lastActivityAt.getTime(),
    };
  }

  private async broadcastAgentAttention(params: AgentAttentionEvent): Promise<void> {
    const agent = this.agentManager.getAgent(params.agentId);
    if (!agent?.workspaceId) {
      return;
    }
    const clientEntries: Array<{
      ws: WebSocketLike;
      state: ClientPresenceState;
    }> = [];

    for (const [ws, connection] of this.sessions) {
      if (
        !(await connection.session.supportsAgentWorkspaceForSource(agent.workspaceId, ws)) ||
        (connection.session.delivery.isModern(ws)
          ? !connection.session.wantsSourceEvent(ws, "agent_attention_required")
          : !(await connection.session.subscribesToAgent(agent, ws)))
      )
        continue;
      clientEntries.push({
        ws,
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "agent_attention_required"),
    );
    const allStates = notificationEntries.map((e) => e.state);
    const nowMs = Date.now();
    const assistantMessage =
      params.reason === "finished" && params.finishedTurnId !== undefined
        ? await this.agentManager.getLastAssistantMessage(params.agentId, params.finishedTurnId)
        : null;
    const notification = buildAgentAttentionNotificationPayload({
      reason: params.reason,
      serverId: this.serverId,
      workspaceId: agent.workspaceId,
      agentId: params.agentId,
      assistantMessage,
      permissionRequest: findLatestPermissionRequest(agent.pendingPermissions),
    });

    const plan = this.planOncePerUnreadFinish(
      params,
      computeNotificationPlan({
        allStates,
        focusTarget: { kind: "agent", id: params.agentId },
        pushEligible: isPushEligibleAttentionReason(params.reason),
        nowMs,
      }),
    );

    if (plan.shouldPush) {
      void this.pushNotificationSender
        .send(notification, { kind: "agent", reason: params.reason })
        .catch((err) => {
          this.logger.warn({ err, agentId: params.agentId }, "Failed to send push notification");
        });
    }

    for (const { ws } of clientEntries) {
      const shouldNotify =
        plan.inAppRecipientIndex !== null &&
        notificationEntries[plan.inAppRecipientIndex]?.ws === ws;
      const timestamp = new Date().toISOString();
      const connection = this.sessions.get(ws);
      const attentionPayload = {
        agentId: params.agentId,
        reason: params.reason,
        timestamp,
        shouldNotify,
        notification,
      };
      const message = wrapSessionMessage(
        connection?.session.delivery.isModern(ws) ||
          connection?.session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, ws)
          ? {
              type: "agent_attention_required",
              payload: attentionPayload,
            }
          : {
              type: "agent_stream",
              payload: {
                agentId: params.agentId,
                event: {
                  type: "attention_required",
                  provider: params.provider,
                  reason: params.reason,
                  timestamp,
                  shouldNotify,
                  notification,
                },
                timestamp,
              },
            },
      );

      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
    }
  }

  public evictAgentNotificationState(agentId: string): void {
    this.notifiedUnreadFinishAt.delete(agentId);
  }

  // An agent can finish many times while its first finish is unread, for example when it
  // reacts to each event of a background task. The user hears about an unread finish once.
  // A finish that was not delivered, because the user had the agent on screen, does not count.
  private planOncePerUnreadFinish(
    params: { agentId: string; reason: string; attentionTimestamp: Date | null },
    plan: NotificationPlan,
  ): NotificationPlan {
    if (params.reason !== "finished" || params.attentionTimestamp === null) {
      return plan;
    }
    const unreadFinishAt = params.attentionTimestamp.getTime();
    if (this.notifiedUnreadFinishAt.get(params.agentId) === unreadFinishAt) {
      return { inAppRecipientIndex: null, shouldPush: false, suppressedByFocus: false };
    }
    if (plan.shouldPush || plan.inAppRecipientIndex !== null) {
      this.notifiedUnreadFinishAt.set(params.agentId, unreadFinishAt);
    }
    return plan;
  }

  private async broadcastTerminalAttention(params: {
    terminalId: string;
    cwd: string;
    workspaceId?: string;
    terminalName: string;
    reason: TerminalAttentionReason;
  }): Promise<void> {
    const clientEntries: Array<{
      ws: WebSocketLike;
      state: ClientPresenceState;
    }> = [];

    for (const [ws, connection] of this.sessions) {
      if (
        connection.session.delivery.isModern(ws)
          ? !connection.session.wantsSourceEvent(ws, "terminal_attention_required")
          : !(await connection.session.subscribesToTerminalDirectory(
              {
                cwd: params.cwd,
                ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
              },
              ws,
            ))
      ) {
        continue;
      }
      clientEntries.push({
        ws,
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "terminal_attention_required"),
    );
    const allStates = notificationEntries.map((e) => e.state);
    const nowMs = Date.now();
    const workspaceId = params.workspaceId;

    const plan = computeNotificationPlan({
      allStates,
      focusTarget: { kind: "terminal", id: params.terminalId },
      pushEligible: true,
      nowMs,
    });

    const title = terminalAttentionTitle(params.reason);
    const body = params.terminalName;

    if (plan.shouldPush) {
      void this.pushNotificationSender
        .send(
          {
            title,
            body,
            data: {
              serverId: this.serverId,
              terminalId: params.terminalId,
              cwd: params.cwd,
              ...(workspaceId ? { workspaceId } : {}),
            },
          },
          { kind: "terminal", reason: params.reason },
        )
        .catch((err) => {
          this.logger.warn(
            { err, terminalId: params.terminalId },
            "Failed to send push notification",
          );
        });
    }

    for (const { ws } of clientEntries) {
      const shouldNotify =
        plan.inAppRecipientIndex !== null &&
        notificationEntries[plan.inAppRecipientIndex]?.ws === ws;
      const message = wrapSessionMessage({
        type: "terminal_attention_required",
        payload: {
          serverId: this.serverId,
          terminalId: params.terminalId,
          cwd: params.cwd,
          ...(workspaceId ? { workspaceId } : {}),
          reason: params.reason,
          title,
          body,
          shouldNotify,
        },
      });
      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
    }
  }

  public sendPluginNotification(params: {
    pluginId: string;
    notificationId: string;
    title: string;
    body: string;
    open?: import("@getpaseo/protocol/messages").PluginNotificationOpenTarget;
    data?: Record<string, import("@getpaseo/protocol/agent-types").JsonValue>;
  }): PluginNotificationDelivery {
    const clientEntries: Array<{
      ws: WebSocketLike;
      state: ClientPresenceState;
    }> = [];

    for (const [ws, connection] of this.sessions) {
      if (this.isAnyPluginSocket(ws)) {
        continue;
      }
      if (!connection.session.wantsSourceEvent(ws, "plugin.notification")) {
        continue;
      }
      clientEntries.push({
        ws,
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "plugin.notification"),
    );
    const allStates = notificationEntries.map((entry) => entry.state);
    const nowMs = Date.now();
    const focusTarget =
      params.open?.type === "agent" && "agentId" in params.open
        ? { kind: "agent" as const, id: params.open.agentId }
        : null;

    const plan = computeNotificationPlan({
      allStates,
      focusTarget,
      pushEligible: true,
      nowMs,
    });

    if (plan.shouldPush) {
      void this.pushNotificationSender
        .send(
          {
            title: params.title,
            body: params.body,
            data: {
              kind: "plugin",
              serverId: this.serverId,
              pluginId: params.pluginId,
              notificationId: params.notificationId,
              ...(params.open ? { open: params.open } : {}),
              ...(params.data ? { data: params.data } : {}),
            },
          },
          { kind: "plugin", pluginId: params.pluginId },
        )
        .catch((err) => {
          this.logger.warn(
            { err, pluginId: params.pluginId, notificationId: params.notificationId },
            "Failed to send plugin push notification",
          );
        });
    }

    for (const { ws } of clientEntries) {
      const shouldNotify =
        plan.inAppRecipientIndex !== null &&
        notificationEntries[plan.inAppRecipientIndex]?.ws === ws;
      const message = wrapSessionMessage({
        type: "plugin.notification",
        payload: {
          serverId: this.serverId,
          pluginId: params.pluginId,
          notificationId: params.notificationId,
          title: params.title,
          body: params.body,
          ...(params.open ? { open: params.open } : {}),
          ...(params.data ? { data: params.data } : {}),
          shouldNotify,
        },
      });
      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
    }

    return plan.suppressedByFocus
      ? { status: "suppressed", reason: "focused" }
      : { status: "delivered" };
  }
}

interface SocketRequestMetadata {
  localEndpoint?: string;
  host?: string;
  origin?: string;
  userAgent?: string;
  remoteAddress?: string;
  proxyForwarded?: boolean;
  headers?: Record<string, string>;
}

function createWebSocketConnectionIdentity(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): WebSocketConnectionIdentity {
  return {
    connectionId: `conn_${randomUUID().replaceAll("-", "")}`,
    transport: metadata?.transport ?? "direct",
    peer: resolveConnectionPeer(requestMetadata, metadata),
    browserOrigin: requestMetadata.origin !== undefined,
    ...(requestMetadata.proxyForwarded ? { proxyForwarded: true } : {}),
    ...(requestMetadata.localEndpoint ? { localEndpoint: requestMetadata.localEndpoint } : {}),
    ...(requestMetadata.host ? { host: requestMetadata.host } : {}),
    ...(requestMetadata.origin ? { origin: requestMetadata.origin } : {}),
    ...(requestMetadata.userAgent ? { userAgent: requestMetadata.userAgent } : {}),
    ...(requestMetadata.remoteAddress ? { remoteAddress: requestMetadata.remoteAddress } : {}),
    ...(requestMetadata.headers ? { headers: requestMetadata.headers } : {}),
    ...(metadata?.relayConnectionId ? { relayConnectionId: metadata.relayConnectionId } : {}),
    ...(metadata?.securityMode ? { securityMode: metadata.securityMode } : {}),
    ...(metadata?.hubDaemonId ? { hubDaemonId: metadata.hubDaemonId } : {}),
  };
}

function logSkippedInboundElements(
  log: pino.Logger,
  message: WSInboundMessage,
  skipped: readonly WirePath[],
): void {
  if (skipped.length === 0) return;
  log.warn(
    {
      messageType: message.type === "session" ? message.message.type : message.type,
      skipped: skipped.map((path) => path.join(".")),
    },
    "Skipped inbound message elements this daemon does not recognize",
  );
}

type HelloConnectionLifecycle =
  | { kind: "reconnectable" }
  | {
      kind: "ephemeral-plugin";
      pluginId: string;
      pluginScope: "service" | "caller";
      parentSessionId?: string;
      transportOverride?: AccessTransport;
    };

/** The same attempt as a device that sent no host password would have made it. */
function withoutHostPassword(
  hello: WSHelloMessage,
  identity: WebSocketConnectionIdentity,
): { hello: WSHelloMessage; identity: WebSocketConnectionIdentity } {
  return {
    hello: hello.auth?.kind === "password" ? { ...hello, auth: undefined } : hello,
    identity: identity.headers
      ? { ...identity, headers: withoutBearerCredential(identity.headers) }
      : identity,
  };
}

function withoutBearerCredential(headers: Record<string, string>): Record<string, string> {
  const kept = { ...headers };
  if (extractHttpBearerToken(kept.authorization) !== null) {
    delete kept.authorization;
  }
  if (extractWsBearerProtocol(kept["sec-websocket-protocol"]) !== null) {
    delete kept["sec-websocket-protocol"];
  }
  return kept;
}

function resolveHelloLifecycle(
  registration: PluginSocketRegistration | undefined,
): HelloConnectionLifecycle {
  if (!registration) {
    return { kind: "reconnectable" };
  }
  if (registration.kind === "service") {
    return {
      kind: "ephemeral-plugin",
      pluginId: registration.pluginId,
      pluginScope: "service",
    };
  }
  return {
    kind: "ephemeral-plugin",
    pluginId: registration.pluginId,
    pluginScope: "caller",
    ...(registration.parentSessionId !== undefined
      ? { parentSessionId: registration.parentSessionId }
      : {}),
    ...(registration.transport !== undefined ? { transportOverride: registration.transport } : {}),
  };
}

function isScopedPluginConnection(
  connection: SessionConnection,
): connection is PluginSessionConnection {
  return connection.lifecycle === "ephemeral-plugin" && connection.pluginScope === "caller";
}

function isScopedPluginConnectionOf(
  connection: SessionConnection,
  parentSessionId: string,
): boolean {
  return isScopedPluginConnection(connection) && connection.parentSessionId === parentSessionId;
}

function inferRejectedAuthMethod(hello: WSHelloMessage): PluginAccessAuthMethod {
  if (hello.invite !== undefined) return "invite";
  if (hello.device !== undefined) return "device_key";
  if (hello.auth?.kind === "password") return "password";
  return "unprotected";
}

function isHandshakeMessage(message: WSInboundMessage): boolean {
  return (
    message.type === "hello" || message.type === "hello.proof" || message.type === "tunnel_hello"
  );
}

function applySessionPermissionCeiling(
  admission: SessionAdmission | null,
  sessionPermissions: readonly DaemonPermission[] | undefined,
): SessionAdmission {
  if (!admission) throw new Error("Admitted hello has no session admission");
  if (!sessionPermissions) return admission;
  return {
    ...admission,
    permissions: intersectPermissions(admission.permissions, sessionPermissions),
  };
}

// A client id is chosen by the client, so two devices of one account can send the same one. The
// device credential keeps them in separate sessions, and a revocation then reaches exactly the
// sockets that connected with it. Under an open policy a device can prove its key before it holds
// a credential, so the proven key separates it from a socket that proved nothing: whatever the
// session later becomes, such as the enrolled device, only sockets that proved the key share it.
function sessionConnectionKey(
  principalId: string,
  clientId: string,
  authMethod: SessionAuthMethod,
  credentialId: string | null | undefined,
  provenDevice: ProvenDeviceIdentity | undefined,
): string {
  const trustScope =
    authMethod === "local_credential" || authMethod === "hub" ? authMethod : "remote";
  return JSON.stringify([
    principalId,
    trustScope,
    clientId,
    credentialId ?? null,
    provenDevice?.publicKeyB64 ?? null,
  ]);
}

function toConnectionLogFields(identity: WebSocketConnectionIdentity): Record<string, string> {
  return {
    connectionId: identity.connectionId,
    transport: identity.transport,
    peer: identity.peer,
    ...(identity.host ? { host: identity.host } : {}),
    ...(identity.origin ? { origin: identity.origin } : {}),
    ...(identity.userAgent ? { userAgent: identity.userAgent } : {}),
    ...(identity.remoteAddress ? { remoteAddress: identity.remoteAddress } : {}),
    ...(identity.relayConnectionId ? { relayConnectionId: identity.relayConnectionId } : {}),
    ...(identity.securityMode ? { securityMode: identity.securityMode } : {}),
    ...(identity.hubDaemonId ? { hubDaemonId: identity.hubDaemonId } : {}),
    ...(identity.clientId ? { clientId: identity.clientId } : {}),
    ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
    ...(identity.appVersion ? { appVersion: identity.appVersion } : {}),
  };
}

function resolveConnectionPeer(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): WebSocketConnectionIdentity["peer"] {
  if (metadata !== undefined) return "external";
  if (!requestMetadata.remoteAddress) return "local_ipc";
  return isLoopbackAddress(requestMetadata.remoteAddress) ? "loopback" : "external";
}

function isLoopbackAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
  return ipv4.startsWith("127.");
}

function extractSocketRequestMetadata(request: unknown): SocketRequestMetadata {
  if (!request || typeof request !== "object") {
    return {};
  }

  const record = request as {
    headers?: Record<string, unknown>;
    url?: unknown;
    socket?: {
      remoteAddress?: unknown;
      localAddress?: unknown;
      localPort?: unknown;
    };
  };

  const host = typeof record.headers?.host === "string" ? record.headers.host : undefined;
  const origin = typeof record.headers?.origin === "string" ? record.headers.origin : undefined;
  const userAgent =
    typeof record.headers?.["user-agent"] === "string" ? record.headers["user-agent"] : undefined;
  const remoteAddress =
    typeof record.socket?.remoteAddress === "string" ? record.socket.remoteAddress : undefined;
  const proxyForwarded = hasProxyForwardingHeaders(record.headers);
  const headers = sanitizeAccessHeaders(record.headers as IncomingMessage["headers"] | undefined);

  return {
    ...(typeof record.socket?.localAddress === "string" &&
    typeof record.socket.localPort === "number"
      ? { localEndpoint: `${record.socket.localAddress}:${record.socket.localPort}` }
      : {}),
    ...(host ? { host } : {}),
    ...(origin ? { origin } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(remoteAddress ? { remoteAddress } : {}),
    ...(proxyForwarded ? { proxyForwarded: true } : {}),
    ...(headers ? { headers } : {}),
  };
}

const PROXY_FORWARDING_HEADERS = new Set([
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
]);

function hasProxyForwardingHeaders(headers: Record<string, unknown> | undefined): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (!PROXY_FORWARDING_HEADERS.has(key.toLowerCase())) continue;
    if (typeof value === "string" && value.trim().length > 0) return true;
    if (
      Array.isArray(value) &&
      value.some((entry) => typeof entry === "string" && entry.trim().length > 0)
    ) {
      return true;
    }
  }
  return false;
}

function isLoopbackHostHeader(host: string): boolean {
  const authority = parseHostAuthority(host);
  if (!authority) return false;
  return authority.hostname === "localhost" || isLoopbackAddress(authority.hostname);
}

interface HostAuthority {
  hostname: string;
  port: string | null;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function parseHostAuthority(host: string): HostAuthority | null {
  const trimmed = host.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) {
      return null;
    }
    const hostname = stripIpv6Brackets(trimmed.slice(0, end + 1)).toLowerCase();
    const rest = trimmed.slice(end + 1);
    if (!rest) {
      return { hostname, port: null };
    }
    if (!rest.startsWith(":")) {
      return null;
    }
    const port = rest.slice(1);
    return port ? { hostname, port } : null;
  }

  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  if (trimmed.indexOf(":", firstColon + 1) !== -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  const hostname = trimmed.slice(0, firstColon).toLowerCase();
  const port = trimmed.slice(firstColon + 1);
  return hostname && port ? { hostname, port } : null;
}

function defaultPortForOriginProtocol(protocol: string): string | null {
  if (protocol === "http:") {
    return "80";
  }
  if (protocol === "https:") {
    return "443";
  }
  return null;
}

const CANONICAL_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0:0:0:0:0:0:0:1"]);

// Only canonical loopback hosts are interchangeable; *.localhost subdomains and
// sibling 127.x.y.z addresses remain distinct origins.
function isLoopbackAlias(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname).toLowerCase();
  return CANONICAL_LOOPBACK_HOSTS.has(normalized);
}

/**
 * Whether a page at `origin` may talk to the daemon reached at `requestHost`. The WebSocket
 * upgrade and the HTTP CORS check both use it, so a page that can connect can also fetch.
 */
export function isDaemonOriginAllowed(
  origin: string,
  requestHost: string | null,
  allowedOrigins: Set<string>,
): boolean {
  return (
    allowedOrigins.has("*") ||
    allowedOrigins.has(origin) ||
    isWebSocketSameOrigin(origin, requestHost)
  );
}

export function isWebSocketSameOrigin(
  origin: string | undefined,
  requestHost: string | null,
): boolean {
  if (!origin || !requestHost) {
    return false;
  }

  if (origin === `http://${requestHost}` || origin === `https://${requestHost}`) {
    return true;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const originPort = originUrl.port || defaultPortForOriginProtocol(originUrl.protocol);
  if (!originPort) {
    return false;
  }

  const requestAuthority = parseHostAuthority(requestHost);
  if (!requestAuthority) {
    return false;
  }
  const requestPort = requestAuthority.port || defaultPortForOriginProtocol(originUrl.protocol);
  if (originPort !== requestPort) {
    return false;
  }

  return isLoopbackAlias(originUrl.hostname) && isLoopbackAlias(requestAuthority.hostname);
}

function selectWebSocketProtocol(
  protocols: Set<string>,
  hasBearerSupport: boolean,
): string | false {
  if (!hasBearerSupport) {
    return protocols.values().next().value ?? false;
  }

  for (const protocol of protocols) {
    const token = extractWsBearerToken(protocol);
    if (token !== null) {
      return protocol;
    }
  }

  return false;
}

function stringifyCloseReason(reason: unknown): string | null {
  if (typeof reason === "string") {
    return reason.length > 0 ? reason : null;
  }
  if (Buffer.isBuffer(reason)) {
    const text = reason.toString();
    return text.length > 0 ? text : null;
  }
  if (reason == null) {
    return null;
  }
  const text = String(reason);
  return text.length > 0 ? text : null;
}

/** Every plugin RPC shares one request type; name the plugin and method so a slow one can be found. */
function getPluginRpcLogFields(
  message: Extract<WSInboundMessage, { type: "session" }>["message"],
): { pluginId: string; method: string } | null {
  if (
    message.type === "plugin.rpc.invoke.request" ||
    message.type === "plugin.rpc.subscribe.request"
  ) {
    return { pluginId: message.pluginId, method: message.method };
  }
  return null;
}

function getControlRpcLogInfo(
  message: Extract<WSInboundMessage, { type: "session" }>["message"],
): { requestType: string; requestId: string; reason?: string } | null {
  if (message.type === "shutdown_server_request") {
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason: CLIENT_SHUTDOWN_RPC_REASON,
    };
  }
  if (message.type === "restart_server_request") {
    const reason = normalizeClientRestartRpcReason(message.reason);
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason,
    };
  }
  if (message.type === "daemon.update.request") {
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason: "daemon_update",
    };
  }
  return null;
}

function extractRequestInfoFromUnknownWsInbound(
  payload: unknown,
): { requestId: string; requestType?: string } | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const record = payload as {
    type?: unknown;
    requestId?: unknown;
    message?: unknown;
  };

  // Session-wrapped messages
  if (record.type === "session" && record.message && typeof record.message === "object") {
    const msg = record.message as { requestId?: unknown; type?: unknown };
    if (typeof msg.requestId === "string") {
      return {
        requestId: msg.requestId,
        ...(typeof msg.type === "string" ? { requestType: msg.type } : {}),
      };
    }
  }

  // Non-session messages (future-proof)
  if (typeof record.requestId === "string") {
    return {
      requestId: record.requestId,
      ...(typeof record.type === "string" ? { requestType: record.type } : {}),
    };
  }

  return null;
}
