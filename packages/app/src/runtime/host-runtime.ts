import { createHostPluginClientBundleStore } from "@/plugins/client-bundles";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { watchdog } from "@/watchdog";
import { createHostLogger } from "./host-logger";
import {
  createAgentArchiveReconciler,
  type AgentArchiveDesiredState,
  type AgentArchiveReconciler,
  type SetAgentArchiveDesiredBatchItem,
  type SetAgentArchiveDesiredOptions,
} from "./agent-archive-reconciler";
import { agentHistoryQueryKey, allAgentHistoryQueryRootKey } from "@/hooks/agent-history-query-key";
import { createHostChannelTransport } from "@getpaseo/client/internal/hosts";
import type { OwnedSubscription } from "@getpaseo/client";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import {
  createContext,
  createElement,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import equal from "fast-deep-equal/es6";
import {
  DaemonClient,
  createHelloRejectedError,
  normalizeHelloRejection,
  type DaemonClientConfig,
  type DaemonHelloRejection,
  type DeviceKeyStore,
  type ConnectionState,
  type FetchAgentsEntry,
  type FetchAgentsOptions,
} from "@getpaseo/client/internal/daemon-client";
import {
  connectionFromListen,
  createRemoteSshHostConnection,
  findReplacedRelayKey,
  forgetUnreadableHost,
  pinRelayProtectedSecurityInProfiles,
  readHostRegistry,
  upsertHostConnectionInProfiles,
  registryHasConnection,
  relayConnectionFromOffer,
  writeHostRegistry,
  type HostConnection,
  type HostProfile,
  type UnreadableHostEntries,
  isPlaceholderServerId,
} from "@/types/host-connection";
import {
  defaultHostAppearance,
  type HostBadgeDisplay,
  type HostColor,
  type HostIcon,
} from "@/hosts/appearance";
import {
  buildDaemonWebSocketUrl,
  buildRelayWebSocketUrl,
  decodeOfferFragmentPayload,
  normalizeHostPort,
  parseRelayConnectionUri,
  readDirectInviteLink,
  shouldUseTlsForDefaultHostedRelay,
} from "@/utils/daemon-endpoints";
import { resolveAppVersion } from "@/utils/app-version";
import { resolveAppClientIdentity } from "@/devices/client-info";
import { getAppDeviceKeyStore, type AppDeviceKeyStore } from "@/devices/device-key-store";
import { ConnectionOfferSchema, type ConnectionOffer } from "@getpaseo/protocol/connection-offer";
import { HostConfirmations, type HostConfirmationRequest } from "./host-confirmation";
import { shouldUseDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { isWeb } from "@/constants/platform";
import {
  connectToDaemon,
  defaultDaemonConnectionDependencies,
  getConnectionHelloRejection,
  isConnectionIdentityMismatch,
  type DaemonProbeResult,
  probeClient,
} from "@/utils/test-daemon-connection";
import { canRecoverWithPassword } from "@/hosts/host-refusal";
import { keepsSavedPassword } from "@/hosts/saved-password";
import { revocableCredentialId, revokeCredentialAndClose } from "./revoke-credential";
import { getOrCreateClientId } from "@/utils/client-id";
import { z } from "zod";
import { readValidatedString } from "@/storage/validated-storage";
import {
  isLocalIpcConnection,
  orderConnectionsForProbe,
  selectBestConnection,
  selectPriorityUpgradeConnection,
  type ConnectionCandidate,
  type ConnectionProbeState,
} from "@/utils/connection-selection";
import {
  buildDesktopDaemonTransportUrl,
  createDesktopDaemonTransportFactory,
} from "@/desktop/daemon/desktop-daemon-transport";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  archiveProviderSubagentsOptimistic,
  type ArchiveProviderSubagentsOptimisticResult,
} from "@/subagents/provider-store";
import {
  useSessionStore,
  toDaemonServerInfo,
  type Agent,
  type WorkspaceDescriptor,
  type ProjectDescriptor,
} from "@/stores/session-store";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import { useWorkspaceSetupStore } from "@/stores/workspace-setup-store";
import { invalidateCheckoutGitQueriesForServer } from "@/git/query-keys";
import { queryClient } from "@/data/query-client";
import {
  invalidateServerDataQueriesAfterReconnect,
  mountServerDataPushRouter,
} from "@/data/push-router";
import {
  getDesktopBrowserHostRegistration,
  mountBrowserAutomationDaemonClientHandler,
} from "@/desktop/browser/automation/handler";
import { schedulesQueryBaseKey } from "@/schedules/aggregated-schedules";
import { mountHeartbeatSync } from "@/schedules/heartbeat-sync";
import {
  applyFailedStartupSettings,
  discardFailedStartupSettings,
} from "@/composer/provider-switch";
import { DirectorySync, type RefreshAgentDirectoryResult } from "@/runtime/directory-sync";
import { ReplicaCache } from "@/runtime/replica-cache";
import type { ReplicaRowStore } from "@/runtime/replica-cache/row-store";
import { createReplicaRowStore } from "@/runtime/replica-cache/row-store-factory";
import {
  createTimelineReplica,
  createViewedTimelineOwner,
  type TimelineReplica,
  type TimelineResponseApplyOptions,
  type TimelineSettledOutcome,
  type ViewedTimelineOwner,
  type ViewedTimelineOwnerPorts,
} from "@/timeline/viewed-timeline-sync";
import { projectIconCache } from "@/projects/icon-cache";
import { createPerformanceTrace } from "@/performance/native-trace";
import { revokePushNotifications } from "@/push-notifications";
import { forgetHostRefusal } from "@/hosts/host-refusal-sheet-store";
import { createAppFrameCodecs } from "./frame-codecs";
import { createAppWebSocketFactory } from "./websocket-factory";

export type HostRuntimeConnectionStatus = "idle" | "connecting" | "online" | "offline" | "error";
export type HostRegistryStatus = "loading" | "ready";

/** One pairing flow started with `HostRuntimeStore.beginLinkPairing`. */
export interface LinkPairing {
  /** The saved host this flow is restricted to, when it is. */
  readonly expectedServerId?: string;
  /** Probes the linked host and saves it once it admits this device. Connection errors throw. */
  submit(link: string, password?: string): Promise<LinkPairingResult>;
  /** Connects a direct address the caller already parsed, redeeming its invite if it has one. */
  submitDirect(
    target: { endpoint: string; useTls: boolean; invite?: string },
    password?: string,
  ): Promise<LinkPairingResult>;
}

/** One submission to a pairing flow. */
interface LinkSubmission {
  /** The link came from outside the app, so replacing a login has to be asked about. */
  outside: boolean;
  /** Ends this sign-in, keeping nothing from it. */
  signal: AbortSignal | undefined;
}

/** One link from outside, and the sign-ins submitted to its pairing. */
interface LinkImport {
  key: string;
  /** Ends this import's sign-ins, and no other's. */
  cancellation: AbortController;
  /** The import until it settles. */
  running: Promise<ConnectionLinkImport> | null;
}

/** Restricts a pairing flow to one saved host, such as the one that refused this device. */
export interface LinkPairingScope {
  expectedServerId?: string;
}

/**
 * The host answered and would not admit this device; `password_required` when a password still can.
 * Two members rather than one status union, so callers can narrow each away.
 */
export type LinkRejection =
  | { status: "password_required"; helloRejection: DaemonHelloRejection }
  | { status: "refused"; helloRejection: DaemonHelloRejection };

/** A link turned down because the flow is restricted to another host than the one it names. */
export interface WrongHostLink {
  status: "wrong_host";
  /** The host the link names, or null if unknown. */
  serverId: string | null;
  expectedServerId: string;
}

export type LinkPairingResult =
  | { status: "connected"; profile: HostProfile; serverId: string; hostname: string | null }
  | { status: "cancelled" }
  | WrongHostLink
  | LinkRejection;

/** Why a link did not connect: the host turned this device down, or no usable answer came. */
export type LinkFailure = LinkRejection | { status: "failed"; message: string };

/** A link that did not connect, for a pairing view to open on. */
export interface PairingResume {
  link: string;
  /** Keeps the user's confirmation, so a password retry does not ask again. */
  pairing: LinkPairing;
  failure: LinkFailure;
}

export type ConnectionLinkImport =
  | { status: "connected"; serverId: string }
  | { status: "cancelled" }
  | WrongHostLink
  | { status: "unpaired"; resume: PairingResume };

export type ActiveConnection =
  | { type: "routed"; endpoint: string; display: string }
  | { type: "directTcp"; endpoint: string; display: string }
  | { type: "directSocket"; endpoint: string; display: "socket" }
  | { type: "directPipe"; endpoint: string; display: "pipe" }
  | { type: "remoteSsh"; endpoint: string; display: string }
  | { type: "relay"; endpoint: string; display: "relay" };

export type HostRuntimeAgentDirectoryStatus =
  | "idle"
  | "initial_loading"
  | "revalidating"
  | "ready"
  | "error_before_first_success"
  | "error_after_ready";

export interface HostRuntimeSnapshot {
  serverId: string;
  activeConnectionId: string | null;
  activeConnection: ActiveConnection | null;
  connectionStatus: HostRuntimeConnectionStatus;
  client: DaemonClient | null;
  lastError: string | null;
  helloRejection?: DaemonHelloRejection | null;
  helloRejectionEpisode?: number;
  lastOnlineAt: string | null;
  agentDirectoryStatus: HostRuntimeAgentDirectoryStatus;
  agentDirectoryError: string | null;
  hasEverLoadedAgentDirectory: boolean;
  /** The first connection attempt ended, online or not; later reconnect attempts are retries. */
  hasEverSettledConnection: boolean;
  probeByConnectionId: Map<string, ConnectionProbeState>;
  clientGeneration: number;
  connectionEpoch: number;
}

type HostRuntimeSnapshotPatch = Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>;

function setSnapshotPatchField<Key extends keyof HostRuntimeSnapshotPatch>(
  patch: HostRuntimeSnapshotPatch,
  key: Key,
  value: HostRuntimeSnapshot[Key],
): void {
  patch[key] = value;
}

function isSettledConnectionStatus(status: HostRuntimeConnectionStatus): boolean {
  return status === "online" || status === "offline" || status === "error";
}

export function isHostRuntimeConnected(snapshot: HostRuntimeSnapshot | null): boolean {
  return snapshot?.connectionStatus === "online";
}

export function isHostRuntimeDirectoryLoading(snapshot: HostRuntimeSnapshot | null): boolean {
  if (!snapshot) {
    return true;
  }
  if (
    snapshot.agentDirectoryStatus === "initial_loading" ||
    snapshot.agentDirectoryStatus === "revalidating"
  ) {
    return true;
  }
  return (
    !snapshot.hasEverLoadedAgentDirectory &&
    (snapshot.connectionStatus === "connecting" || snapshot.connectionStatus === "online")
  );
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hashForLog(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return `h_${Math.abs(hash).toString(16)}`;
}

/** A daemon identity that negotiated protected relay security. */
export interface RelaySecurityPin {
  serverId: string;
  daemonPublicKeyB64: string;
}

export interface HostRuntimeControllerDeps {
  createClient: (input: {
    host: HostProfile;
    connection: HostConnection;
    clientId: string;
    runtimeGeneration: number;
    deviceKeys: DeviceKeyStore;
    enrollNewKey?: boolean;
  }) => DaemonClient;
  connectToDaemon: (input: {
    host: HostProfile;
    connection: HostConnection;
    timeoutMs?: number;
    invite?: string;
    enrollNewKey?: boolean;
    deviceKeys: DeviceKeyStore;
    /** Abandons the sign-in before the host can admit it. */
    signal?: AbortSignal;
  }) => Promise<DaemonProbeResult<DaemonClient>>;
  getClientId: () => Promise<string>;
  readInitialConnectionHint?: () => InitialDaemonConnectionHint | null;
  mountClientHandlers?: (input: {
    client: DaemonClient;
    host: HostProfile;
    connection: HostConnection;
  }) => () => void;
}

export interface HostRuntimeStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

/** A client that already signed in, to be used as the host's connection. */
export interface AdoptedConnection {
  connectionId: string;
  existingClient: DaemonClient;
}

type PasswordSignIn =
  | { status: "signed_in"; connectionId: string; client: DaemonClient }
  | Exclude<HostPasswordSubmissionResult, { status: "online" }>;

export interface HostRuntimeStartOptions {
  autoProbe?: boolean;
  initialConnection?: AdoptedConnection;
}

const PROBE_TICK_MS = 2_000;
const PROBE_STEADY_MS = 10_000;
const PROBE_MAX_BACKOFF_MS = 30_000;
const PROBE_INACTIVE_WHILE_ONLINE_INITIAL_MS = 120_000;
const PROBE_INACTIVE_WHILE_ONLINE_MAX_MS = 30 * 60_000;
const ACTIVE_RTT_WINDOW_MS = 60_000;
const ADAPTIVE_SWITCH_THRESHOLD_MS = 40;
const ADAPTIVE_SWITCH_MIN_IMPROVEMENT_RATIO = 0.35;
const MAX_STALE_TIMELINE_PAGE_ATTEMPTS = 3;
const ADAPTIVE_SWITCH_CONSECUTIVE_PROBES = 3;
const CONFIGURED_OVERRIDE_BOOTSTRAP_RETRY_MS = 1_000;

function toActiveConnection(connection: HostConnection): ActiveConnection {
  if (connection.type === "routed")
    return {
      type: "routed",
      endpoint: connection.originServerId,
      display: `via ${connection.originServerId}`,
    };
  if (connection.type === "directSocket") {
    return {
      type: "directSocket",
      endpoint: connection.path,
      display: "socket",
    };
  }
  if (connection.type === "directPipe") {
    return {
      type: "directPipe",
      endpoint: connection.path,
      display: "pipe",
    };
  }
  if (connection.type === "remoteSsh") {
    return {
      type: "remoteSsh",
      endpoint: connection.host,
      display: connection.host,
    };
  }
  if (connection.type === "directTcp") {
    return {
      type: "directTcp",
      endpoint: connection.endpoint,
      display: connection.endpoint,
    };
  }
  return {
    type: "relay",
    endpoint: connection.relayEndpoint,
    display: "relay",
  };
}

type HostRuntimeConnectionMachineState =
  | { tag: "booting" }
  | {
      tag: "connecting";
      activeConnectionId: string;
      activeConnection: ActiveConnection;
    }
  | {
      tag: "online";
      activeConnectionId: string;
      activeConnection: ActiveConnection;
      lastOnlineAt: string;
    }
  | {
      tag: "offline";
      activeConnectionId: string | null;
      activeConnection: ActiveConnection | null;
    }
  | {
      tag: "error";
      activeConnectionId: string | null;
      activeConnection: ActiveConnection | null;
      message: string;
    };

type HostRuntimeConnectionMachineEvent =
  | { type: "select_connection"; connectionId: string; connection: ActiveConnection }
  | { type: "client_state"; state: ConnectionState; lastError: string | null }
  | { type: "connect_failed"; message: string }
  | { type: "active_connection_removed" }
  | { type: "no_connections" }
  | { type: "stopped" };

function extractPreviousConnectionRef(state: HostRuntimeConnectionMachineState): {
  id: string | null;
  connection: ActiveConnection | null;
} {
  if (
    state.tag === "connecting" ||
    state.tag === "online" ||
    state.tag === "offline" ||
    state.tag === "error"
  ) {
    return { id: state.activeConnectionId, connection: state.activeConnection };
  }
  return { id: null, connection: null };
}

function buildConnectionStateFromStatus(
  previousActiveConnectionId: string,
  previousActiveConnection: ActiveConnection,
  event: Extract<HostRuntimeConnectionMachineEvent, { type: "client_state" }>,
): HostRuntimeConnectionMachineState | null {
  const status = event.state.status;
  if (status === "connected") {
    return {
      tag: "online",
      activeConnectionId: previousActiveConnectionId,
      activeConnection: previousActiveConnection,
      lastOnlineAt: new Date().toISOString(),
    };
  }
  if (status === "connecting" || status === "idle") {
    return {
      tag: "connecting",
      activeConnectionId: previousActiveConnectionId,
      activeConnection: previousActiveConnection,
    };
  }
  if (status === "disposed") {
    return {
      tag: "offline",
      activeConnectionId: previousActiveConnectionId,
      activeConnection: previousActiveConnection,
    };
  }
  return null;
}

function resolveConnectionStateResult(
  previousActiveConnectionId: string,
  previousActiveConnection: ActiveConnection,
  event: Extract<HostRuntimeConnectionMachineEvent, { type: "client_state" }>,
): HostRuntimeConnectionMachineState {
  const statusResult = buildConnectionStateFromStatus(
    previousActiveConnectionId,
    previousActiveConnection,
    event,
  );
  if (statusResult) return statusResult;

  const disconnectedReason =
    event.state.status === "disconnected" ? (event.state.reason ?? null) : null;
  const reason = disconnectedReason ?? event.lastError ?? null;
  if (!reason || reason === "client_closed") {
    return {
      tag: "offline",
      activeConnectionId: previousActiveConnectionId,
      activeConnection: previousActiveConnection,
    };
  }
  return {
    tag: "error",
    activeConnectionId: previousActiveConnectionId,
    activeConnection: previousActiveConnection,
    message: reason,
  };
}

function nextConnectionMachineState(input: {
  state: HostRuntimeConnectionMachineState;
  event: HostRuntimeConnectionMachineEvent;
}): HostRuntimeConnectionMachineState {
  const { state, event } = input;

  if (event.type === "select_connection") {
    return {
      tag: "connecting",
      activeConnectionId: event.connectionId,
      activeConnection: event.connection,
    };
  }

  if (event.type === "connect_failed") {
    const failed = extractPreviousConnectionRef(state);
    return {
      tag: "error",
      activeConnectionId: failed.id,
      activeConnection: failed.connection,
      message: event.message,
    };
  }

  if (
    event.type === "no_connections" ||
    event.type === "stopped" ||
    event.type === "active_connection_removed"
  ) {
    return {
      tag: "offline",
      activeConnectionId: null,
      activeConnection: null,
    };
  }

  const previous = extractPreviousConnectionRef(state);
  if (!previous.id || !previous.connection) {
    return state.tag === "booting"
      ? state
      : {
          tag: "offline",
          activeConnectionId: null,
          activeConnection: null,
        };
  }

  return resolveConnectionStateResult(previous.id, previous.connection, event);
}

function toSnapshotConnectionPatch(
  state: HostRuntimeConnectionMachineState,
  connectionEpoch: number,
): Pick<
  HostRuntimeSnapshot,
  | "activeConnectionId"
  | "activeConnection"
  | "connectionStatus"
  | "lastError"
  | "lastOnlineAt"
  | "connectionEpoch"
> {
  if (state.tag === "booting") {
    return {
      activeConnectionId: null,
      activeConnection: null,
      connectionStatus: "connecting",
      lastError: null,
      lastOnlineAt: null,
      connectionEpoch,
    };
  }
  if (state.tag === "connecting") {
    return {
      activeConnectionId: state.activeConnectionId,
      activeConnection: state.activeConnection,
      connectionStatus: "connecting",
      lastError: null,
      lastOnlineAt: null,
      connectionEpoch,
    };
  }
  if (state.tag === "online") {
    return {
      activeConnectionId: state.activeConnectionId,
      activeConnection: state.activeConnection,
      connectionStatus: "online",
      lastError: null,
      lastOnlineAt: state.lastOnlineAt,
      connectionEpoch,
    };
  }
  if (state.tag === "offline") {
    return {
      activeConnectionId: state.activeConnectionId,
      activeConnection: state.activeConnection,
      connectionStatus: "offline",
      lastError: null,
      lastOnlineAt: null,
      connectionEpoch,
    };
  }
  return {
    activeConnectionId: state.activeConnectionId,
    activeConnection: state.activeConnection,
    connectionStatus: "error",
    lastError: state.message,
    lastOnlineAt: null,
    connectionEpoch,
  };
}

function buildConnectionCandidates(host: HostProfile): ConnectionCandidate[] {
  return host.connections.map((connection) => ({
    connectionId: connection.id,
    connection,
  }));
}

/**
 * A pin learned from the active client is already enforced by that client, so
 * it keeps running. A pin that arrived from elsewhere (a strict offer) while
 * the active client is still legacy needs a client that enforces it.
 */
function connectionNeedsNewClient(
  previous: HostConnection,
  next: HostConnection,
  activeClient: DaemonClient | null,
): boolean {
  if (previous.type === "relay" && next.type === "relay") {
    const { minimumSecurityMode: previousPin, ...previousRest } = previous;
    const { minimumSecurityMode: nextPin, ...nextRest } = next;
    if (!equal(previousRest, nextRest)) return true;
    return (
      nextPin === "protected" &&
      previousPin !== "protected" &&
      activeClient?.relaySecurityFloor !== "protected"
    );
  }
  return !equal(previous, next);
}

function findConnectionById(host: HostProfile, connectionId: string | null): HostConnection | null {
  if (!connectionId) {
    return null;
  }
  return host.connections.find((connection) => connection.id === connectionId) ?? null;
}

function probeIntervalForConnection(
  firstSeenAt: number,
  isActiveOnline: boolean,
  hasActiveOnlineConnection: boolean,
  inactiveOnlineIntervalMs: number,
  now: number,
): number {
  if (isActiveOnline) {
    return PROBE_STEADY_MS;
  }
  if (hasActiveOnlineConnection) {
    return inactiveOnlineIntervalMs;
  }
  const age = now - firstSeenAt;
  if (age < 10_000) return 2_000;
  if (age < 30_000) return 5_000;
  if (age < 60_000) return PROBE_STEADY_MS;
  return PROBE_MAX_BACKOFF_MS;
}

function createRoutedTransportFactory(
  getOrigin: () => DaemonClient,
  serverId: string,
  scopeId: string,
): ReturnType<typeof createHostChannelTransport> {
  // Resolve the gateway for each attempt, including retries of an adopted probe client.
  return (options) => createHostChannelTransport(getOrigin(), serverId, scopeId, null)(options);
}

export async function buildRoutedProbeClientConfig(params: {
  getOrigin: () => DaemonClient;
  serverId: string;
  capabilities?: DaemonClientConfig["capabilities"];
  trace?: DaemonClientConfig["trace"];
  getClientId?: () => Promise<string>;
  resolveClientIdentity?: typeof resolveAppClientIdentity;
  probeScopeId?: string;
}): Promise<DaemonClientConfig> {
  const clientId = await (params.getClientId ?? getOrCreateClientId)();
  const probeScopeId = params.probeScopeId ?? crypto.randomUUID();
  const appIdentity = (params.resolveClientIdentity ?? resolveAppClientIdentity)();
  return {
    url: "ws://routed-host/ws",
    clientId,
    clientType: appIdentity.clientType,
    clientInfo: appIdentity.clientInfo,
    frameCodecs: createAppFrameCodecs(),
    transportFactory: createRoutedTransportFactory(params.getOrigin, params.serverId, probeScopeId),
    reconnect: { enabled: false },
    logger: createHostLogger(() => params.serverId),
    appVersion: resolveAppVersion() ?? undefined,
    ...(params.capabilities ? { capabilities: params.capabilities } : {}),
    ...(params.trace ? { trace: params.trace } : {}),
    createPluginClientBundleStore: createHostPluginClientBundleStore,
  };
}

function buildRuntimeClientTransportConfig(input: {
  host: HostProfile;
  connection: HostConnection;
  clientId: string;
  base: Omit<DaemonClientConfig, "url">;
  getConnectedOrigin: (serverId: string) => DaemonClient;
}): DaemonClientConfig {
  const { host, connection, clientId, base, getConnectedOrigin } = input;
  const desktopTransportFactory = createDesktopDaemonTransportFactory();
  const webSocketConfig = { webSocketFactory: createAppWebSocketFactory() };

  if (connection.type === "routed") {
    return {
      ...base,
      url: "ws://routed-host/ws",
      transportFactory: createRoutedTransportFactory(
        () => getConnectedOrigin(connection.originServerId),
        host.serverId,
        clientId,
      ),
    };
  }
  if (connection.type === "directSocket" || connection.type === "directPipe") {
    return {
      ...base,
      ...(desktopTransportFactory ? { transportFactory: desktopTransportFactory } : {}),
      url: buildDesktopDaemonTransportUrl({
        transportType: connection.type === "directSocket" ? "socket" : "pipe",
        transportPath: connection.path,
        ...(host.serverId ? { serverId: host.serverId } : {}),
      }),
    };
  }
  if (connection.type === "remoteSsh") {
    if (!desktopTransportFactory) {
      throw new Error("Remote SSH is only available in the desktop app.");
    }
    return {
      ...base,
      transportFactory: desktopTransportFactory,
      url: buildDesktopDaemonTransportUrl({
        transportType: "ssh",
        host: connection.host,
        ...(connection.sshPort !== undefined ? { sshPort: connection.sshPort } : {}),
        ...(connection.daemonPort !== undefined ? { daemonPort: connection.daemonPort } : {}),
      }),
    };
  }
  if (connection.type === "directTcp") {
    return {
      ...base,
      ...webSocketConfig,
      url: buildDaemonWebSocketUrl(connection.endpoint, {
        useTls: connection.useTls ?? false,
      }),
    };
  }
  return {
    ...base,
    ...webSocketConfig,
    url: buildRelayWebSocketUrl({
      endpoint: connection.relayEndpoint,
      useTls: connection.useTls ?? shouldUseTlsForDefaultHostedRelay(connection.relayEndpoint),
      serverId: host.serverId,
      ...(connection.routeId ? { routeId: connection.routeId } : {}),
    }),
    e2ee: {
      enabled: true,
      daemonPublicKeyB64: connection.daemonPublicKeyB64,
      ...(connection.minimumSecurityMode ? { minimumMode: connection.minimumSecurityMode } : {}),
    },
  };
}

export function buildRuntimeClientConfig(input: {
  host: HostProfile;
  connection: HostConnection;
  clientId: string;
  runtimeGeneration: number;
  capabilities?: DaemonClientConfig["capabilities"];
  getConnectedOrigin: (serverId: string) => DaemonClient;
  getDeviceKeyStore?: () => DeviceKeyStore;
  /** Sign in with a new key, replacing this device's saved one once the host takes it. */
  enrollNewKey?: boolean;
}): DaemonClientConfig {
  const { host, connection, clientId, runtimeGeneration } = input;
  const appIdentity = resolveAppClientIdentity();
  const base = {
    suppressSendErrors: true,
    clientId,
    clientType: appIdentity.clientType,
    clientInfo: appIdentity.clientInfo,
    appVersion: resolveAppVersion() ?? undefined,
    runtimeGeneration,
    ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    frameCodecs: createAppFrameCodecs(),
    trace: createPerformanceTrace({ host: host.serverId, connection: connection.id }),
    logger: createHostLogger(() => host.serverId),
    providerSnapshots: "wire",
    createPluginClientBundleStore: createHostPluginClientBundleStore,
    ...(isLocalIpcConnection(connection)
      ? {}
      : { deviceKeyStore: (input.getDeviceKeyStore ?? getAppDeviceKeyStore)() }),
    ...(host.serverId && !isPlaceholderServerId(host.serverId) ? { serverId: host.serverId } : {}),
    ...(host.password ? { password: host.password } : {}),
    ...(input.enrollNewKey ? { deviceAuthMode: "enroll" as const } : {}),
  } satisfies Omit<DaemonClientConfig, "url">;
  return buildRuntimeClientTransportConfig({
    host,
    connection,
    clientId,
    base,
    getConnectedOrigin: input.getConnectedOrigin,
  });
}

function createDefaultDeps(
  resolveOrigin: (serverId: string) => DaemonClient | null = () => null,
): HostRuntimeControllerDeps {
  const browserHostRegistration = getDesktopBrowserHostRegistration();
  const appCapabilities = {
    // The app lists, opens and resumes workspaces that belong to no project.
    [CLIENT_CAPS.projectlessWorkspaces]: true,
    // The app inspects before archiving and confirms the host's warnings, so the host may block an
    // unconfirmed archive instead of archiving and keeping the files.
    [CLIENT_CAPS.workspaceArchiveWarnings]: true,
    // The app filters archivedAt in provider-store selectors and hydrates archived tabs from timeline.get.
    [CLIENT_CAPS.providerSubagentArchive]: true,
    ...(browserHostRegistration ? { [CLIENT_CAPS.browserHost]: browserHostRegistration } : {}),
  };

  const getConnectedOrigin = (serverId: string): DaemonClient => {
    const origin = resolveOrigin(serverId);
    if (!origin?.isConnected) throw new Error(`Origin host ${serverId} is unavailable`);
    return origin;
  };

  return {
    createClient: ({ host, connection, clientId, runtimeGeneration, deviceKeys, enrollNewKey }) =>
      new DaemonClient(
        buildRuntimeClientConfig({
          host,
          connection,
          clientId,
          runtimeGeneration,
          capabilities: appCapabilities,
          getConnectedOrigin,
          getDeviceKeyStore: () => deviceKeys,
          enrollNewKey,
        }),
      ),
    connectToDaemon: async (input) => {
      const { host, connection, timeoutMs, invite, enrollNewKey, deviceKeys, signal } = input;
      if (connection.type === "routed") {
        const client = new DaemonClient(
          await buildRoutedProbeClientConfig({
            getOrigin: () => getConnectedOrigin(connection.originServerId),
            serverId: host.serverId,
            capabilities: appCapabilities,
            trace: createPerformanceTrace({ host: host.serverId, connection: connection.id }),
          }),
        );
        try {
          await client.connect();
          return { client, serverId: host.serverId, hostname: null };
        } catch (error) {
          await client.close();
          throw error;
        }
      }
      return connectToDaemon(
        connection,
        {
          ...(host.serverId ? { serverId: host.serverId } : {}),
          ...(host.password ? { password: host.password } : {}),
          ...(invite ? { invite } : {}),
          ...(enrollNewKey ? { enrollNewKey } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(signal ? { signal } : {}),
          capabilities: appCapabilities,
          trace: createPerformanceTrace({ host: host.serverId, connection: connection.id }),
          createPluginClientBundleStore: createHostPluginClientBundleStore,
        },
        { ...defaultDaemonConnectionDependencies, getDeviceKeyStore: () => deviceKeys },
      );
    },
    getClientId: () => getOrCreateClientId(),
    mountClientHandlers: ({ client, host }) => {
      const unmountPushRouter = mountServerDataPushRouter({
        client,
        queryClient,
        serverId: host.serverId,
      });
      const unmountHeartbeatSync = mountHeartbeatSync({ queryClient, serverId: host.serverId });
      const unmountServerData = () => {
        unmountHeartbeatSync();
        unmountPushRouter();
      };
      if (!browserHostRegistration) {
        return unmountServerData;
      }
      const unmountBrowserAutomation = mountBrowserAutomationDaemonClientHandler(
        client,
        browserHostRegistration,
        { serverId: host.serverId },
      );
      return () => {
        unmountBrowserAutomation();
        unmountServerData();
      };
    },
  };
}

export class HostRuntimeController {
  private readonly deviceKeys: AppDeviceKeyStore;
  private host: HostProfile;
  private deps: HostRuntimeControllerDeps;
  private onReconcileServerId: ((oldId: string, newId: string) => void) | null;
  private onRelayProtectedSecurityNegotiated: ((input: RelaySecurityPin) => void) | null;
  private onAdmittedByKey: ((serverId: string) => void) | null;
  /** The password sign-in under way, so a newer one or a stop can end it. */
  private passwordSignIn: AbortController | null = null;
  private connectionMachineState: HostRuntimeConnectionMachineState;
  private connectionEpoch = 0;
  private snapshot: HostRuntimeSnapshot;
  private listeners = new Set<() => void>();
  private activeClient: DaemonClient | null = null;
  private unsubscribeClientStatus: (() => void) | null = null;
  private unsubscribeClientHandlers: (() => void) | null = null;
  private probeIntervalHandle: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private connectionFirstSeenAt = new Map<string, number>();
  private connectionLastProbedAt = new Map<string, number>();
  private switchCandidateConnectionId: string | null = null;
  private switchCandidateHitCount = 0;
  private inactiveOnlineProbeBackoffStep = 0;
  private activeRttSamples: Array<{ at: number; rttMs: number }> = [];
  private clientIdPromise: Promise<string> | null = null;
  private clientIdHash: string | null = null;
  private hostUpdateVersion = 0;
  private switchRequestVersion = 0;
  private probeRequestVersion = 0;
  private probeCycleInFlight: Promise<void> | null = null;
  private hostUpdateInFlight: Promise<void> | null = null;
  private readonly refusedConnectionIds = new Set<string>();

  constructor(input: {
    host: HostProfile;
    deps?: HostRuntimeControllerDeps;
    deviceKeys?: AppDeviceKeyStore;
    onReconcileServerId?: (oldId: string, newId: string) => void;
    onRelayProtectedSecurityNegotiated?: (input: RelaySecurityPin) => void;
    onAdmittedByKey?: (serverId: string) => void;
  }) {
    this.host = input.host;
    this.deps = input.deps ?? createDefaultDeps();
    this.deviceKeys = input.deviceKeys ?? getAppDeviceKeyStore();
    this.onReconcileServerId = input.onReconcileServerId ?? null;
    this.onRelayProtectedSecurityNegotiated = input.onRelayProtectedSecurityNegotiated ?? null;
    this.onAdmittedByKey = input.onAdmittedByKey ?? null;
    this.connectionMachineState = {
      tag: "booting",
    };
    this.snapshot = {
      serverId: this.host.serverId,
      ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
      client: null,
      helloRejection: null,
      helloRejectionEpisode: 0,
      agentDirectoryStatus: "idle",
      agentDirectoryError: null,
      hasEverLoadedAgentDirectory: false,
      hasEverSettledConnection: false,
      probeByConnectionId: new Map(),
      clientGeneration: 0,
    };
  }

  getSnapshot(): HostRuntimeSnapshot {
    return this.snapshot;
  }

  getClient(): DaemonClient | null {
    return this.snapshot.client;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(options?: HostRuntimeStartOptions): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.trackConnectionFirstSeen();
    if (options?.initialConnection) {
      await this.switchToConnection({
        connectionId: options.initialConnection.connectionId,
        existingClient: options.initialConnection.existingClient,
      });
      if (!this.started) {
        return;
      }
    }
    await this.runProbeCycleNow();
    // stop() can run while startup is pending; a stopped controller never probes again.
    if (!this.started) {
      return;
    }
    if (options?.autoProbe !== false) {
      this.probeIntervalHandle = setInterval(() => {
        void this.runProbeCycleNow();
      }, PROBE_TICK_MS);
    }
  }

  async stop(): Promise<void> {
    this.passwordSignIn?.abort();
    this.hostUpdateVersion += 1;
    this.switchRequestVersion += 1;
    this.probeRequestVersion += 1;
    this.started = false;
    if (this.probeIntervalHandle) {
      clearInterval(this.probeIntervalHandle);
      this.probeIntervalHandle = null;
    }
    if (this.unsubscribeClientStatus) {
      this.unsubscribeClientStatus();
      this.unsubscribeClientStatus = null;
    }
    if (this.unsubscribeClientHandlers) {
      this.unsubscribeClientHandlers();
      this.unsubscribeClientHandlers = null;
    }
    if (this.activeClient) {
      const prev = this.activeClient;
      this.activeClient = null;
      await prev.close().catch(() => undefined);
    }
    this.resetSwitchCandidate();
    this.clearActiveRttSamples();
    this.resetInactiveOnlineProbeBackoff();
    this.applyConnectionEvent({ type: "stopped" });
    this.updateSnapshot({
      ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
      client: null,
    });
  }

  updateHost(host: HostProfile): Promise<void> {
    return this.enqueueHostUpdate(host);
  }

  /**
   * Switches to a client that is already connected, even when the host is online. Its login may be
   * another account, so everything learned before it is dropped.
   */
  adopt(host: HostProfile, adopted: AdoptedConnection): Promise<void> {
    // A password sign-in still dialing was for the login this replaces.
    this.passwordSignIn?.abort();
    return this.enqueueHostUpdate(host, adopted);
  }

  /**
   * Signs in with the password over a client of its own, with a new key, leaving the current login
   * and what is saved as they are. The caller decides what to keep once the host admits it. A later
   * call ends the one before it.
   */
  async signInWithPassword(password: string, timeoutMs: number): Promise<PasswordSignIn> {
    this.passwordSignIn?.abort();
    const attempt = new AbortController();
    this.passwordSignIn = attempt;
    const deadline = Date.now() + timeoutMs;
    const clientId = await this.deps.getClientId();
    const connections = this.passwordSignInOrder();
    let message = "";
    for (const [index, connection] of connections.entries()) {
      if (attempt.signal.aborted) break;
      const client = this.deps.createClient({
        host: { ...this.host, password },
        connection,
        clientId,
        runtimeGeneration: this.snapshot.clientGeneration + 1,
        deviceKeys: this.deviceKeys,
        enrollNewKey: true,
      });
      client.setReconnectEnabled(false);
      // Each connection gets its share of the time left, so one that hangs cannot use it all.
      const share = (deadline - Date.now()) / (connections.length - index);
      try {
        await probeClient(client, share, attempt.signal);
        return { status: "signed_in", connectionId: connection.id, client };
      } catch (error) {
        const rejection = getConnectionHelloRejection(error);
        if (rejection) return { status: "rejected", rejection };
        message = error instanceof Error ? error.message : String(error);
      }
    }
    return { status: "failed", message };
  }

  /** The connection whose refusal asked for the password first, then the usual preference. */
  private passwordSignInOrder(): HostConnection[] {
    const first = [
      ...this.refusedConnectionIds,
      this.snapshot.activeConnectionId,
      this.host.preferredConnectionId,
    ].flatMap((id) => findConnectionById(this.host, id) ?? []);
    return [...new Set([...first, ...this.host.connections])];
  }

  /** Stops this runtime for good and asks the host to revoke the credential it was using. */
  async stopAndRevokeCredential(): Promise<void> {
    // Released first, so the host closing the revoked socket is not reported as a refusal.
    const client = this.releaseActiveClient();
    await this.stop();
    if (client) await revokeCredentialAndClose(client);
  }

  private enqueueHostUpdate(host: HostProfile, adopted?: AdoptedConnection): Promise<void> {
    const updateVersion = ++this.hostUpdateVersion;
    const run = this.performUpdateHost(host, updateVersion, adopted).finally(() => {
      if (this.hostUpdateInFlight === run) {
        this.hostUpdateInFlight = null;
      }
    });
    this.hostUpdateInFlight = run;
    return run;
  }

  async waitForHostUpdate(): Promise<void> {
    if (this.hostUpdateInFlight) {
      await this.hostUpdateInFlight;
    }
  }

  private shouldResetProbesForUpdate(
    host: HostProfile,
    adopting: boolean,
    passwordChanged: boolean,
  ): boolean {
    if (adopting || passwordChanged) return true;
    if (!equal(this.host.connections, host.connections)) return true;
    return (
      this.host.preferredConnectionId !== host.preferredConnectionId &&
      host.preferredConnectionId !== this.snapshot.activeConnectionId
    );
  }

  private async reconcileActiveClientAfterHostUpdate(input: {
    previousHost: HostProfile;
    updateVersion: number;
    passwordChanged: boolean;
  }): Promise<void> {
    const activeConnectionId = this.snapshot.activeConnectionId;
    const previousActiveConnection = findConnectionById(input.previousHost, activeConnectionId);
    const nextActiveConnection = findConnectionById(this.host, activeConnectionId);
    const removedActiveConnection = Boolean(
      activeConnectionId && previousActiveConnection && !nextActiveConnection,
    );
    if (removedActiveConnection) {
      const switchVersion = ++this.switchRequestVersion;
      await this.disposePreviousActiveClient();
      if (!this.isCurrentHostUpdate(input.updateVersion)) return;
      if (this.isCurrentSwitchRequest(switchVersion)) {
        this.applyConnectionEvent({ type: "active_connection_removed" });
        this.updateSnapshot({
          ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
          client: null,
        });
      }
      return;
    }
    if (!activeConnectionId || !previousActiveConnection || !nextActiveConnection) return;
    const needsNewClient =
      connectionNeedsNewClient(previousActiveConnection, nextActiveConnection, this.activeClient) ||
      input.passwordChanged;
    if (!needsNewClient) return;
    this.connectionLastProbedAt.delete(activeConnectionId);
    await this.switchToConnection({
      connectionId: activeConnectionId,
      keepActiveUntilConnected:
        input.passwordChanged && this.snapshot.connectionStatus === "online",
    });
  }

  private async switchToAdoptedClient(adopted: AdoptedConnection): Promise<void> {
    const replaced = this.releaseActiveClient();
    await this.activateConnection(adopted);
    if (!replaced) return;
    // Only a new login leaves the replaced credential unused, and until its key is stored a
    // relaunch still signs in with that one.
    const unused =
      adopted.existingClient.signedInAnew &&
      (await this.deviceKeys.isAdmittedKeyStored(this.host.serverId));
    if (!unused) {
      await replaced.close().catch(() => undefined);
      return;
    }
    await revokeCredentialAndClose(replaced, { replacedBy: adopted.existingClient });
  }

  private async performUpdateHost(
    host: HostProfile,
    updateVersion: number,
    adopted?: AdoptedConnection,
  ): Promise<void> {
    const passwordChanged = this.host.password !== host.password;
    if (this.shouldResetProbesForUpdate(host, Boolean(adopted), passwordChanged)) {
      this.resetProbeState();
      this.resetSwitchCandidate();
      this.resetInactiveOnlineProbeBackoff();
    }
    const previousHost = this.host;
    this.host = host;
    this.trackConnectionFirstSeen();
    if (adopted) {
      await this.switchToAdoptedClient(adopted);
    } else {
      await this.reconcileActiveClientAfterHostUpdate({
        previousHost,
        updateVersion,
        passwordChanged,
      });
    }
    if (!this.isCurrentHostUpdate(updateVersion)) return;
    await this.runProbeCycleNow();
  }

  ensureConnected(options?: { verify?: boolean }): void {
    if (options?.verify) {
      this.resetInactiveOnlineProbeBackoff();
    }
    this.activeClient?.ensureConnected(options);
  }

  async reconnectVia(originServerId: string): Promise<void> {
    const routes = this.host.connections.filter(
      (connection) =>
        connection.type === "routed" &&
        connection.originServerId === originServerId &&
        !this.refusedConnectionIds.has(connection.id),
    );
    if (routes.length === 0 || !this.started || isHostRuntimeConnected(this.snapshot)) return;
    if (routes.some((route) => route.id === this.snapshot.activeConnectionId))
      this.ensureConnected();
    await this.probeCycleInFlight;
    if (!this.started || this.snapshot.connectionStatus === "online") return;
    for (const route of routes) this.connectionLastProbedAt.delete(route.id);
    await this.runProbeCycleNow();
  }

  markAgentDirectorySyncLoading(): void {
    const status = this.snapshot.hasEverLoadedAgentDirectory ? "revalidating" : "initial_loading";
    this.updateSnapshot({
      agentDirectoryStatus: status,
      agentDirectoryError: null,
    });
  }

  markAgentDirectorySyncReady(): void {
    this.updateSnapshot({
      agentDirectoryStatus: "ready",
      agentDirectoryError: null,
      hasEverLoadedAgentDirectory: true,
    });
  }

  markAgentDirectorySyncError(error: string): void {
    const hasEverLoadedAgentDirectory = this.snapshot.hasEverLoadedAgentDirectory;
    this.updateSnapshot({
      agentDirectoryStatus: hasEverLoadedAgentDirectory
        ? "error_after_ready"
        : "error_before_first_success",
      agentDirectoryError: error,
      hasEverLoadedAgentDirectory,
    });
  }

  markAgentDirectorySyncIdle(): void {
    this.updateSnapshot({
      agentDirectoryStatus: this.snapshot.hasEverLoadedAgentDirectory ? "ready" : "idle",
      agentDirectoryError: null,
    });
  }

  markStartupError(message: string): void {
    this.applyConnectionEvent({ type: "connect_failed", message });
    this.updateSnapshot({
      ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
    });
  }

  async activateConnection(input: {
    connectionId: string;
    existingClient?: DaemonClient;
  }): Promise<void> {
    await this.switchToConnection(input);
  }

  /**
   * Measures the active connection's round-trip time when the host is online and no sample has
   * landed yet (for example right after connecting, before the first heartbeat interval fires).
   */
  async refreshActiveLatency(): Promise<void> {
    const activeConnectionId = this.snapshot.activeConnectionId;
    const activeClient = this.snapshot.client;
    if (
      this.snapshot.connectionStatus !== "online" ||
      !activeConnectionId ||
      !activeClient ||
      activeClient.getConnectionState().status !== "connected"
    ) {
      return;
    }
    const existing = this.snapshot.probeByConnectionId.get(activeConnectionId);
    if (existing?.status === "available") {
      return;
    }
    const existingRtt = activeClient.getLastLivenessRttMs();
    if (existingRtt !== null) {
      this.recordActiveLatencySample(activeConnectionId, existingRtt);
      return;
    }
    try {
      const rttMs = await activeClient.measureLatency({ timeoutMs: 3_000 });
      if (
        this.snapshot.activeConnectionId !== activeConnectionId ||
        this.snapshot.client !== activeClient ||
        this.snapshot.connectionStatus !== "online"
      ) {
        return;
      }
      this.recordActiveLatencySample(activeConnectionId, rttMs);
    } catch {
      // A latency probe never drives teardown; the heartbeat owns liveness.
    }
  }

  private setConnectionProbe(connectionId: string, probe: ConnectionProbeState): void {
    const probeByConnectionId = new Map(this.snapshot.probeByConnectionId);
    probeByConnectionId.set(connectionId, probe);
    this.updateSnapshot({ probeByConnectionId });
  }

  private recordActiveLatencySample(connectionId: string, rttMs: number): void {
    this.recordActiveRttSample(rttMs, performance.now());
    this.setConnectionProbe(connectionId, { status: "available", latencyMs: rttMs });
  }

  private resetProbeState(): void {
    this.probeRequestVersion += 1;
    this.probeCycleInFlight = null;
    this.refusedConnectionIds.clear();
    this.connectionLastProbedAt.clear();
    this.updateSnapshot({ helloRejection: null });
  }

  async runProbeCycleNow(options?: { clearRefusals?: boolean }): Promise<void> {
    if (options?.clearRefusals) {
      this.resetProbeState();
    } else if (this.probeCycleInFlight) {
      return this.probeCycleInFlight;
    }

    const cycle = this.runProbeCycle().finally(() => {
      if (this.probeCycleInFlight === cycle) {
        this.probeCycleInFlight = null;
      }
    });
    this.probeCycleInFlight = cycle;
    return cycle;
  }

  private async runProbeCycle(): Promise<void> {
    const requestVersion = ++this.probeRequestVersion;
    if (this.host.connections.length === 0) {
      if (!this.isCurrentProbeRequest(requestVersion)) {
        return;
      }
      this.applyConnectionEvent({ type: "no_connections" });
      this.updateSnapshot({
        ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
        probeByConnectionId: new Map(),
      });
      return;
    }

    const now = performance.now();
    const isOnline = this.snapshot.connectionStatus === "online";
    const activeConnectionId = this.snapshot.activeConnectionId;
    const hasActiveOnlineConnection = isOnline && activeConnectionId !== null;

    const inactiveOnlineIntervalMs = this.inactiveOnlineProbeIntervalMs();
    const connectionsToProbe = orderConnectionsForProbe(
      this.host.connections.filter((connection) => {
        if (this.refusedConnectionIds.has(connection.id)) return false;
        const lastProbed = this.connectionLastProbedAt.get(connection.id);
        if (lastProbed == null) {
          return true;
        }
        const firstSeen = this.connectionFirstSeenAt.get(connection.id) ?? now;
        const isActiveOnline = isOnline && connection.id === activeConnectionId;
        const interval = probeIntervalForConnection(
          firstSeen,
          isActiveOnline,
          hasActiveOnlineConnection,
          inactiveOnlineIntervalMs,
          now,
        );
        return now - lastProbed >= interval;
      }),
      this.host.preferredConnectionId,
    );

    if (connectionsToProbe.length === 0) {
      return;
    }

    const initialProbes = new Map(this.snapshot.probeByConnectionId);
    for (const connection of connectionsToProbe) {
      this.connectionLastProbedAt.set(connection.id, performance.now());
      const existingProbe = initialProbes.get(connection.id);
      const shouldPreserveActiveLatency =
        isOnline && connection.id === activeConnectionId && existingProbe?.status === "available";
      if (!shouldPreserveActiveLatency) {
        initialProbes.set(connection.id, {
          status: "pending",
          latencyMs: null,
        });
      }
    }
    this.updateSnapshot({ probeByConnectionId: initialProbes });

    let remaining = connectionsToProbe.length;
    let probeHelloRejection: DaemonHelloRejection | null = null;
    let activationLock: Promise<void> | null = null;

    // Merge each connection result into the live snapshot map so a slow probe on another
    // connection cannot overwrite a fresher sample (e.g. from refreshActiveLatency) on the active one.
    const publishConnectionProbe = (connectionId: string, probe: ConnectionProbeState): void => {
      if (!this.isCurrentProbeRequest(requestVersion)) {
        return;
      }
      this.setConnectionProbe(connectionId, probe);
    };

    const maybeActivateFirstAvailable = async (
      connectionId: string,
      client: DaemonClient,
    ): Promise<boolean> => {
      while (!this.snapshot.activeConnectionId || !this.snapshot.client) {
        if (!activationLock) {
          activationLock = this.switchToConnection({
            connectionId,
            expectedProbeVersion: requestVersion,
            existingClient: client,
          }).finally(() => {
            activationLock = null;
          });
          await activationLock;
          return (
            this.snapshot.activeConnectionId === connectionId && this.snapshot.client === client
          );
        }
        await activationLock;
      }
      return false;
    };

    const finalizeProbeCycle = async (): Promise<void> => {
      if (remaining > 0 || !this.isCurrentProbeRequest(requestVersion)) {
        return;
      }

      const probeByConnectionId = new Map(this.snapshot.probeByConnectionId);
      const currentActiveConnectionId = this.snapshot.activeConnectionId;
      if (currentActiveConnectionId) {
        this.reconcileActiveProbeWithClient(currentActiveConnectionId, probeByConnectionId);
      }
      const activeProbe = currentActiveConnectionId
        ? probeByConnectionId.get(currentActiveConnectionId)
        : null;

      const activeConnection = findConnectionById(this.host, currentActiveConnectionId);
      if (!currentActiveConnectionId || !this.snapshot.client || !activeConnection) {
        const nextConnectionId = selectBestConnection({
          candidates: buildConnectionCandidates(this.host),
          probeByConnectionId,
          preferredConnectionId: this.host.preferredConnectionId,
        });
        if (nextConnectionId) {
          await this.switchToConnection({
            connectionId: nextConnectionId,
            expectedProbeVersion: requestVersion,
          });
        } else if (probeHelloRejection) {
          const message = createHelloRejectedError(probeHelloRejection).message;
          this.applyConnectionEvent({ type: "connect_failed", message });
          this.updateSnapshot({
            ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
            helloRejection: probeHelloRejection,
          });
        }
        return;
      }

      if (this.isConnectionUnavailable(currentActiveConnectionId, activeProbe)) {
        const nextConnectionId = selectBestConnection({
          candidates: buildConnectionCandidates(this.host),
          probeByConnectionId,
          preferredConnectionId: this.host.preferredConnectionId,
        });
        if (nextConnectionId && nextConnectionId !== currentActiveConnectionId) {
          await this.switchToConnection({
            connectionId: nextConnectionId,
            expectedProbeVersion: requestVersion,
          });
        }
        this.resetSwitchCandidate();
        return;
      }

      const sampledCandidates = connectionsToProbe.filter(
        (connection) => connection.id !== currentActiveConnectionId,
      );
      if (sampledCandidates.length === 0) {
        // An active-only tick carries no evidence about any candidate.
        return;
      }

      await this.evaluateOnlineRouteSwitch({
        activeConnection,
        sampledCandidates,
        probeByConnectionId,
        requestVersion,
      });
    };

    await new Promise<void>((resolve) => {
      const settleProbe = (): void => {
        remaining -= 1;
        void finalizeProbeCycle().finally(() => {
          if (remaining === 0) {
            resolve();
          }
        });
      };

      for (const connection of connectionsToProbe) {
        void (async () => {
          let connectedClient: DaemonClient | null = null;
          let shouldCloseClient = false;
          try {
            const activeClient =
              this.snapshot.activeConnectionId === connection.id ? this.snapshot.client : null;

            if (activeClient) {
              connectedClient = activeClient;
            } else {
              const { client, serverId } = await this.deps.connectToDaemon({
                host: this.host,
                connection,
                deviceKeys: this.deviceKeys,
              });
              if (serverId !== this.host.serverId) {
                if (isPlaceholderServerId(this.host.serverId) && this.onReconcileServerId) {
                  this.onReconcileServerId(this.host.serverId, serverId);
                } else {
                  await client.close().catch(() => undefined);
                  throw new Error(
                    `Connection resolved to ${serverId}, expected ${this.host.serverId}.`,
                  );
                }
              }
              connectedClient = client;
              shouldCloseClient = true;
            }

            if (!this.isCurrentProbeRequest(requestVersion)) {
              return;
            }

            const activated = await maybeActivateFirstAvailable(connection.id, connectedClient);
            shouldCloseClient = shouldCloseClient && !activated;

            if (activeClient) {
              if (activeClient.getConnectionState().status !== "connected") {
                publishConnectionProbe(connection.id, {
                  status: "unavailable",
                  latencyMs: null,
                });
                return;
              }
              const rttMs = activeClient.getLastLivenessRttMs();
              if (!this.isCurrentProbeRequest(requestVersion)) {
                return;
              }
              if (rttMs !== null) {
                this.recordActiveRttSample(rttMs, performance.now());
                publishConnectionProbe(connection.id, {
                  status: "available",
                  latencyMs: rttMs,
                });
              }
              return;
            }

            const rttMs = await connectedClient.measureLatency({ timeoutMs: 5000 });
            if (!this.isCurrentProbeRequest(requestVersion)) {
              return;
            }

            publishConnectionProbe(connection.id, {
              status: "available",
              latencyMs: rttMs,
            });
          } catch (error) {
            if (this.isCurrentProbeRequest(requestVersion)) {
              const rejection = getConnectionHelloRejection(error);
              if (rejection) {
                this.refusedConnectionIds.add(connection.id);
                probeHelloRejection = rejection;
              }
              publishConnectionProbe(connection.id, {
                status: "unavailable",
                latencyMs: null,
              });
            }
          } finally {
            if (connectedClient && shouldCloseClient) {
              await connectedClient.close().catch(() => undefined);
            }
            settleProbe();
          }
        })();
      }
    });
  }

  // Evaluates whether a healthy online connection should upgrade to a higher-priority local IPC
  // route immediately, or adaptively switch to a much faster network route after consecutive wins.
  // Adaptive switching counts fresh comparisons only: a streak hit needs a candidate measured in
  // this cycle and a rolling-minimum baseline RTT from the active socket so busy ticks do not lose
  // to an idle probe, and a proportional threshold avoids flapping on jitter on high-RTT links.
  private async evaluateOnlineRouteSwitch(input: {
    activeConnection: HostConnection;
    sampledCandidates: readonly HostConnection[];
    probeByConnectionId: Map<string, ConnectionProbeState>;
    requestVersion: number;
  }): Promise<void> {
    const { activeConnection, sampledCandidates, probeByConnectionId, requestVersion } = input;
    const priorityUpgradeId = selectPriorityUpgradeConnection({
      activeConnection,
      candidates: sampledCandidates,
      probeByConnectionId,
      preferredConnectionId: this.host.preferredConnectionId,
    });
    if (priorityUpgradeId) {
      this.resetSwitchCandidate();
      await this.switchToConnection({
        connectionId: priorityUpgradeId,
        expectedProbeVersion: requestVersion,
        keepActiveUntilConnected: true,
      });
      if (
        this.isCurrentProbeRequest(requestVersion) &&
        this.snapshot.activeConnectionId !== priorityUpgradeId
      ) {
        this.advanceInactiveOnlineProbeBackoff();
      }
      return;
    }

    if (isLocalIpcConnection(activeConnection)) {
      // Never adaptively downgrade a healthy local IPC session to a network route.
      this.resetSwitchCandidate();
      this.advanceInactiveOnlineProbeBackoff();
      return;
    }

    const fastest =
      sampledCandidates
        .flatMap((connection) => {
          const probe = probeByConnectionId.get(connection.id);
          return probe?.status === "available"
            ? [{ connectionId: connection.id, latencyMs: probe.latencyMs }]
            : [];
        })
        .sort((left, right) => left.latencyMs - right.latencyMs)[0] ?? null;
    if (!fastest) {
      // Every candidate sampled this cycle failed: that breaks the streak and backs off.
      this.resetSwitchCandidate();
      this.advanceInactiveOnlineProbeBackoff();
      return;
    }

    const activeRttMs = this.currentActiveSocketBaselineRttMs(performance.now());
    if (activeRttMs === null) {
      return;
    }

    const requiredImprovementMs = Math.max(
      ADAPTIVE_SWITCH_THRESHOLD_MS,
      activeRttMs * ADAPTIVE_SWITCH_MIN_IMPROVEMENT_RATIO,
    );
    const improvement = activeRttMs - fastest.latencyMs;
    if (improvement < requiredImprovementMs) {
      this.resetSwitchCandidate();
      this.advanceInactiveOnlineProbeBackoff();
      return;
    }

    this.resetInactiveOnlineProbeBackoff();
    if (this.switchCandidateConnectionId === fastest.connectionId) {
      this.switchCandidateHitCount += 1;
    } else {
      this.switchCandidateConnectionId = fastest.connectionId;
      this.switchCandidateHitCount = 1;
    }

    if (this.switchCandidateHitCount >= ADAPTIVE_SWITCH_CONSECUTIVE_PROBES) {
      this.resetSwitchCandidate();
      await this.switchToConnection({
        connectionId: fastest.connectionId,
        expectedProbeVersion: requestVersion,
        keepActiveUntilConnected: true,
      });
    }
  }

  // The client clears its heartbeat RTT when a socket connects, so a connected client's RTT
  // describes the socket in use right now; a reconnecting client still carries the old one.
  private currentActiveSocketRttMs(): number | null {
    const client = this.snapshot.client;
    if (!client || client.getConnectionState().status !== "connected") return null;
    return client.getLastLivenessRttMs();
  }

  private recordActiveRttSample(rttMs: number, now: number): void {
    this.activeRttSamples = this.activeRttSamples.filter(
      (sample) => now - sample.at <= ACTIVE_RTT_WINDOW_MS,
    );
    this.activeRttSamples.push({ at: now, rttMs });
  }

  private clearActiveRttSamples(): void {
    this.activeRttSamples = [];
  }

  private currentActiveSocketBaselineRttMs(now: number): number | null {
    const currentRttMs = this.currentActiveSocketRttMs();
    if (currentRttMs === null) return null;
    this.recordActiveRttSample(currentRttMs, now);
    let baseline = this.activeRttSamples[0]!.rttMs;
    for (const sample of this.activeRttSamples) {
      if (sample.rttMs < baseline) baseline = sample.rttMs;
    }
    return baseline;
  }

  private inactiveOnlineProbeIntervalMs(): number {
    return Math.min(
      PROBE_INACTIVE_WHILE_ONLINE_INITIAL_MS * 2 ** this.inactiveOnlineProbeBackoffStep,
      PROBE_INACTIVE_WHILE_ONLINE_MAX_MS,
    );
  }

  private advanceInactiveOnlineProbeBackoff(): void {
    if (this.inactiveOnlineProbeIntervalMs() < PROBE_INACTIVE_WHILE_ONLINE_MAX_MS) {
      this.inactiveOnlineProbeBackoffStep += 1;
    }
  }

  private resetInactiveOnlineProbeBackoff(): void {
    this.inactiveOnlineProbeBackoffStep = 0;
  }

  private resetSwitchCandidate(): void {
    this.switchCandidateConnectionId = null;
    this.switchCandidateHitCount = 0;
  }

  // The active connection is probed through its own client, which may still be
  // reconnecting when the probe starts. A verdict taken then is stale if the client
  // has since connected, so the decision uses the client's current state.
  private reconcileActiveProbeWithClient(
    connectionId: string,
    probeByConnectionId: Map<string, ConnectionProbeState>,
  ): void {
    if (probeByConnectionId.get(connectionId)?.status !== "unavailable") return;
    if (this.refusedConnectionIds.has(connectionId)) return;
    const client = this.snapshot.client;
    if (!client || client.getConnectionState().status !== "connected") return;
    const rttMs = client.getLastLivenessRttMs();
    probeByConnectionId.set(
      connectionId,
      rttMs === null
        ? { status: "pending", latencyMs: null }
        : { status: "available", latencyMs: rttMs },
    );
    this.updateSnapshot({ probeByConnectionId: new Map(probeByConnectionId) });
  }

  private isConnectionUnavailable(
    connectionId: string,
    probe: ConnectionProbeState | null | undefined,
  ): boolean {
    return probe?.status === "unavailable" || this.refusedConnectionIds.has(connectionId);
  }

  private updateSnapshot(patch: HostRuntimeSnapshotPatch): void {
    const preservedPatch: HostRuntimeSnapshotPatch = { ...patch };
    if (
      "helloRejection" in patch &&
      patch.helloRejection !== null &&
      patch.helloRejection !== undefined &&
      !equal(this.snapshot.helloRejection, patch.helloRejection)
    ) {
      preservedPatch.helloRejectionEpisode = (this.snapshot.helloRejectionEpisode ?? 0) + 1;
    }
    if (patch.connectionStatus !== undefined && isSettledConnectionStatus(patch.connectionStatus)) {
      preservedPatch.hasEverSettledConnection = true;
    }
    let hasChanged = this.host.serverId !== this.snapshot.serverId;
    for (const key of Object.keys(preservedPatch) as (keyof HostRuntimeSnapshotPatch)[]) {
      const incomingValue = preservedPatch[key];
      if (equal(this.snapshot[key], incomingValue)) {
        setSnapshotPatchField(preservedPatch, key, this.snapshot[key]);
        continue;
      }
      hasChanged = true;
    }
    if (!hasChanged) {
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      ...preservedPatch,
      serverId: this.host.serverId,
    };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private applyConnectionEvent(event: HostRuntimeConnectionMachineEvent): void {
    const previousState = this.connectionMachineState;
    const nextState = nextConnectionMachineState({
      state: previousState,
      event,
    });
    if (previousState.tag !== "online" && nextState.tag === "online") {
      this.connectionEpoch += 1;
    }
    this.connectionMachineState = nextState;
    this.logConnectionTransition({
      from: previousState.tag,
      to: nextState.tag,
      event,
    });
  }

  private logConnectionTransition(input: {
    from: HostRuntimeConnectionMachineState["tag"];
    to: HostRuntimeConnectionMachineState["tag"];
    event: HostRuntimeConnectionMachineEvent;
  }): void {
    watchdog?.record("host.transition", {
      host: this.host.serverId,
      from: input.from,
      to: input.to,
      event: input.event.type,
      epoch: String(this.connectionEpoch),
    });
  }

  private trackConnectionFirstSeen(): void {
    const now = performance.now();
    const currentIds = new Set(this.host.connections.map((c) => c.id));
    for (const id of this.connectionFirstSeenAt.keys()) {
      if (!currentIds.has(id)) {
        this.connectionFirstSeenAt.delete(id);
        this.connectionLastProbedAt.delete(id);
      }
    }
    for (const connection of this.host.connections) {
      if (!this.connectionFirstSeenAt.has(connection.id)) {
        this.connectionFirstSeenAt.set(connection.id, now);
      }
    }
  }

  private isCurrentHostUpdate(version: number): boolean {
    return version === this.hostUpdateVersion;
  }

  private isCurrentSwitchRequest(version: number): boolean {
    return version === this.switchRequestVersion;
  }

  private isCurrentProbeRequest(version: number): boolean {
    return version === this.probeRequestVersion;
  }

  private canProceedForProbe(expectedProbeVersion: number | undefined): boolean {
    if (expectedProbeVersion === undefined) {
      return true;
    }
    return this.isCurrentProbeRequest(expectedProbeVersion);
  }

  private async abortSwitchWithClient(client: DaemonClient | undefined): Promise<void> {
    if (client) {
      await client.close().catch(() => undefined);
    }
  }

  private isSwitchStillValid(requestVersion: number, expectedProbeVersion?: number): boolean {
    return (
      this.isCurrentSwitchRequest(requestVersion) && this.canProceedForProbe(expectedProbeVersion)
    );
  }

  private async resolveClientIdForSwitch(args: {
    existingClient: DaemonClient | undefined;
    requestVersion: number;
  }): Promise<string | null> {
    try {
      return await this.resolveClientId();
    } catch (error) {
      await this.abortSwitchWithClient(args.existingClient);
      if (!this.isCurrentSwitchRequest(args.requestVersion)) {
        return null;
      }
      const message = toErrorMessage(error);
      this.applyConnectionEvent({
        type: "connect_failed",
        message: `Failed to resolve client id: ${message}`,
      });
      this.updateSnapshot({
        ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
      });
      return null;
    }
  }

  /** Detaches the active client from this runtime without closing it. */
  private releaseActiveClient(): DaemonClient | null {
    if (this.unsubscribeClientStatus) {
      this.unsubscribeClientStatus();
      this.unsubscribeClientStatus = null;
    }
    if (this.unsubscribeClientHandlers) {
      this.unsubscribeClientHandlers();
      this.unsubscribeClientHandlers = null;
    }
    const client = this.activeClient;
    this.activeClient = null;
    return client;
  }

  private async disposePreviousActiveClient(): Promise<void> {
    await this.releaseActiveClient()
      ?.close()
      .catch(() => undefined);
  }

  private buildAgentDirectoryStatusPatch(): Partial<HostRuntimeSnapshotPatch> {
    if (this.snapshot.hasEverLoadedAgentDirectory) return {};
    const tag = this.connectionMachineState.tag;
    if (tag === "connecting" || tag === "online") {
      return { agentDirectoryStatus: "initial_loading", agentDirectoryError: null };
    }
    if (tag === "error") {
      return {
        agentDirectoryStatus: "error_before_first_success",
        agentDirectoryError: this.connectionMachineState.message,
      };
    }
    return { agentDirectoryStatus: "idle", agentDirectoryError: null };
  }

  private async switchToConnection(input: {
    connectionId: string;
    expectedProbeVersion?: number;
    existingClient?: DaemonClient;
    keepActiveUntilConnected?: boolean;
  }): Promise<void> {
    const { connectionId, expectedProbeVersion, existingClient } = input;
    if (!this.canProceedForProbe(expectedProbeVersion)) {
      await this.abortSwitchWithClient(existingClient);
      return;
    }
    const connection = findConnectionById(this.host, connectionId);
    if (!connection) {
      await this.abortSwitchWithClient(existingClient);
      return;
    }
    const requestVersion = ++this.switchRequestVersion;

    const clientId = await this.resolveClientIdForSwitch({ existingClient, requestVersion });
    if (clientId === null) return;

    if (!this.isSwitchStillValid(requestVersion, expectedProbeVersion)) {
      await this.abortSwitchWithClient(existingClient);
      return;
    }

    const makeBeforeBreak =
      Boolean(input.keepActiveUntilConnected) &&
      !existingClient &&
      this.activeClient !== null &&
      this.connectionMachineState.tag === "online";

    const nextGeneration = this.snapshot.clientGeneration + 1;
    if (makeBeforeBreak) {
      await this.switchToConnectionMakeBeforeBreak({
        connection,
        clientId,
        nextGeneration,
        requestVersion,
        expectedProbeVersion,
      });
      return;
    }

    await this.disposePreviousActiveClient();

    if (!this.isSwitchStillValid(requestVersion, expectedProbeVersion)) {
      await this.abortSwitchWithClient(existingClient);
      return;
    }

    const client =
      existingClient ??
      this.deps.createClient({
        host: this.host,
        connection,
        clientId,
        runtimeGeneration: nextGeneration,
        deviceKeys: this.deviceKeys,
      });
    client.setReconnectEnabled(true);

    if (!this.isSwitchStillValid(requestVersion, expectedProbeVersion)) {
      await client.close().catch(() => undefined);
      return;
    }

    this.activeClient = client;
    this.clearActiveRttSamples();
    this.resetInactiveOnlineProbeBackoff();
    this.applyConnectionEvent({
      type: "select_connection",
      connectionId: connection.id,
      connection: toActiveConnection(connection),
    });
    this.snapshot = { ...this.snapshot, clientGeneration: nextGeneration };
    this.updateSnapshot({
      ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
      client: null,
    });

    try {
      if (!existingClient) await client.connect();
      if (!this.isCurrentSwitchRequest(requestVersion) || this.activeClient !== client) return;
      this.attachActiveClient({ client, connection });
    } catch (error) {
      await this.failActiveConnection({ client, connection, error });
    }
  }

  private async switchToConnectionMakeBeforeBreak(input: {
    connection: HostConnection;
    clientId: string;
    nextGeneration: number;
    requestVersion: number;
    expectedProbeVersion?: number;
  }): Promise<void> {
    const { connection, clientId, nextGeneration, requestVersion, expectedProbeVersion } = input;
    const replacement = this.deps.createClient({
      host: this.host,
      connection,
      clientId,
      runtimeGeneration: nextGeneration,
      deviceKeys: this.deviceKeys,
    });
    replacement.setReconnectEnabled(false);
    try {
      await replacement.connect();
    } catch (error) {
      const rejection = getConnectionHelloRejection(error);
      if (rejection) {
        this.refusedConnectionIds.add(connection.id);
        const probes = new Map(this.snapshot.probeByConnectionId);
        probes.set(connection.id, { status: "unavailable", latencyMs: null });
        this.updateSnapshot({ probeByConnectionId: probes });
      }
      await replacement.close().catch(() => undefined);
      return;
    }

    const resolveValidTarget = (): HostConnection | null => {
      if (!this.isSwitchStillValid(requestVersion, expectedProbeVersion)) return null;
      const saved = findConnectionById(this.host, connection.id);
      if (!saved || connectionNeedsNewClient(connection, saved, replacement)) return null;
      return saved;
    };

    if (!resolveValidTarget()) {
      await replacement.close().catch(() => undefined);
      return;
    }

    replacement.setReconnectEnabled(true);
    await this.disposePreviousActiveClient();

    const target = resolveValidTarget();
    if (!target) {
      await replacement.close().catch(() => undefined);
      return;
    }

    this.activeClient = replacement;
    this.clearActiveRttSamples();
    this.resetInactiveOnlineProbeBackoff();
    this.applyConnectionEvent({
      type: "select_connection",
      connectionId: target.id,
      connection: toActiveConnection(target),
    });
    this.snapshot = { ...this.snapshot, clientGeneration: nextGeneration };
    this.attachActiveClient({ client: replacement, connection: target });
  }

  private attachActiveClient(input: { client: DaemonClient; connection: HostConnection }): void {
    const { client, connection } = input;
    this.unsubscribeClientHandlers =
      this.deps.mountClientHandlers?.({ client, host: this.host, connection }) ?? null;
    this.unsubscribeClientStatus = client.subscribeConnectionStatus((state) => {
      if (this.activeClient !== client) return;
      const clientRejection =
        client.helloRejection ??
        (client.authFailureReason
          ? normalizeHelloRejection({ reason: client.authFailureReason, accepts: ["password"] })
          : null);
      if (clientRejection) {
        void this.failActiveConnection({
          client,
          connection,
          error: createHelloRejectedError(clientRejection),
        });
        return;
      }
      if (state.status === "connected") {
        this.learnRelaySecurity(client, connection.id);
        this.learnKeyAdmission(client);
      }
      // Switch evidence belongs to the socket it was measured against.
      if (state.status !== "connected") {
        this.resetSwitchCandidate();
        this.clearActiveRttSamples();
        this.resetInactiveOnlineProbeBackoff();
      }
      this.applyConnectionEvent({ type: "client_state", state, lastError: client.lastError });
      this.updateSnapshot({
        ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
        ...this.buildAgentDirectoryStatusPatch(),
        client,
        helloRejection: null,
      });
    });
  }

  private async failActiveConnection(input: {
    client: DaemonClient;
    connection: HostConnection;
    error: unknown;
  }): Promise<void> {
    const { client, connection, error } = input;
    if (this.activeClient !== client) return;
    this.activeClient = null;
    const rejection = getConnectionHelloRejection(error);
    if (rejection) this.refusedConnectionIds.add(connection.id);
    this.unsubscribeClientStatus?.();
    this.unsubscribeClientStatus = null;
    this.unsubscribeClientHandlers?.();
    this.unsubscribeClientHandlers = null;
    client.setReconnectEnabled(false);
    this.applyConnectionEvent({ type: "connect_failed", message: toErrorMessage(error) });
    this.updateSnapshot({
      ...toSnapshotConnectionPatch(this.connectionMachineState, this.connectionEpoch),
      client: null,
      helloRejection: rejection,
    });
    if (rejection) {
      const probes = new Map(this.snapshot.probeByConnectionId);
      probes.set(connection.id, { status: "unavailable", latencyMs: null });
      this.updateSnapshot({ probeByConnectionId: probes });
      for (const candidate of this.host.connections) {
        if (!this.refusedConnectionIds.has(candidate.id)) {
          this.connectionLastProbedAt.delete(candidate.id);
        }
      }
    }
    try {
      await client.close();
    } catch {
      /* Preserve the compatibility/connection error. */
    }
    if (
      rejection &&
      this.host.connections.some((candidate) => !this.refusedConnectionIds.has(candidate.id))
    ) {
      void this.runProbeCycleNow();
    }
  }

  // The active client is the one place every connection path meets: clients
  // created here and probe clients adopted from `connectToDaemon` both land in
  // `switchToConnection`. A protected handshake observed here becomes the
  // persisted pin for that daemon identity.
  private learnRelaySecurity(client: DaemonClient, connectionId: string): void {
    const connection = findConnectionById(this.host, connectionId);
    if (
      connection?.type !== "relay" ||
      connection.minimumSecurityMode === "protected" ||
      client.relaySecurityFloor !== "protected"
    ) {
      return;
    }
    this.onRelayProtectedSecurityNegotiated?.({
      serverId: this.host.serverId,
      daemonPublicKeyB64: connection.daemonPublicKeyB64,
    });
  }

  /** A host that keeps no password, having admitted this device's key, needs none from it again. */
  private learnKeyAdmission(client: DaemonClient): void {
    if (!this.host.password) return;
    const serverInfo = client.getLastServerInfoMessage();
    if (keepsSavedPassword(serverInfo) || !serverInfo?.currentCredentialId) return;
    this.onAdmittedByKey?.(this.host.serverId);
  }

  adoptReconciledServerId(newServerId: string): void {
    this.host = { ...this.host, serverId: newServerId };
    this.snapshot = { ...this.snapshot, serverId: newServerId };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private resolveClientId(): Promise<string> {
    if (!this.clientIdPromise) {
      this.clientIdPromise = this.deps.getClientId().then((value) => {
        this.clientIdHash = hashForLog(value);
        return value;
      });
    }
    return this.clientIdPromise;
  }
}

const REGISTRY_STORAGE_KEY = "@paseo:daemon-registry";
const LOCALHOST_FALLBACK_ENDPOINT = "localhost:6767";
const DEFAULT_LOCALHOST_BOOTSTRAP_TIMEOUT_MS = 2500;
const DEFAULT_PASSWORD_SUBMIT_TIMEOUT_MS = 10_000;
const E2E_STORAGE_KEY = "@paseo:e2e";
const INITIAL_DAEMON_CONNECTION_HINT_GLOBAL_KEY = "__PASEO_INITIAL_DAEMON_CONNECTION__";

export interface InitialDaemonConnectionHint {
  listen: string;
  useTls?: boolean;
}

const InitialDaemonConnectionHintSchema: z.ZodType<InitialDaemonConnectionHint> = z.object({
  listen: z.string().trim().min(1),
  useTls: z.boolean().optional().default(false),
});

export function readInitialDaemonConnectionHint(input?: {
  isWebRuntime?: boolean;
}): InitialDaemonConnectionHint | null {
  const isWebRuntime = input?.isWebRuntime ?? isWeb;
  if (!isWebRuntime || typeof globalThis === "undefined") {
    return null;
  }
  const result = InitialDaemonConnectionHintSchema.safeParse(
    Reflect.get(globalThis, INITIAL_DAEMON_CONNECTION_HINT_GLOBAL_KEY),
  );
  return result.success ? result.data : null;
}

function readConfiguredLocalDaemonOverride(): string | null {
  const value = process.env.EXPO_PUBLIC_LOCAL_DAEMON?.trim();
  return value && value.length > 0 ? value : null;
}

function isSameLinkedConnection(left: ConnectionOffer, right: ConnectionOffer): boolean {
  return (
    left.serverId === right.serverId &&
    equal(relayConnectionFromOffer(left), relayConnectionFromOffer(right))
  );
}

async function settlePairing(
  connect: () => Promise<{ profile: HostProfile; serverId: string; hostname: string | null }>,
): Promise<LinkPairingResult> {
  try {
    return { status: "connected", ...(await connect()) };
  } catch (error) {
    const helloRejection = getConnectionHelloRejection(error);
    if (!helloRejection) throw error;
    const status = canRecoverWithPassword(helloRejection) ? "password_required" : "refused";
    return { status, helloRejection };
  }
}

function parseOfferConnectionUrl(input: string): { offer: ConnectionOffer; password?: string } {
  if (input.trim().startsWith("relay://") || input.includes("#connect=")) {
    return parseRelayConnectionUri(input);
  }
  const marker = "#offer=";
  const idx = input.indexOf(marker);
  if (idx === -1) throw new Error("Missing #offer= fragment");
  const encoded = input.slice(idx + marker.length).trim();
  if (!encoded) throw new Error("Offer payload is empty");
  const payload = decodeOfferFragmentPayload(encoded);
  return { offer: ConnectionOfferSchema.parse(payload) };
}

export function hasConfiguredLocalDaemonOverride(): boolean {
  return readConfiguredLocalDaemonOverride() !== null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withPassword(host: HostProfile, password: string): HostProfile {
  const { password: _previous, ...rest } = host;
  return password ? { ...rest, password } : rest;
}

/** What this device saves of a password the host admitted. */
function passwordToKeep(client: DaemonClient, admitted: string): string {
  return keepsSavedPassword(client.getLastServerInfoMessage()) ? admitted : "";
}

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function rekeyMap<V>(map: Map<string, V>, oldKey: string, newKey: string): void {
  const value = map.get(oldKey);
  if (value === undefined) {
    return;
  }
  map.delete(oldKey);
  map.set(newKey, value);
}

interface AgentDirectoryRefreshInput {
  serverId: string;
  filter?: FetchAgentsOptions["filter"];
  subscribe?: FetchAgentsOptions["subscribe"];
  page?: FetchAgentsOptions["page"];
}

export class HostRuntimeStore {
  private controllers = new Map<string, HostRuntimeController>();
  private hostObservations = new Map<
    string,
    { client: DaemonClient; observation: OwnedSubscription<HostDirectory>; unsubscribe: () => void }
  >();
  private fleetDirectoryDemand = new Map<string, () => void>();
  private serverListeners = new Map<string, Set<() => void>>();
  private globalListeners = new Set<() => void>();
  private hostListListeners = new Set<() => void>();
  private version = 0;
  private hostListVersion = 0;
  private hostRegistryLoaded = false;
  private hosts: HostProfile[] = [];
  private unreadableHosts: UnreadableHostEntries = { hosts: [], connectionsByServerId: new Map() };
  private hostAppearanceMutationTail: Promise<void> = Promise.resolve();
  private hostRegistryStatus: HostRegistryStatus = "loading";
  private deps: HostRuntimeControllerDeps;
  private readonly deviceKeys: AppDeviceKeyStore;
  private lastConnectionStatusByServer = new Map<string, HostRuntimeConnectionStatus>();
  private lastOnlineEpochByServer = new Map<string, number>();
  private connectionStatusStartedAtByServer = new Map<string, number>();
  private directorySyncByServer = new Map<string, DirectorySync>();
  private nextCancellationRequestId = 0;
  private timelineReplicaByServer = new Map<string, TimelineReplica>();
  private configuredOverrideBootstrapInFlight: Promise<void> | null = null;
  private bootPromise: Promise<void> | null = null;
  private registryLoad: Promise<void> | null = null;
  private readonly hostConfirmations = new HostConfirmations();
  /** The link import in charge: the newest, or an older one whose sheet was submitted since. */
  private linkImport: LinkImport | null = null;
  private storage: HostRuntimeStorage;
  private replicaCache: ReplicaCache;
  private readonly revokePushNotifications: typeof revokePushNotifications;
  private readonly onHostTrustReset: (serverId: string) => void;
  private readonly agentArchiveReconciler: AgentArchiveReconciler;
  private readonly beforeUnloadCleanup: (() => void) | null;

  constructor(input?: {
    deps?: HostRuntimeControllerDeps;
    storage?: HostRuntimeStorage;
    replicaRowStore?: ReplicaRowStore;
    revokePushNotifications?: typeof revokePushNotifications;
    onHostTrustReset?: (serverId: string) => void;
    deviceKeys?: AppDeviceKeyStore;
  }) {
    this.deviceKeys = input?.deviceKeys ?? getAppDeviceKeyStore();
    this.deps = input?.deps ?? createDefaultDeps((serverId) => this.getClient(serverId));
    this.storage = input?.storage ?? AsyncStorage;
    this.replicaCache = new ReplicaCache(input?.replicaRowStore ?? createReplicaRowStore());
    this.revokePushNotifications = input?.revokePushNotifications ?? revokePushNotifications;
    this.onHostTrustReset = input?.onHostTrustReset ?? (() => {});
    this.agentArchiveReconciler = createAgentArchiveReconciler({
      getDirectory: (serverId) => this.directorySyncByServer.get(serverId),
      getClient: (serverId) => this.getClient(serverId),
      isConnected: (serverId) => isHostRuntimeConnected(this.getSnapshot(serverId)),
      getServerInfo: (serverId) =>
        useSessionStore.getState().sessions[serverId]?.serverInfo ??
        this.getClient(serverId)?.getLastServerInfoMessage(),
      refreshDirectory: (serverId) => this.refreshDirectoryForPendingArchives(serverId),
      onConverged: (serverId) => {
        void queryClient.invalidateQueries({ queryKey: agentHistoryQueryKey(serverId) });
        void queryClient.invalidateQueries({ queryKey: allAgentHistoryQueryRootKey() });
      },
    });
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const handleBeforeUnload = () => {
        this.agentArchiveReconciler.flush();
      };
      window.addEventListener("beforeunload", handleBeforeUnload);
      this.beforeUnloadCleanup = () => {
        window.removeEventListener("beforeunload", handleBeforeUnload);
      };
    } else {
      this.beforeUnloadCleanup = null;
    }
  }

  // --- Host registry ---

  getHosts(): HostProfile[] {
    return this.hosts;
  }

  getHostRegistryStatus(): HostRegistryStatus {
    return this.hostRegistryStatus;
  }

  subscribeHostList(listener: () => void): () => void {
    this.hostListListeners.add(listener);
    return () => {
      this.hostListListeners.delete(listener);
    };
  }

  getHostListVersion(): number {
    return this.hostListVersion;
  }

  isHostRegistryLoaded(): boolean {
    return this.hostRegistryLoaded;
  }

  boot(): Promise<void> {
    if (!this.bootPromise) {
      this.bootPromise = this.runBoot();
    }
    return this.bootPromise;
  }

  private async runBoot(): Promise<void> {
    const override = readConfiguredLocalDaemonOverride();
    await this.loadRegistry();

    let isE2E: string | null = null;
    try {
      isE2E = await readValidatedString(this.storage, E2E_STORAGE_KEY, z.string().min(1));
    } catch {
      return;
    }
    if (isE2E) {
      return;
    }

    if (shouldUseDesktopDaemon()) {
      return;
    }

    const initialHint = this.deps.readInitialConnectionHint
      ? this.deps.readInitialConnectionHint()
      : readInitialDaemonConnectionHint();
    if (initialHint) {
      const bootstrapped = await this.bootstrapInitialConnectionHint(initialHint);
      if (bootstrapped) {
        return;
      }
    }

    if (override) {
      this.bootstrapConfiguredOverride(override);
    } else {
      await this.bootstrapDefaultLocalhost();
    }
  }

  private loadRegistry(): Promise<void> {
    if (!this.registryLoad) {
      this.registryLoad = this.loadFromStorage().then(() => this.markHostRegistryLoaded());
    }
    return this.registryLoad;
  }

  private async loadFromStorage(): Promise<void> {
    let shouldPersistHosts = false;
    let profiles: HostProfile[] = [];
    try {
      const stored = await this.readStoredRegistry();
      if (stored) {
        // An entry this build can't read skips only that host or connection, and stays stored.
        const registry = readHostRegistry(stored);
        this.unreadableHosts = registry.unreadable;
        // COMPAT(connectionPassword): added in v0.9.1, remove after 2027-03-24 with stored-password migration.
        if (registry.movedConnectionPassword) {
          shouldPersistHosts = true;
        }
        profiles = registry.hosts.filter((entry) => !isPlaceholderServerId(entry.serverId));
        if (profiles.length !== registry.hosts.length) {
          shouldPersistHosts = true;
        }
      }
      projectIconCache.setHosts(profiles.map((profile) => profile.serverId));
      await projectIconCache.restore();
      // Before any host connects: a host without its copy of the key would mint a new one.
      await this.deviceKeys
        .migrateSharedKeypair(profiles.map((profile) => profile.serverId))
        .catch((error) =>
          console.error("[HostRuntime] Failed to migrate the device keypair", error),
        );
      this.setHostsAndSync(profiles);
    } catch (error) {
      console.error("[HostRuntime] Failed to load host registry from storage", error);
    } finally {
      this.hostRegistryStatus = "ready";
      this.emitHostList();
      if (shouldPersistHosts) {
        void this.persistHosts().catch((error) =>
          console.error("[HostRuntime] Failed to persist host registry", error),
        );
      }
    }
  }

  private markHostRegistryLoaded(): void {
    if (this.hostRegistryLoaded) {
      return;
    }
    this.hostRegistryLoaded = true;
    this.emitHostList();
  }

  private async bootstrapDefaultLocalhost(): Promise<void> {
    const connection = connectionFromListen(LOCALHOST_FALLBACK_ENDPOINT);
    if (!connection || registryHasConnection(this.hosts, connection)) {
      return;
    }

    try {
      await this.probeAndUpsertConnection({
        connection,
        timeoutMs: DEFAULT_LOCALHOST_BOOTSTRAP_TIMEOUT_MS,
      });
    } catch (error) {
      console.warn("[HostRuntime] bootstrap probe failed", {
        endpoint: LOCALHOST_FALLBACK_ENDPOINT,
        error,
      });
    }
  }

  private bootstrapConfiguredOverride(endpoint: string): void {
    const connection = connectionFromListen(endpoint);
    if (!connection) {
      return;
    }
    if (registryHasConnection(this.hosts, connection)) {
      return;
    }
    if (this.configuredOverrideBootstrapInFlight) {
      return;
    }

    const bootstrap = this.runConfiguredOverrideBootstrap(endpoint, connection).finally(() => {
      if (this.configuredOverrideBootstrapInFlight === bootstrap) {
        this.configuredOverrideBootstrapInFlight = null;
      }
    });
    this.configuredOverrideBootstrapInFlight = bootstrap;
  }

  private async runConfiguredOverrideBootstrap(
    endpoint: string,
    connection: HostConnection,
  ): Promise<void> {
    let attempt = 0;
    while (!registryHasConnection(this.hosts, connection)) {
      attempt += 1;
      try {
        await this.probeAndUpsertConnection({
          connection,
          timeoutMs: DEFAULT_LOCALHOST_BOOTSTRAP_TIMEOUT_MS,
        });
        return;
      } catch (error) {
        if (attempt === 1 || attempt % 10 === 0) {
          console.warn("[HostRuntime] configured bootstrap probe failed", {
            endpoint,
            attempt,
            error,
          });
        }
        await delay(CONFIGURED_OVERRIDE_BOOTSTRAP_RETRY_MS);
      }
    }
  }

  private async bootstrapInitialConnectionHint(
    hint: InitialDaemonConnectionHint,
  ): Promise<boolean> {
    const connection = connectionFromListen(hint.listen);
    if (!connection) {
      return false;
    }
    const connectionWithHint: HostConnection =
      connection.type === "directTcp"
        ? { ...connection, useTls: hint.useTls ?? connection.useTls ?? false }
        : connection;
    if (registryHasConnection(this.hosts, connectionWithHint)) {
      return true;
    }

    try {
      await this.probeAndUpsertConnection({
        connection: connectionWithHint,
        timeoutMs: DEFAULT_LOCALHOST_BOOTSTRAP_TIMEOUT_MS,
      });
      return true;
    } catch (error) {
      console.warn("[HostRuntime] initial connection hint probe failed", {
        listen: hint.listen,
        useTls: hint.useTls,
        error,
      });
      return false;
    }
  }

  /**
   * Creates the host's directory and timeline replicas and restores its cached directory, so a
   * route waiting on the cache always gets an answer.
   */
  private startDirectory(serverId: string, controller: HostRuntimeController): DirectorySync {
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => controller.markAgentDirectorySyncLoading(),
        markAgentReady: () => controller.markAgentDirectorySyncReady(),
        markAgentError: (error) => controller.markAgentDirectorySyncError(error),
      },
      this.replicaCache,
      (agentIds) => this.agentArchiveReconciler.onObservedAgentsChanged(serverId, agentIds),
    );
    this.directorySyncByServer.set(serverId, directory);
    this.timelineReplicaByServer.set(
      serverId,
      createTimelineReplica({
        serverId,
        storage: this.replicaCache,
        prepareAgent: (agentId) => directory.prepareAgentRoute(agentId),
      }),
    );
    void directory.restoreCachedDirectory().catch(() => undefined);
    return directory;
  }

  reconcileServerId(oldServerId: string, newServerId: string): void {
    if (oldServerId === newServerId) {
      return;
    }
    const controller = this.controllers.get(oldServerId);
    if (!controller) {
      return;
    }
    if (this.controllers.has(newServerId)) {
      return;
    }

    rekeyMap(this.controllers, oldServerId, newServerId);
    rekeyMap(this.lastConnectionStatusByServer, oldServerId, newServerId);
    rekeyMap(this.lastOnlineEpochByServer, oldServerId, newServerId);
    rekeyMap(this.connectionStatusStartedAtByServer, oldServerId, newServerId);
    this.replicaCache.reconcileServerId(oldServerId, newServerId);
    projectIconCache.reconcileServerId(oldServerId, newServerId);
    this.directorySyncByServer.get(oldServerId)?.dispose();
    this.directorySyncByServer.delete(oldServerId);
    this.timelineReplicaByServer.delete(oldServerId);
    this.agentArchiveReconciler.clearForServer(oldServerId);
    const directory = this.startDirectory(newServerId, controller);
    controller.adoptReconciledServerId(newServerId);
    const snapshot = controller.getSnapshot();
    this.clearHostReplica(oldServerId);
    this.syncSessionReplica(newServerId, snapshot);
    directory.connectionChanged({
      client: snapshot.client,
      status: snapshot.connectionStatus === "online" ? "online" : "offline",
      source: {
        clientGeneration: snapshot.clientGeneration,
        connectionEpoch: snapshot.connectionEpoch,
      },
    });

    const listeners = this.serverListeners.get(oldServerId);
    if (listeners) {
      this.serverListeners.delete(oldServerId);
      const merged = this.serverListeners.get(newServerId) ?? new Set<() => void>();
      for (const listener of listeners) {
        merged.add(listener);
      }
      this.serverListeners.set(newServerId, merged);
    }

    this.hosts = this.hosts.map((host) =>
      host.serverId === oldServerId
        ? { ...host, serverId: newServerId, updatedAt: new Date().toISOString() }
        : host,
    );
    this.emitHostList();
    this.emit(newServerId);
    void this.persistHosts().catch((error) =>
      console.error("[HostRuntime] Failed to persist host registry", error),
    );
  }

  async upsertDirectConnection(input: {
    serverId: string;
    endpoint: string;
    useTls?: boolean;
    password?: string;
    label?: string;
    existingClient?: DaemonClient;
  }): Promise<HostProfile> {
    const endpoint = normalizeHostPort(input.endpoint);
    const password = input.password?.trim();
    return this.upsertHostConnection({
      serverId: input.serverId,
      label: input.label,
      password,
      connection: {
        id: `direct:${endpoint}`,
        type: "directTcp",
        endpoint,
        useTls: input.useTls ?? false,
      },
      ...(input.existingClient ? { adopt: input.existingClient } : {}),
    });
  }

  async probeAndUpsertConnection(input: {
    connection: HostConnection;
    password?: string;
    invite?: string;
    label?: string;
    timeoutMs?: number;
    /** Only this host may answer. */
    serverId?: string;
    signal?: AbortSignal;
  }): Promise<{ profile: HostProfile; serverId: string; hostname: string | null }> {
    if (input.connection.type === "relay") {
      throw new Error("Cannot probe a relay connection without a server id.");
    }
    return this.probeAndAdopt({
      serverId: input.serverId ?? "",
      connection: input.connection,
      invite: input.invite,
      probePassword: input.password,
      password: input.password,
      label: input.label,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
  }

  /**
   * Signs in over one connection and keeps that client as the host's: after a new login it is the
   * only client signed in to that account.
   */
  private async probeAndAdopt(input: {
    /** Empty for an address that has not named its host yet. */
    serverId: string;
    connection: HostConnection;
    invite?: string;
    /** What this sign-in sends. */
    probePassword?: string;
    /** What the host keeps. */
    password?: string;
    label?: string;
    timeoutMs?: number;
    /** Once aborted, nothing from this sign-in is kept. */
    signal?: AbortSignal;
  }): Promise<{ profile: HostProfile; serverId: string; hostname: string | null }> {
    const { connection, invite, password, signal } = input;
    const probeHost: HostProfile = {
      serverId: input.serverId,
      ...(input.probePassword ? { password: input.probePassword } : {}),
      label: input.label ?? (input.serverId || connection.id),
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [connection],
      preferredConnectionId: connection.id,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    const probe = await this.deps.connectToDaemon({
      host: probeHost,
      connection,
      ...(invite ? { invite } : {}),
      // A password someone typed is a new login.
      ...(password ? { enrollNewKey: true } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      deviceKeys: this.deviceKeys,
      ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) {
      await probe.client.close();
      throw new Error("The sign-in was abandoned");
    }
    const serverId = input.serverId || probe.serverId;
    const kept = passwordToKeep(probe.client, password ?? "");
    const profile = await this.upsertHostConnection({
      serverId,
      label: input.label ?? probe.hostname ?? undefined,
      password: kept || undefined,
      // A new login that keeps no password leaves a saved one unused.
      clearPassword: !kept && Boolean(invite || password),
      connection,
      adopt: probe.client,
    });
    return { profile, serverId, hostname: probe.hostname };
  }

  async probeAndUpsertDirectConnection(input: {
    endpoint: string;
    useTls?: boolean;
    password?: string;
    invite?: string;
    label?: string;
    serverId?: string;
    signal?: AbortSignal;
  }): Promise<{ profile: HostProfile; serverId: string; hostname: string | null }> {
    const endpoint = normalizeHostPort(input.endpoint);
    const password = input.password?.trim();
    return this.probeAndUpsertConnection({
      label: input.label,
      serverId: input.serverId,
      password,
      signal: input.signal,
      ...(input.invite ? { invite: input.invite } : {}),
      connection: {
        id: `direct:${endpoint}`,
        type: "directTcp",
        endpoint,
        useTls: input.useTls ?? false,
      },
    });
  }

  async probeAndUpsertRemoteSshConnection(input: {
    host: string;
    sshPort?: number;
    daemonPort?: number;
    password?: string;
    label?: string;
  }): Promise<{ profile: HostProfile; serverId: string; hostname: string | null }> {
    return this.probeAndUpsertConnection({
      label: input.label,
      // The daemon hashes and compares the password verbatim (`paseo daemon
      // set-password` keeps what it reads), so whitespace is significant here.
      password: input.password ? input.password : undefined,
      connection: createRemoteSshHostConnection(input),
    });
  }

  // A pairing link (a URL, a QR code, or a pasted link) asks the user to
  // confirm when it adds a new host or changes a saved host's key, relay, or
  // TLS setting, and when a link from outside would replace a saved host's login.
  // The answer needs the saved hosts, so it waits for them to load.
  private async confirmLink(
    offer: ConnectionOffer,
    replacesLogin: boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    await this.loadRegistry();
    // An abandoned import must not ask, which would withdraw the newer one's question.
    if (signal?.aborted) return false;
    return this.hostConfirmations.confirmLink(offer, this.hosts, { replacesLogin });
  }

  private async confirmDirectInvite(endpoint: string, signal?: AbortSignal): Promise<boolean> {
    await this.loadRegistry();
    if (signal?.aborted) return false;
    return this.hostConfirmations.confirmDirectInvite(normalizeHostPort(endpoint), this.hosts);
  }

  getPendingHostConfirmation(): HostConfirmationRequest | null {
    return this.hostConfirmations.getPending();
  }

  subscribeHostConfirmation(listener: () => void): () => void {
    return this.hostConfirmations.subscribe(listener);
  }

  answerHostConfirmation(requestId: number, approved: boolean): void {
    this.hostConfirmations.answer(requestId, approved);
  }

  /**
   * Starts one pairing flow, such as one open pairing modal. Once the user
   * confirms a link, submitting the same link again in this flow (the
   * password retry) does not ask again. A new flow asks again.
   */
  beginLinkPairing(scope: LinkPairingScope = {}): LinkPairing {
    return this.createLinkPairing(scope).pairing;
  }

  /**
   * A pairing flow, plus the way in for a link from outside the app. What the user submits to
   * `pairing` is their own request to sign in; a link from outside has to ask before it replaces a
   * saved host's login. `cancellation` is read as each sign-in is submitted, and ends that one.
   */
  private createLinkPairing(
    scope: LinkPairingScope,
    cancellation: () => AbortSignal | undefined = () => undefined,
  ) {
    const { expectedServerId } = scope;
    let approvedOffer: ConnectionOffer | null = null;
    const submitDirect = async (
      target: Parameters<LinkPairing["submitDirect"]>[0],
      password: string | undefined,
      { outside, signal }: LinkSubmission,
    ): Promise<LinkPairingResult> => {
      if (outside && target.invite !== undefined) {
        if (!(await this.confirmDirectInvite(target.endpoint, signal))) {
          return { status: "cancelled" };
        }
      }
      try {
        return await settlePairing(() =>
          this.probeAndUpsertDirectConnection({
            endpoint: target.endpoint,
            useTls: target.useTls,
            ...(target.invite ? { invite: target.invite } : {}),
            password,
            serverId: expectedServerId,
            signal,
          }),
        );
      } catch (error) {
        // The invite is only redeemed after the host has named itself.
        if (expectedServerId && isConnectionIdentityMismatch(error)) {
          return { status: "wrong_host", serverId: null, expectedServerId };
        }
        throw error;
      }
    };
    const submitLink = async (
      link: string,
      password: string | undefined,
      submission: LinkSubmission,
    ): Promise<LinkPairingResult> => {
      const directInvite = readDirectInviteLink(link);
      if (directInvite.status === "valid") {
        return submitDirect(directInvite, password ?? directInvite.password, submission);
      }
      const { offer, password: linkPassword } = parseOfferConnectionUrl(link);
      if (expectedServerId && offer.serverId !== expectedServerId) {
        return { status: "wrong_host", serverId: offer.serverId, expectedServerId };
      }
      const { outside, signal } = submission;
      const effectivePassword = password ?? linkPassword;
      if (!approvedOffer || !isSameLinkedConnection(approvedOffer, offer)) {
        const replacesLogin = outside && Boolean(offer.invite || effectivePassword);
        if (!(await this.confirmLink(offer, replacesLogin, signal))) {
          return { status: "cancelled" };
        }
        approvedOffer = offer;
      }
      return settlePairing(() => this.probeAndUpsertOffer(offer, effectivePassword, signal));
    };
    // A cancelled sign-in has no outcome of its own, whether it failed or finished.
    const cancellable = async (
      outside: boolean,
      run: (submission: LinkSubmission) => Promise<LinkPairingResult>,
    ): Promise<LinkPairingResult> => {
      const signal = cancellation();
      try {
        const result = await run({ outside, signal });
        return signal?.aborted ? { status: "cancelled" } : result;
      } catch (error) {
        if (signal?.aborted) return { status: "cancelled" };
        throw error;
      }
    };
    const pairing: LinkPairing = {
      expectedServerId,
      submit: (link, password) =>
        cancellable(false, (submission) => submitLink(link, password, submission)),
      submitDirect: (target, password) =>
        cancellable(false, (submission) => submitDirect(target, password, submission)),
    };
    return {
      pairing,
      submitFromOutside: (link: string) =>
        cancellable(true, (submission) => submitLink(link, undefined, submission)),
    };
  }

  /**
   * Pairs from a link that reached the app from outside: an opened URL or a scanned code. The newest
   * link wins: an older one still asking or connecting ends as `cancelled`, including a password
   * submitted to the sheet it left open.
   */
  importConnectionLink(link: string, scope?: LinkPairingScope): Promise<ConnectionLinkImport> {
    const key = JSON.stringify([link, scope?.expectedServerId]);
    const latest = this.linkImport;
    // The same link again, as from a second tap, joins the attempt: it may have spent its invite.
    if (latest?.key === key && latest.running) return latest.running;
    latest?.cancellation.abort();
    this.hostConfirmations.cancel();
    const current: LinkImport = { key, cancellation: new AbortController(), running: null };
    this.linkImport = current;
    const running = this.runLinkImport(current, link, scope).finally(() => {
      current.running = null;
    });
    current.running = running;
    return running;
  }

  /**
   * The signal for one submission to `own`'s pairing. A newer link still at work wins. Once it has
   * settled, submitting an older sheet is the user's latest word, so that import takes over again.
   */
  private linkImportSignal(own: LinkImport): AbortSignal {
    if (this.linkImport !== own && !this.linkImport?.running) {
      this.linkImport?.cancellation.abort();
      own.cancellation = new AbortController();
      this.linkImport = own;
    }
    return own.cancellation.signal;
  }

  private async runLinkImport(
    current: LinkImport,
    link: string,
    scope: LinkPairingScope = {},
  ): Promise<ConnectionLinkImport> {
    const { pairing, submitFromOutside } = this.createLinkPairing(scope, () =>
      this.linkImportSignal(current),
    );
    const unpaired = (failure: LinkFailure): ConnectionLinkImport => ({
      status: "unpaired",
      resume: { link, pairing, failure },
    });
    try {
      const result = await submitFromOutside(link);
      if (result.status === "connected") return { status: "connected", serverId: result.serverId };
      if (result.status === "password_required" || result.status === "refused") {
        return unpaired(result);
      }
      return result;
    } catch (error) {
      console.warn("[HostRuntime] Pairing link failed", error);
      const message = error instanceof Error ? error.message : String(error);
      return unpaired({ status: "failed", message });
    }
  }

  private async probeAndUpsertOffer(
    offer: ConnectionOffer,
    password: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ profile: HostProfile; serverId: string; hostname: string | null }> {
    const baseConnection = relayConnectionFromOffer(offer);
    const savedHost = this.hosts.find((host) => host.serverId === offer.serverId);
    const matchingSavedRelay = savedHost?.connections.filter(
      (existing): existing is Extract<HostConnection, { type: "relay" }> =>
        existing.type === "relay" &&
        existing.daemonPublicKeyB64 === baseConnection.daemonPublicKeyB64,
    );
    const hasMatchingRelayKey =
      (matchingSavedRelay?.length ?? 0) > 0 &&
      savedHost !== undefined &&
      findReplacedRelayKey(savedHost.connections, baseConnection.daemonPublicKeyB64) === null;
    const pinnedProtected =
      matchingSavedRelay?.some((existing) => existing.minimumSecurityMode === "protected") ?? false;
    const connection =
      pinnedProtected && baseConnection.minimumSecurityMode !== "protected"
        ? { ...baseConnection, minimumSecurityMode: "protected" as const }
        : baseConnection;
    // Never send a stale saved password when redeeming an invite, and clear it once enrolled so
    // subsequent reconnects authenticate cleanly via the enrolled device key.
    const probePassword = offer.invite
      ? password
      : (password ?? (hasMatchingRelayKey ? savedHost?.password : undefined));
    return this.probeAndAdopt({
      serverId: offer.serverId,
      connection,
      invite: offer.invite,
      probePassword,
      password,
      signal,
    });
  }

  async upsertConnectionFromListen(input: {
    listenAddress: string;
    serverId: string;
    hostname: string | null;
    prefer?: boolean;
  }): Promise<HostProfile> {
    const normalizedListenAddress = input.listenAddress.trim();
    const serverId = input.serverId.trim();
    const connection = connectionFromListen(normalizedListenAddress);
    if (!connection) {
      throw new Error(`Unsupported listen address: ${input.listenAddress}`);
    }
    if (!serverId) {
      throw new Error("Desktop daemon did not return a server id.");
    }
    return this.upsertHostConnection({
      serverId,
      label: input.hostname ?? undefined,
      connection,
      preferConnection: input.prefer,
    });
  }

  private async pinRelayProtectedSecurity(input: RelaySecurityPin): Promise<void> {
    const next = pinRelayProtectedSecurityInProfiles({ profiles: this.hosts, ...input });
    if (next === this.hosts) return;
    this.setHostsAndSync(next);
    await this.persistHosts();
  }

  private async updateHost(
    serverId: string,
    apply: (host: HostProfile) => HostProfile,
    adopted?: AdoptedConnection,
  ): Promise<void> {
    const updatedAt = new Date().toISOString();
    const next = this.hosts.map((host) =>
      host.serverId === serverId ? { ...apply(host), updatedAt } : host,
    );
    this.setHostsAndSync(next, {
      initialConnectionByServerId: adopted && new Map([[serverId, adopted]]),
    });
    await this.persistHosts();
  }

  async renameHost(serverId: string, label: string): Promise<void> {
    await this.updateHost(serverId, (host) => ({ ...host, label }));
  }

  async setHostPassword(serverId: string, password: string): Promise<void> {
    await this.updateHost(serverId, (host) => withPassword(host, password));
  }

  private async forgetSpentPassword(serverId: string): Promise<void> {
    // Not until the key is stored: a relaunch without it would have no way back in.
    if (!(await this.deviceKeys.isAdmittedKeyStored(serverId))) return;
    await this.setHostPassword(serverId, "");
  }

  /**
   * Signs in to a saved host as its Owner. Nothing saved changes until the host admits the password.
   * A host with accounts then keeps this device signed in by a new key; an older one needs the
   * password saved.
   */
  async submitHostPassword(
    serverId: string,
    password: string,
    options?: { timeoutMs?: number },
  ): Promise<HostPasswordSubmissionResult> {
    const controller = this.controllers.get(serverId);
    if (!controller) {
      return { status: "failed", message: "Host not found" };
    }
    const timeoutMs = options?.timeoutMs ?? DEFAULT_PASSWORD_SUBMIT_TIMEOUT_MS;
    const signIn = await controller.signInWithPassword(password, timeoutMs);
    if (signIn.status !== "signed_in") return signIn;
    const { client, connectionId } = signIn;
    if (this.controllers.get(serverId) !== controller) {
      await client.close().catch(() => undefined);
      return { status: "failed", message: "Host not found" };
    }

    const kept = passwordToKeep(client, password);
    const saved = this.updateHost(serverId, (host) => withPassword(host, kept), {
      connectionId,
      existingClient: client,
    });
    // Taken before anything else can change the host, so it is this login's adoption.
    const adoption = controller.waitForHostUpdate();
    try {
      await Promise.all([saved, waitWithTimeout(adoption, timeoutMs)]);
    } catch (error) {
      return { status: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    const snapshot = controller.getSnapshot();
    return snapshot.connectionStatus === "online"
      ? { status: "online" }
      : { status: "failed", message: snapshot.lastError ?? "" };
  }

  async setHostColor(serverId: string, color: HostColor): Promise<void> {
    await this.updateHostAppearance(serverId, (host) => ({
      ...host,
      appearance: { ...host.appearance, color },
    }));
  }

  async setHostIcon(serverId: string, icon: HostIcon | null): Promise<void> {
    await this.updateHostAppearance(serverId, (host) => {
      const { icon: _previousIcon, ...rest } = host.appearance;
      return {
        ...host,
        appearance: icon ? { ...rest, icon } : rest,
      };
    });
  }

  async setHostBadgeDisplay(serverId: string, badgeDisplay: HostBadgeDisplay): Promise<void> {
    await this.updateHostAppearance(serverId, (host) => ({
      ...host,
      appearance: { ...host.appearance, badgeDisplay },
    }));
  }

  refreshActiveLatencies(serverIds?: readonly string[]): void {
    const targets = serverIds ?? this.hosts.map((host) => host.serverId);
    for (const serverId of targets) {
      const controller = this.controllers.get(serverId);
      if (controller) {
        void controller.refreshActiveLatency();
      }
    }
  }

  private updateHostAppearance(
    serverId: string,
    apply: (host: HostProfile) => HostProfile,
  ): Promise<void> {
    const update = this.hostAppearanceMutationTail.then(() =>
      this.applyHostAppearance(serverId, apply),
    );
    this.hostAppearanceMutationTail = update.catch(() => undefined);
    return update;
  }

  private async applyHostAppearance(
    serverId: string,
    apply: (host: HostProfile) => HostProfile,
  ): Promise<void> {
    const updatedAt = new Date().toISOString();
    const next = this.hosts.map((host) =>
      host.serverId === serverId ? { ...apply(host), updatedAt } : host,
    );
    await this.persistHosts(next);
    this.setHostsAndSync(next);
  }

  /** This device's public key on a host, if it has one. */
  peekPublicKeyB64(serverId: string): Promise<string | null> {
    return this.deviceKeys.peekPublicKeyB64(serverId);
  }

  async removeHost(serverId: string): Promise<void> {
    await this.revokePushNotifications({ client: this.getClient(serverId), serverId });
    await this.controllers.get(serverId)?.stopAndRevokeCredential();
    this.onHostTrustReset(serverId);
    const remaining = this.hosts.filter((daemon) => daemon.serverId !== serverId);
    this.unreadableHosts = forgetUnreadableHost(this.unreadableHosts, serverId);
    this.setHostsAndSync(remaining);
    await this.persistHosts();
    // Last: if saving the registry fails, the host that comes back still has its key.
    await this.deviceKeys.deleteKeypair(serverId);
  }

  async removeConnection(serverId: string, connectionId: string): Promise<void> {
    const host = this.hosts.find((candidate) => candidate.serverId === serverId);
    if (host?.connections.length === 1 && host.connections[0]?.id === connectionId) {
      await this.removeHost(serverId);
      return;
    }
    const now = new Date().toISOString();
    const next = this.hosts
      .map((daemon) => {
        if (daemon.serverId !== serverId) return daemon;
        const remaining = daemon.connections.filter((conn) => conn.id !== connectionId);
        if (remaining.length === 0) {
          return null;
        }
        const preferred =
          daemon.preferredConnectionId === connectionId
            ? (remaining[0]?.id ?? null)
            : daemon.preferredConnectionId;
        return {
          ...daemon,
          connections: remaining,
          preferredConnectionId: preferred,
          updatedAt: now,
        } satisfies HostProfile;
      })
      .filter((entry): entry is HostProfile => entry !== null);
    this.setHostsAndSync(next);
    await this.persistHosts();
  }

  private async upsertHostConnection(input: {
    serverId: string;
    label?: string;
    password?: string;
    clearPassword?: boolean;
    connection: HostConnection;
    preferConnection?: boolean;
    /** A signed-in probe to keep as this connection's client. */
    adopt?: DaemonClient;
  }): Promise<HostProfile> {
    const now = new Date().toISOString();
    const { profiles: next, identityReplaced } = upsertHostConnectionInProfiles({
      profiles: this.hosts,
      serverId: input.serverId,
      label: input.label,
      connection: input.connection,
      preferConnection: input.preferConnection,
      password: input.password,
      clearPassword: input.clearPassword,
      now,
    });
    if (identityReplaced) {
      this.onHostTrustReset(input.serverId);
    }
    this.setHostsAndSync(next, {
      initialConnectionByServerId: input.adopt
        ? new Map([
            [input.serverId, { connectionId: input.connection.id, existingClient: input.adopt }],
          ])
        : undefined,
    });
    void this.persistHosts().catch((error) =>
      console.error("[HostRuntime] Failed to persist host registry", error),
    );
    const profile = next.find((daemon) => daemon.serverId === input.serverId);
    if (!profile) {
      throw new Error(`Host ${input.serverId} was not inserted`);
    }
    return profile;
  }

  private setHostsAndSync(
    hosts: HostProfile[],
    options?: {
      initialConnectionByServerId?: Map<string, AdoptedConnection>;
    },
  ): void {
    this.hosts = hosts;
    this.syncHosts(hosts, options);
    this.emitHostList();
  }

  private async persistHosts(hosts = this.hosts): Promise<void> {
    await this.storage.setItem(
      REGISTRY_STORAGE_KEY,
      JSON.stringify(writeHostRegistry(hosts, this.unreadableHosts)),
    );
  }

  /**
   * Reads the stored registry without removing it. A value that isn't a JSON array is copied to
   * `<key>:unreadable` first, because the next save overwrites the key.
   */
  private async readStoredRegistry(): Promise<unknown[] | null> {
    const raw = await this.storage.getItem(REGISTRY_STORAGE_KEY);
    if (raw === null) return null;
    try {
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value)) return value;
    } catch {
      // Not JSON: copied aside below.
    }
    await this.storage.setItem(`${REGISTRY_STORAGE_KEY}:unreadable`, raw);
    return null;
  }

  private emitHostList(): void {
    this.hostListVersion += 1;
    for (const listener of this.hostListListeners) {
      listener();
    }
  }

  syncHosts(
    hosts: HostProfile[],
    options?: {
      initialConnectionByServerId?: Map<string, AdoptedConnection>;
    },
  ): void {
    this.replicaCache.setHosts(hosts.map((host) => host.serverId));
    projectIconCache.setHosts(hosts.map((host) => host.serverId));
    const nextIds = new Set(hosts.map((host) => host.serverId));
    for (const [serverId, controller] of this.controllers) {
      if (nextIds.has(serverId)) {
        continue;
      }
      this.hostObservations.get(serverId)?.unsubscribe();
      void this.hostObservations.get(serverId)?.observation.release();
      this.hostObservations.delete(serverId);
      this.fleetDirectoryDemand.get(serverId)?.();
      this.fleetDirectoryDemand.delete(serverId);
      this.controllers.delete(serverId);
      this.lastConnectionStatusByServer.delete(serverId);
      this.lastOnlineEpochByServer.delete(serverId);
      this.connectionStatusStartedAtByServer.delete(serverId);
      this.directorySyncByServer.get(serverId)?.dispose();
      this.directorySyncByServer.delete(serverId);
      this.timelineReplicaByServer.delete(serverId);
      this.agentArchiveReconciler.clearForServer(serverId);
      this.clearHostReplica(serverId);
      void controller.stop();
      this.emit(serverId);
    }

    for (const host of hosts) {
      const initialConnection = options?.initialConnectionByServerId?.get(host.serverId);
      const existing = this.controllers.get(host.serverId);
      if (existing) {
        if (initialConnection) {
          void existing.adopt(host, initialConnection).catch(() => {
            void initialConnection.existingClient.close().catch(() => undefined);
          });
          continue;
        }
        void existing.updateHost(host);
        continue;
      }
      const controller = new HostRuntimeController({
        host,
        deps: this.deps,
        deviceKeys: this.deviceKeys,
        onReconcileServerId: (oldId, newId) => this.reconcileServerId(oldId, newId),
        onRelayProtectedSecurityNegotiated: (pin) => void this.pinRelayProtectedSecurity(pin),
        onAdmittedByKey: (serverId) =>
          void this.forgetSpentPassword(serverId).catch((error) =>
            console.error("[HostRuntime] Failed to forget a saved password", error),
          ),
      });
      this.controllers.set(host.serverId, controller);
      useSessionStore.getState().initializeSession(host.serverId, null);
      this.startDirectory(host.serverId, controller);
      const initialSnapshot = controller.getSnapshot();
      this.lastConnectionStatusByServer.set(host.serverId, initialSnapshot.connectionStatus);
      if (initialSnapshot.connectionStatus === "online") {
        this.lastOnlineEpochByServer.set(host.serverId, initialSnapshot.connectionEpoch);
      }
      this.connectionStatusStartedAtByServer.set(host.serverId, Date.now());
      controller.subscribe(() => {
        const snapshot = controller.getSnapshot();
        this.syncSessionReplica(snapshot.serverId, snapshot);
        this.syncDirectoryConnection(snapshot.serverId);
        this.syncHostDiscovery(snapshot.serverId);
        this.emit(snapshot.serverId);
      });
      void controller
        .start(
          initialConnection
            ? {
                initialConnection,
              }
            : {},
        )
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          controller.markStartupError(message);
        });
      this.emit(host.serverId);
    }
  }

  private syncHostDiscovery(serverId: string): void {
    const client = this.getClient(serverId);
    const previous = this.hostObservations.get(serverId);
    if (previous?.client === client) return;
    previous?.unsubscribe();
    void previous?.observation.release();
    this.hostObservations.delete(serverId);
    // A host reached through another daemon must not discover hosts of its own, or routes would
    // chain and loop. A host reached directly may, even when it also has a saved Via connection.
    const reachedThroughAnotherHost =
      this.controllers.get(serverId)?.getSnapshot().activeConnection?.type === "routed";
    if (
      !client?.isConnected ||
      !client.getLastServerInfoMessage()?.features?.connectedHosts ||
      reachedThroughAnotherHost
    )
      return;
    const observation = client.observeHosts();
    const apply = (directory: HostDirectory) => {
      if (this.hostObservations.get(serverId)?.client !== client) return;
      for (const target of directory.hosts) {
        if (!target.serverId || target.serverId === serverId) continue;
        const { profiles: next } = upsertHostConnectionInProfiles({
          profiles: this.hosts,
          serverId: target.serverId,
          label: target.label ?? undefined,
          connection: {
            id: `via:${serverId}`,
            type: "routed",
            originServerId: serverId,
          },
        });
        if (next !== this.hosts) {
          this.setHostsAndSync(next);
          void this.persistHosts();
        }
        if (!this.fleetDirectoryDemand.has(target.serverId))
          this.fleetDirectoryDemand.set(
            target.serverId,
            this.acquireDirectoryDemand(target.serverId),
          );
      }
    };
    const unsubscribe = observation.subscribe({
      snapshot: apply,
      update: (message) => {
        if (message.type === "hosts.changed") apply(message.payload.directory);
      },
    });
    this.hostObservations.set(serverId, { client, observation, unsubscribe });
    void observation.ready.then(apply).catch(() => undefined);
  }

  private syncSessionReplica(serverId: string, snapshot: HostRuntimeSnapshot): void {
    if (!snapshot.client) {
      return;
    }
    const sessionStore = useSessionStore.getState();
    sessionStore.initializeSession(serverId, snapshot.client, snapshot.clientGeneration);
    sessionStore.updateSessionClient(serverId, snapshot.client, snapshot.clientGeneration);
    // A reconnect keeps the same client, so the daemon's handshake (a restart or upgrade can
    // change its version and features) only reaches the store here. The client clears it while
    // disconnected; keep the last known value until the next handshake.
    const serverInfo = snapshot.client.getLastServerInfoMessage();
    if (serverInfo) {
      sessionStore.updateSessionServerInfo(serverId, toDaemonServerInfo(serverInfo));
    }
  }

  private clearHostReplica(serverId: string): void {
    useSessionStore.getState().clearSession(serverId);
    useWorkspaceSetupStore.getState().clearServer(serverId);
  }

  private syncDirectoryConnection(serverId: string): void {
    const controller = this.controllers.get(serverId);
    if (!controller) {
      this.lastConnectionStatusByServer.delete(serverId);
      this.lastOnlineEpochByServer.delete(serverId);
      this.connectionStatusStartedAtByServer.delete(serverId);
      return;
    }
    const snapshot = controller.getSnapshot();
    const directory = this.directorySyncByServer.get(serverId);
    directory?.connectionChanged({
      client: snapshot.client,
      status: snapshot.connectionStatus === "online" ? "online" : "offline",
      source: {
        clientGeneration: snapshot.clientGeneration,
        connectionEpoch: snapshot.connectionEpoch,
      },
    });
    const previousStatus = this.lastConnectionStatusByServer.get(serverId);
    const previousOnlineEpoch = this.lastOnlineEpochByServer.get(serverId);
    const statusChanged = previousStatus !== snapshot.connectionStatus;
    const isUnavailable =
      snapshot.connectionStatus !== "online" && snapshot.connectionStatus !== "idle";
    const wasUnavailable =
      previousStatus !== undefined && previousStatus !== "online" && previousStatus !== "idle";
    if (statusChanged && (!wasUnavailable || !isUnavailable)) {
      this.connectionStatusStartedAtByServer.set(serverId, Date.now());
    }
    this.lastConnectionStatusByServer.set(serverId, snapshot.connectionStatus);
    const didTransitionOnline =
      snapshot.connectionStatus === "online" &&
      (previousStatus !== "online" || previousOnlineEpoch !== snapshot.connectionEpoch);
    if (snapshot.connectionStatus === "online") {
      this.lastOnlineEpochByServer.set(serverId, snapshot.connectionEpoch);
    }
    if (previousStatus === "online" && snapshot.connectionStatus !== "online") {
      this.agentArchiveReconciler.flushForServer(serverId);
    }
    if (didTransitionOnline) {
      useSessionStore.getState().bumpHistorySyncGeneration(serverId);
      for (const child of this.controllers.values()) void child.reconnectVia(serverId);
      // Checkout git data is push-driven; pushes emitted while disconnected are gone for
      // good (the daemon dedupes by snapshot fingerprint). Mark the caches stale so active
      // queries refetch now and evicted ones on their next mount.
      void invalidateCheckoutGitQueriesForServer(queryClient, serverId);
      invalidateServerDataQueriesAfterReconnect({ queryClient, serverId });
      void queryClient.invalidateQueries({ queryKey: schedulesQueryBaseKey });
      if (this.agentArchiveReconciler.hasPendingForServer(serverId)) {
        void this.reconcilePendingArchivesAfterReconnect(serverId);
      }
    }
  }

  /** Retries or discards the startup settings that failed to apply after a provider switch. */
  async recoverFailedStartupSettings(
    serverId: string,
    agentId: string,
    action: "retry" | "discard",
  ): Promise<boolean> {
    if (action === "discard") {
      discardFailedStartupSettings(serverId, agentId);
      return true;
    }
    const client = useSessionStore.getState().sessions[serverId]?.client;
    if (!client) {
      return false;
    }
    const result = await applyFailedStartupSettings({ serverId, agentId, client });
    return result.applied;
  }

  applyAgentTurnLiveness(
    serverId: string,
    agentId: string,
    transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
  ): void {
    this.directorySyncByServer.get(serverId)?.applyAgentTurnLiveness(agentId, transition);
  }

  beginAgentCancellation(serverId: string, agentId: string): number {
    const requestId = ++this.nextCancellationRequestId;
    this.applyAgentTurnLiveness(serverId, agentId, { type: "cancellation_started", requestId });
    return requestId;
  }

  settleAgentCancellation(serverId: string, agentId: string, requestId: number): void {
    this.applyAgentTurnLiveness(serverId, agentId, { type: "cancellation_settled", requestId });
  }

  acceptAgentSnapshot(serverId: string, agent: Agent): Agent {
    return this.requireDirectory(serverId).acceptAgent(agent);
  }

  /** Takes an agent fetched by id, so its pane can show it whether it is active or archived. */
  acceptFetchedAgent(serverId: string, fetched: FetchAgentsEntry): Agent {
    return this.requireDirectory(serverId).acceptFetchedAgent(fetched);
  }

  tryAcceptAgentSnapshot(serverId: string, agent: Agent): Agent | null {
    return this.directorySyncByServer.get(serverId)?.acceptAgent(agent) ?? null;
  }

  archiveAgentSnapshot(serverId: string, agentId: string, archivedAt: string): void {
    this.requireDirectory(serverId).archiveAgent(agentId, archivedAt);
  }

  private async refreshDirectoryForPendingArchives(serverId: string): Promise<void> {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) return;
    await directory.waitForPendingDemandRefresh().catch(() => undefined);
    if (this.agentArchiveReconciler.hasPendingForServer(serverId)) {
      await directory.refreshAgents();
    }
  }

  private async reconcilePendingArchivesAfterReconnect(serverId: string): Promise<void> {
    await this.refreshDirectoryForPendingArchives(serverId).catch(() => undefined);
    if (isHostRuntimeConnected(this.getSnapshot(serverId))) {
      this.agentArchiveReconciler.flushForServer(serverId);
    }
  }

  setAgentArchiveDesired(
    serverId: string,
    agentId: string,
    desired: AgentArchiveDesiredState,
    options?: SetAgentArchiveDesiredOptions,
  ): number {
    return this.agentArchiveReconciler.setDesired(serverId, agentId, desired, options);
  }

  setAgentArchiveDesiredBatch(
    items: readonly SetAgentArchiveDesiredBatchItem[],
    options?: { immediate?: boolean },
  ): void {
    this.agentArchiveReconciler.setDesiredBatch(items, options);
  }

  whenAgentArchiveSettled(serverId: string, agentId: string): Promise<void> {
    return this.agentArchiveReconciler.whenSettled(serverId, agentId);
  }

  /**
   * Optimistically archives provider subagents for a parent agent using the host's active client
   * and capability flags, falling back to local hide on daemons before `providerSubagentArchive`.
   */
  archiveProviderSubagents(
    serverId: string,
    parentAgentId: string,
    subagentIds: readonly string[],
    options?: { parentSubagentId?: string | null },
  ): Promise<ArchiveProviderSubagentsOptimisticResult> {
    const session = useSessionStore.getState().sessions[serverId];
    return archiveProviderSubagentsOptimistic({
      client: this.getClient(serverId) ?? session?.client ?? null,
      supportsProviderSubagentArchive:
        session?.serverInfo?.features?.providerSubagentArchive === true,
      serverId,
      parentAgentId,
      subagentIds,
      parentSubagentId: options?.parentSubagentId,
    });
  }

  flushAgentArchives(): void {
    this.agentArchiveReconciler.flush();
  }

  isAgentArchiving(serverId: string, agentId: string): boolean {
    return this.agentArchiveReconciler.isArchiving(serverId, agentId);
  }

  isAgentUnarchiving(serverId: string, agentId: string): boolean {
    return this.agentArchiveReconciler.isUnarchiving(serverId, agentId);
  }

  getPendingArchiveAgentKeys(): ReadonlySet<string> {
    return this.agentArchiveReconciler.getPendingArchiveKeys();
  }

  subscribeAgentArchive(listener: () => void): () => void {
    return this.agentArchiveReconciler.subscribe(listener);
  }

  dispose(): void {
    this.beforeUnloadCleanup?.();
    this.agentArchiveReconciler.dispose();
  }

  restoreAgentSnapshot(serverId: string, agentId: string, agent: Agent | undefined): void {
    const directory = this.requireDirectory(serverId);
    if (agent) directory.acceptAgent(agent);
    else directory.removeAgent(agentId);
  }

  acceptWorkspaceSnapshots(serverId: string, workspaces: readonly WorkspaceDescriptor[]): void {
    this.requireDirectory(serverId).acceptWorkspaces(workspaces);
  }

  acceptProjectSnapshot(serverId: string, project: ProjectDescriptor): void {
    this.requireDirectory(serverId).acceptProject(project);
  }

  removeWorkspaceSnapshot(serverId: string, workspaceId: string): void {
    this.requireDirectory(serverId).removeWorkspace(workspaceId);
  }

  private requireDirectory(serverId: string): DirectorySync {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) throw new Error(`Unknown host runtime for serverId ${serverId}`);
    return directory;
  }

  getSnapshot(serverId: string): HostRuntimeSnapshot | null {
    return this.controllers.get(serverId)?.getSnapshot() ?? null;
  }

  getConnectionStatusSince(serverId: string): number | null {
    return this.connectionStatusStartedAtByServer.get(serverId) ?? null;
  }

  getVersion(): number {
    return this.version;
  }

  getClient(serverId: string): DaemonClient | null {
    return this.controllers.get(serverId)?.getClient() ?? null;
  }

  subscribe(serverId: string, listener: () => void): () => void {
    const existing = this.serverListeners.get(serverId) ?? new Set<() => void>();
    existing.add(listener);
    this.serverListeners.set(serverId, existing);
    return () => {
      const set = this.serverListeners.get(serverId);
      if (!set) {
        return;
      }
      set.delete(listener);
      if (set.size === 0) {
        this.serverListeners.delete(serverId);
      }
    };
  }

  /** Whether removing the host now would ask it to revoke this device's credential. */
  canRevokeCredential(serverId: string): boolean {
    return revocableCredentialId(this.getClient(serverId)) !== null;
  }

  /** Calls `listener` when the connection or the session's credential changes. */
  subscribeCredentialRevocation(serverId: string, listener: () => void): () => void {
    const unsubscribeConnection = this.subscribe(serverId, listener);
    // The credential is named by server_info, which can arrive without a connection change.
    const unsubscribeSession = useSessionStore.subscribe((state, previous) => {
      const credentialId = state.sessions[serverId]?.serverInfo?.currentCredentialId;
      if (credentialId !== previous.sessions[serverId]?.serverInfo?.currentCredentialId) listener();
    });
    return () => {
      unsubscribeConnection();
      unsubscribeSession();
    };
  }

  subscribeAll(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  getEarliestOnlineHostServerId(): string | null {
    let earliestServerId: string | null = null;
    let earliestOnlineAt: string | null = null;
    for (const host of this.hosts) {
      const snapshot = this.getSnapshot(host.serverId);
      if (!isHostRuntimeConnected(snapshot) || !snapshot?.lastOnlineAt) continue;
      if (!earliestOnlineAt || snapshot.lastOnlineAt < earliestOnlineAt) {
        earliestOnlineAt = snapshot.lastOnlineAt;
        earliestServerId = host.serverId;
      }
    }
    return earliestServerId;
  }

  ensureConnectedAll(options?: { verify?: boolean }): void {
    for (const controller of this.controllers.values()) {
      controller.ensureConnected(options);
    }
  }

  setAppVisible(visible: boolean): void {
    // Keep normal reconnect backoff running while hidden, for as long as the OS
    // lets us execute. Foregrounding bypasses that backoff without closing healthy sockets.
    if (!visible) {
      this.agentArchiveReconciler.flush();
      void this.replicaCache.flush();
      return;
    }

    this.ensureConnectedAll({ verify: true });
  }

  runProbeCycleNow(serverId?: string, options?: { clearRefusals?: boolean }): Promise<void> {
    if (serverId) {
      return this.controllers.get(serverId)?.runProbeCycleNow(options) ?? Promise.resolve();
    }
    return Promise.all(
      Array.from(this.controllers.values(), (controller) => controller.runProbeCycleNow(options)),
    ).then(() => undefined);
  }

  async refreshAgentDirectory(
    input: AgentDirectoryRefreshInput,
  ): Promise<RefreshAgentDirectoryResult> {
    const directory = this.directorySyncByServer.get(input.serverId);
    if (!directory) throw new Error(`Unknown host runtime for serverId ${input.serverId}`);
    return directory.refreshAgents(input);
  }

  async refreshWorkspaceDirectory(input: { serverId: string; subscribe?: boolean }): Promise<void> {
    const directory = this.directorySyncByServer.get(input.serverId);
    if (!directory) throw new Error(`Unknown host runtime for serverId ${input.serverId}`);
    await directory.refreshWorkspaces({ subscribe: input.subscribe });
  }

  async refreshDirectories(serverId: string): Promise<void> {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) throw new Error(`Unknown host runtime for serverId ${serverId}`);
    await directory.refreshDemand();
  }

  acquireDirectoryDemand(serverId: string): () => void {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) return () => undefined;
    const source = {};
    directory.setDemand(source, true);
    return () => directory.setDemand(source, false);
  }

  acquireScriptStatusDemand(serverId: string, workspaceId: string): () => void {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) return () => undefined;
    const source = {};
    directory.setScriptStatusDemand(source, workspaceId);
    return () => directory.setScriptStatusDemand(source, null);
  }

  async prepareAgentRoute(serverId: string, agentId: string): Promise<void> {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) throw new Error(`Unknown host runtime for serverId ${serverId}`);
    await directory.prepareAgentRoute(agentId);
  }

  async prepareWorkspaceRoute(serverId: string, workspaceId: string): Promise<void> {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) throw new Error(`Unknown host runtime for serverId ${serverId}`);
    await directory.prepareWorkspaceRoute(workspaceId);
  }

  async prepareAgentTimeline(serverId: string, agentId: string): Promise<void> {
    const replica = this.timelineReplicaByServer.get(serverId);
    if (!replica) throw new Error(`Unknown host runtime for serverId ${serverId}`);
    await replica.prepare(agentId).done;
  }

  async fetchAgentTimelinePage(
    serverId: string,
    agentId: string,
    request: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
    options?: TimelineResponseApplyOptions,
  ): Promise<{
    page: Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>;
    outcome: TimelineSettledOutcome;
  }> {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) throw new Error(`Unknown host runtime for serverId ${serverId}`);
    const owner = useSessionStore.getState().sessions[serverId]?.viewedTimelineSync;
    // A page served before a rewind this client applied is asked for again. Seqs only grow within
    // an epoch, so the next page includes the rewind unless another one landed meanwhile.
    for (let attempt = 1; ; attempt += 1) {
      const page = await directory.fetchTimeline(agentId, request);
      if (!owner || useSessionStore.getState().sessions[serverId]?.viewedTimelineSync !== owner) {
        return { page, outcome: "discarded" };
      }
      owner.flushStreamAgent(agentId);
      const outcome = owner.applyTimelineResponse(page, options);
      if (outcome !== "stale") return { page, outcome };
      if (attempt === MAX_STALE_TIMELINE_PAGE_ATTEMPTS) {
        throw new Error(`Timeline page for ${agentId} stayed behind a rewind`);
      }
    }
  }

  async fetchAgentTimeline(
    serverId: string,
    agentId: string,
    request: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
  ): Promise<Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>> {
    const { page } = await this.fetchAgentTimelinePage(serverId, agentId, request);
    return page;
  }

  createViewedTimelineOwner(
    serverId: string,
    ports: ViewedTimelineOwnerPorts,
  ): ViewedTimelineOwner {
    const directory = this.directorySyncByServer.get(serverId);
    if (!directory) throw new Error(`Unknown host runtime for serverId ${serverId}`);
    const replica = this.timelineReplicaByServer.get(serverId);
    if (!replica) throw new Error(`Unknown host runtime for serverId ${serverId}`);
    return createViewedTimelineOwner({
      serverId,
      replica,
      replaceDemandedAgentIds: (agentIds) => directory.setAgentRouteDemand(agentIds),
      applyTurnLiveness: (agentId, transitions) =>
        directory.applyAgentTurnLiveness(agentId, transitions),
      ports: {
        ...ports,
        observe: (agentIds, cursors) => {
          const keepAgents = directory.captureSubscribedAgents(agentIds);
          const observation = ports.observe(agentIds, cursors);
          return {
            ready: observation.ready.then((answer) => {
              if (answer?.agents) keepAgents(answer.agents);
              return answer;
            }),
            release: () => observation.release(),
          };
        },
      },
    });
  }

  private emit(serverId: string): void {
    this.version += 1;
    const listeners = this.serverListeners.get(serverId);
    if (!listeners) {
      for (const listener of this.globalListeners) {
        listener();
      }
      return;
    }
    for (const listener of listeners) {
      listener();
    }
    for (const listener of this.globalListeners) {
      listener();
    }
  }
}

let singletonHostRuntimeStore: HostRuntimeStore | null = null;
const HOST_RUNTIME_STORE_GLOBAL_KEY = "__paseoHostRuntimeStore";

export function getHostRuntimeStore(): HostRuntimeStore {
  if (singletonHostRuntimeStore) {
    return singletonHostRuntimeStore;
  }

  const existing = Reflect.get(globalThis, HOST_RUNTIME_STORE_GLOBAL_KEY);
  if (existing instanceof HostRuntimeStore) {
    singletonHostRuntimeStore = existing;
    return existing;
  }

  singletonHostRuntimeStore = new HostRuntimeStore({
    // What the app remembers about a host outside its runtime.
    onHostTrustReset: (serverId) => {
      pluginExecutionApprovals.clearHost(serverId);
      forgetHostRefusal(serverId);
    },
  });
  Reflect.set(globalThis, HOST_RUNTIME_STORE_GLOBAL_KEY, singletonHostRuntimeStore);
  return singletonHostRuntimeStore;
}

export function getHostRuntimeConnectionStatusSince(serverId: string): number | null {
  return getHostRuntimeStore().getConnectionStatusSince(serverId);
}

const HostRuntimeStoreContext = createContext<HostRuntimeStore | null>(null);

export function HostRuntimeStoreProvider({
  store,
  children,
}: {
  store: HostRuntimeStore;
  children: ReactNode;
}) {
  return createElement(HostRuntimeStoreContext.Provider, { value: store }, children);
}

export function useHostRuntimeStore(): HostRuntimeStore {
  return useContext(HostRuntimeStoreContext) ?? getHostRuntimeStore();
}

export function useHostRuntimeSnapshot(serverId: string): HostRuntimeSnapshot | null {
  const store = useHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(serverId, onStoreChange),
    () => store.getSnapshot(serverId),
    () => store.getSnapshot(serverId),
  );
}

export function useHostRuntimeClient(serverId: string): DaemonClient | null {
  const store = useHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(serverId, onStoreChange),
    () => store.getSnapshot(serverId)?.client ?? null,
    () => store.getSnapshot(serverId)?.client ?? null,
  );
}

export function useHostRuntimeIsConnected(serverId: string): boolean {
  const store = useHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(serverId, onStoreChange),
    () => isHostRuntimeConnected(store.getSnapshot(serverId)),
    () => isHostRuntimeConnected(store.getSnapshot(serverId)),
  );
}

export function useHostRuntimeCanRevokeCredential(serverId: string): boolean {
  const store = useHostRuntimeStore();
  const read = () => store.canRevokeCredential(serverId);
  return useSyncExternalStore(
    (onStoreChange) => store.subscribeCredentialRevocation(serverId, onStoreChange),
    read,
    read,
  );
}

export function useHostRuntimeConnectionStatus(serverId: string): HostRuntimeConnectionStatus {
  const store = useHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(serverId, onStoreChange),
    () => store.getSnapshot(serverId)?.connectionStatus ?? "connecting",
    () => store.getSnapshot(serverId)?.connectionStatus ?? "connecting",
  );
}

export function useHostRuntimeConnectionStatuses(
  serverIds: readonly string[],
): ReadonlyMap<string, HostRuntimeConnectionStatus> {
  const store = getHostRuntimeStore();
  // The snapshot is the statuses themselves, joined into a string so React compares by
  // value. A version counter read only for reactivity is dropped by the React Compiler.
  const readStatuses = () =>
    serverIds
      .map((serverId) => store.getSnapshot(serverId)?.connectionStatus ?? "connecting")
      .join("\n");
  const statuses = useSyncExternalStore(
    (onStoreChange) => store.subscribeAll(onStoreChange),
    readStatuses,
    readStatuses,
  );

  return useMemo(() => {
    const values = statuses.split("\n") as HostRuntimeConnectionStatus[];
    return new Map(serverIds.map((serverId, index) => [serverId, values[index]]));
  }, [serverIds, statuses]);
}

/** The hosts whose first connection attempt has not ended yet; a host retrying later is not one. */
export function useHostsOnFirstConnection(serverIds: readonly string[]): ReadonlySet<string> {
  const store = getHostRuntimeStore();
  const readFirstConnecting = () =>
    serverIds
      .filter((serverId) => !store.getSnapshot(serverId)?.hasEverSettledConnection)
      .join("\n");
  const firstConnecting = useSyncExternalStore(
    (onStoreChange) => store.subscribeAll(onStoreChange),
    readFirstConnecting,
    readFirstConnecting,
  );
  return useMemo(
    () => new Set(firstConnecting === "" ? [] : firstConnecting.split("\n")),
    [firstConnecting],
  );
}

export function useHostRuntimeLastError(serverId: string): string | null {
  const store = getHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(serverId, onStoreChange),
    () => store.getSnapshot(serverId)?.lastError ?? null,
    () => store.getSnapshot(serverId)?.lastError ?? null,
  );
}

export function useHostRuntimeHelloRejection(serverId: string): DaemonHelloRejection | null {
  const store = getHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(serverId, onStoreChange),
    () => store.getSnapshot(serverId)?.helloRejection ?? null,
    () => store.getSnapshot(serverId)?.helloRejection ?? null,
  );
}

export function useHostRuntimeAgentDirectoryStatus(
  serverId: string,
): HostRuntimeAgentDirectoryStatus {
  const store = getHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(serverId, onStoreChange),
    () => store.getSnapshot(serverId)?.agentDirectoryStatus ?? "idle",
    () => store.getSnapshot(serverId)?.agentDirectoryStatus ?? "idle",
  );
}

export function useHostRuntimeIsDirectoryLoading(serverId: string): boolean {
  const store = getHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(serverId, onStoreChange),
    () => isHostRuntimeDirectoryLoading(store.getSnapshot(serverId)),
    () => isHostRuntimeDirectoryLoading(store.getSnapshot(serverId)),
  );
}

export function useHosts(): HostProfile[] {
  const store = getHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribeHostList(onStoreChange),
    () => store.getHosts(),
    () => store.getHosts(),
  );
}

export function useHostRegistryStatus(): HostRegistryStatus {
  const store = getHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribeHostList(onStoreChange),
    () => store.getHostRegistryStatus(),
    () => store.getHostRegistryStatus(),
  );
}

export function useHostRegistryLoaded(): boolean {
  const store = getHostRuntimeStore();
  return useSyncExternalStore(
    (onStoreChange) => store.subscribeHostList(onStoreChange),
    () => store.isHostRegistryLoaded(),
    () => store.isHostRegistryLoaded(),
  );
}

export function useHostConfirmation(): {
  pending: HostConfirmationRequest | null;
  answer: (approved: boolean) => void;
} {
  const store = getHostRuntimeStore();
  const pending = useSyncExternalStore(
    (onStoreChange) => store.subscribeHostConfirmation(onStoreChange),
    () => store.getPendingHostConfirmation(),
    () => store.getPendingHostConfirmation(),
  );
  // The answer is bound to the request this render shows, so a tap never
  // answers a request that replaced it.
  return useMemo(
    () => ({
      pending,
      answer: (approved: boolean) => {
        if (pending) store.answerHostConfirmation(pending.id, approved);
      },
    }),
    [pending, store],
  );
}

export type HostPasswordSubmissionResult =
  | { status: "online" }
  | { status: "rejected"; rejection: DaemonHelloRejection }
  | { status: "failed"; message: string };

export interface HostMutations {
  upsertDirectConnection: (input: {
    serverId: string;
    endpoint: string;
    useTls?: boolean;
    password?: string;
    label?: string;
  }) => Promise<HostProfile>;
  probeAndUpsertRemoteSshConnection: (input: {
    host: string;
    sshPort?: number;
    daemonPort?: number;
    password?: string;
    label?: string;
  }) => Promise<{ profile: HostProfile; serverId: string; hostname: string | null }>;
  beginLinkPairing: (scope?: LinkPairingScope) => LinkPairing;
  renameHost: (serverId: string, label: string) => Promise<void>;
  setHostPassword: (serverId: string, password: string) => Promise<void>;
  submitHostPassword: (serverId: string, password: string) => Promise<HostPasswordSubmissionResult>;
  setHostColor: (serverId: string, color: HostColor) => Promise<void>;
  setHostIcon: (serverId: string, icon: HostIcon | null) => Promise<void>;
  setHostBadgeDisplay: (serverId: string, badgeDisplay: HostBadgeDisplay) => Promise<void>;
  removeHost: (serverId: string) => Promise<void>;
  removeConnection: (serverId: string, connectionId: string) => Promise<void>;
}

export function useHostMutations(): HostMutations {
  const store = getHostRuntimeStore();
  return useMemo(
    () => ({
      upsertDirectConnection: (input) => store.upsertDirectConnection(input),
      probeAndUpsertRemoteSshConnection: (input) => store.probeAndUpsertRemoteSshConnection(input),
      beginLinkPairing: (scope) => store.beginLinkPairing(scope),
      renameHost: (serverId, label) => store.renameHost(serverId, label),
      setHostPassword: (serverId, password) => store.setHostPassword(serverId, password),
      submitHostPassword: (serverId, password) => store.submitHostPassword(serverId, password),
      setHostColor: (serverId, color) => store.setHostColor(serverId, color),
      setHostIcon: (serverId, icon) => store.setHostIcon(serverId, icon),
      setHostBadgeDisplay: (serverId, badgeDisplay) =>
        store.setHostBadgeDisplay(serverId, badgeDisplay),
      removeHost: (serverId) => store.removeHost(serverId),
      removeConnection: (serverId, connectionId) => store.removeConnection(serverId, connectionId),
    }),
    [store],
  );
}
