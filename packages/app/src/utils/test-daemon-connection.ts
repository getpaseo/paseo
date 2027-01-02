import {
  DaemonClient,
  createHelloRejectedError,
  getDaemonAuthFailureReason,
  getDaemonHelloRejection,
  normalizeHelloRejection,
  type DaemonAuthFailureReason,
  type DaemonHelloRejection,
} from "@getpaseo/client/internal/daemon-client";
import type { DaemonClientConfig, DeviceKeyStore } from "@getpaseo/client/internal/daemon-client";
import type { RelaySocketState } from "@getpaseo/client/internal/daemon-client-transport-types";
import type { HostConnection } from "@/types/host-connection";
import { createAppFrameCodecs } from "@/runtime/frame-codecs";
import { createAppWebSocketFactory } from "@/runtime/websocket-factory";
import { createHostLogger } from "@/runtime/host-logger";
import { isLocalIpcConnection } from "@/utils/connection-selection";
import { getAppDeviceKeyStore } from "@/devices/device-key-store";
import { getOrCreateClientId } from "./client-id";
import { resolveAppVersion } from "./app-version";
import { resolveAppClientIdentity } from "@/devices/client-info";
import {
  buildDaemonWebSocketUrl,
  buildRelayWebSocketUrl,
  shouldUseTlsForDefaultHostedRelay,
} from "./daemon-endpoints";
import {
  buildDesktopDaemonTransportUrl,
  createDesktopDaemonTransportFactory,
} from "@/desktop/daemon/desktop-daemon-transport";
import type { DesktopDaemonTransportTarget } from "@/desktop/daemon/desktop-daemon";

export interface DaemonProbeClient {
  readonly lastError: string | null;
  readonly helloRejection?: DaemonHelloRejection | null;
  readonly authFailureReason?: DaemonAuthFailureReason | null;
  connect(): Promise<void>;
  close(): Promise<void>;
  getLastServerInfoMessage(): { serverId: string; hostname: string | null } | null;
}

export interface DaemonConnectionDependencies<TClient extends DaemonProbeClient> {
  createLogger: typeof createHostLogger;
  getClientId(): Promise<string>;
  getDeviceKeyStore?: () => DeviceKeyStore;
  resolveAppVersion(): string | null;
  resolveClientIdentity?: typeof resolveAppClientIdentity;
  createDesktopTransportFactory(): DaemonClientConfig["transportFactory"] | null;
  buildDesktopTransportUrl(input: DesktopDaemonTransportTarget): string;
  createClient(config: DaemonClientConfig): TClient;
}

export const defaultDaemonConnectionDependencies: DaemonConnectionDependencies<DaemonClient> = {
  createLogger: createHostLogger,
  getClientId: getOrCreateClientId,
  getDeviceKeyStore: getAppDeviceKeyStore,
  resolveAppVersion,
  resolveClientIdentity: resolveAppClientIdentity,
  createDesktopTransportFactory: createDesktopDaemonTransportFactory,
  buildDesktopTransportUrl: buildDesktopDaemonTransportUrl,
  createClient: (config) => new DaemonClient(config),
};

function buildRelayClientConfig(input: {
  connection: Extract<HostConnection, { type: "relay" }>;
  serverId: string | undefined;
  base: Omit<DaemonClientConfig, "url">;
}): DaemonClientConfig {
  if (!input.serverId) {
    throw new Error("serverId is required to probe a relay connection");
  }
  const { connection, serverId, base } = input;
  return {
    ...base,
    url: buildRelayWebSocketUrl({
      endpoint: connection.relayEndpoint,
      useTls: connection.useTls ?? shouldUseTlsForDefaultHostedRelay(connection.relayEndpoint),
      serverId,
      ...(connection.routeId ? { routeId: connection.routeId } : {}),
    }),
    e2ee: {
      enabled: true,
      daemonPublicKeyB64: connection.daemonPublicKeyB64,
      ...(connection.minimumSecurityMode ? { minimumMode: connection.minimumSecurityMode } : {}),
    },
  };
}

function buildRemoteSshClientConfig(input: {
  connection: Extract<HostConnection, { type: "remoteSsh" }>;
  base: Omit<DaemonClientConfig, "url">;
  desktopTransportFactory: DaemonClientConfig["transportFactory"] | null;
  buildDesktopTransportUrl: (target: DesktopDaemonTransportTarget) => string;
}): DaemonClientConfig {
  if (!input.desktopTransportFactory) {
    throw new Error("Remote SSH is only available in the desktop app.");
  }
  return {
    ...input.base,
    transportFactory: input.desktopTransportFactory,
    url: input.buildDesktopTransportUrl({
      transportType: "ssh",
      host: input.connection.host,
      ...(input.connection.sshPort !== undefined ? { sshPort: input.connection.sshPort } : {}),
      ...(input.connection.daemonPort !== undefined
        ? { daemonPort: input.connection.daemonPort }
        : {}),
    }),
  };
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function pickBestReason(reason: string | null, lastError: string | null): string {
  const genericReason =
    reason &&
    (reason.toLowerCase() === "transport error" || reason.toLowerCase() === "transport closed");
  const genericLastError =
    lastError &&
    (lastError.toLowerCase() === "transport error" ||
      lastError.toLowerCase() === "transport closed" ||
      lastError.toLowerCase() === "unable to connect");

  if (genericReason && lastError && !genericLastError) {
    return lastError;
  }
  if (reason) return reason;
  if (lastError) return lastError;
  return "Unable to connect";
}

function deriveAuthFailureReason(
  rejection: DaemonHelloRejection | null,
): DaemonAuthFailureReason | null {
  if (!rejection) return null;
  if (rejection.reason === "password_required" || rejection.reason === "incorrect_password") {
    return rejection.reason;
  }
  return null;
}

export class DaemonConnectionTestError extends Error {
  reason: string | null;
  lastError: string | null;
  helloRejection: DaemonHelloRejection | null;
  authFailureReason: DaemonAuthFailureReason | null;
  /** The relay socket was dialed and never opened. False when only the host behind it failed. */
  relayConnectFailed = false;

  constructor(
    message: string,
    details: {
      reason: string | null;
      lastError: string | null;
      helloRejection?: DaemonHelloRejection | null;
      authFailureReason?: DaemonAuthFailureReason | null;
    },
  ) {
    super(message);
    this.name = "DaemonConnectionTestError";
    this.reason = details.reason;
    this.lastError = details.lastError;
    this.helloRejection =
      details.helloRejection ??
      (details.authFailureReason
        ? normalizeHelloRejection({ reason: details.authFailureReason, accepts: ["password"] })
        : null);
    this.authFailureReason =
      details.authFailureReason ?? deriveAuthFailureReason(this.helloRejection);
  }
}

export function getConnectionHelloRejection(error: unknown): DaemonHelloRejection | null {
  if (error instanceof DaemonConnectionTestError) return error.helloRejection;
  return getDaemonHelloRejection(error);
}

/** What the app says about a refusal where it has only one line to say it in. */
export function getHelloRejectionMessage(rejection: DaemonHelloRejection): string {
  return createHelloRejectedError(rejection).message;
}

export function getConnectionAuthFailureReason(error: unknown): DaemonAuthFailureReason | null {
  if (error instanceof DaemonConnectionTestError) return error.authFailureReason;
  return getDaemonAuthFailureReason(error);
}

interface ClientConfigOptions {
  capabilities?: DaemonClientConfig["capabilities"];
  trace?: DaemonClientConfig["trace"];
  createPluginClientBundleStore?: DaemonClientConfig["createPluginClientBundleStore"];
  syncPersistence?: DaemonClientConfig["syncPersistence"];
  password?: string;
  invite?: string;
  acceptServerId?: DaemonClientConfig["acceptServerId"];
}

interface BaseClientConfigInput {
  clientId: string;
  deviceKeyStore: DeviceKeyStore | undefined;
  appIdentity: ReturnType<typeof resolveAppClientIdentity>;
  appVersion: string | null;
  connection: HostConnection;
  desktopTransportFactory: DaemonClientConfig["transportFactory"] | null;
  serverId?: string;
  options: ClientConfigOptions;
}

function buildBaseClientConfig(input: BaseClientConfigInput): Omit<DaemonClientConfig, "url"> {
  const { options, connection, desktopTransportFactory } = input;
  const usesDesktopBridge = connection.type === "directSocket" || connection.type === "directPipe";
  return {
    clientId: input.clientId,
    clientType: input.appIdentity.clientType,
    clientInfo: input.appIdentity.clientInfo,
    appVersion: input.appVersion ?? undefined,
    suppressSendErrors: true,
    webSocketFactory: createAppWebSocketFactory(),
    frameCodecs: createAppFrameCodecs(),
    reconnect: { enabled: false },
    password: options.password,
    ...(input.deviceKeyStore ? { deviceKeyStore: input.deviceKeyStore } : {}),
    ...(options.invite ? { invite: options.invite } : {}),
    // An invitation enrolls its own key: the saved one belongs to the account it already signs in.
    ...(options.invite ? { deviceAuthMode: "enroll" as const } : {}),
    ...(input.serverId ? { serverId: input.serverId } : {}),
    ...(options.acceptServerId ? { acceptServerId: options.acceptServerId } : {}),
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    ...(options.trace ? { trace: options.trace } : {}),
    ...(options.syncPersistence ? { syncPersistence: options.syncPersistence } : {}),
    createPluginClientBundleStore: options.createPluginClientBundleStore,
    ...(usesDesktopBridge && desktopTransportFactory
      ? { transportFactory: desktopTransportFactory }
      : {}),
  };
}

export async function buildClientConfig(
  connection: HostConnection,
  serverId?: string,
  options: ClientConfigOptions = {},
  deps: Pick<
    DaemonConnectionDependencies<DaemonProbeClient>,
    | "getClientId"
    | "getDeviceKeyStore"
    | "resolveAppVersion"
    | "resolveClientIdentity"
    | "createDesktopTransportFactory"
    | "buildDesktopTransportUrl"
  > = defaultDaemonConnectionDependencies,
): Promise<DaemonClientConfig> {
  if (connection.type === "routed")
    throw new Error("Routed host connections are resolved by HostRuntime");
  const clientId = await deps.getClientId();
  const desktopTransportFactory = deps.createDesktopTransportFactory();
  const base = buildBaseClientConfig({
    clientId,
    deviceKeyStore: isLocalIpcConnection(connection) ? undefined : deps.getDeviceKeyStore?.(),
    appIdentity: (deps.resolveClientIdentity ?? resolveAppClientIdentity)(),
    appVersion: deps.resolveAppVersion(),
    connection,
    desktopTransportFactory,
    serverId,
    options,
  });

  if (connection.type === "directSocket" || connection.type === "directPipe") {
    return {
      ...base,
      url: deps.buildDesktopTransportUrl({
        transportType: connection.type === "directSocket" ? "socket" : "pipe",
        transportPath: connection.path,
      }),
    };
  }

  if (connection.type === "remoteSsh") {
    return buildRemoteSshClientConfig({
      connection,
      base,
      desktopTransportFactory,
      buildDesktopTransportUrl: deps.buildDesktopTransportUrl,
    });
  }

  if (connection.type === "directTcp") {
    return {
      ...base,
      url: buildDaemonWebSocketUrl(connection.endpoint, { useTls: connection.useTls ?? false }),
    };
  }

  return buildRelayClientConfig({ connection, serverId, base });
}

export interface DaemonProbeResult<TClient extends DaemonProbeClient> {
  client: TClient;
  serverId: string;
  hostname: string | null;
}

export function connectAndProbe(
  config: DaemonClientConfig,
  timeoutMs: number,
): Promise<DaemonProbeResult<DaemonClient>>;
export function connectAndProbe<TClient extends DaemonProbeClient>(
  config: DaemonClientConfig,
  timeoutMs: number,
  deps: Pick<DaemonConnectionDependencies<TClient>, "createClient">,
  signal?: AbortSignal,
): Promise<DaemonProbeResult<TClient>>;
export function connectAndProbe(
  config: DaemonClientConfig,
  timeoutMs: number,
  deps: Pick<
    DaemonConnectionDependencies<DaemonProbeClient>,
    "createClient"
  > = defaultDaemonConnectionDependencies,
  signal?: AbortSignal,
): Promise<DaemonProbeResult<DaemonProbeClient>> {
  const client = deps.createClient(config);

  return probeClient(client, timeoutMs, signal).then((host) => ({ client, ...host }));
}

function closeAndDescribeFailure(client: DaemonProbeClient, error: unknown) {
  const reason = normalizeNonEmptyString(error instanceof Error ? error.message : String(error));
  const lastError = normalizeNonEmptyString(client.lastError);
  const legacyAuthFailure = getDaemonAuthFailureReason(error) ?? client.authFailureReason ?? null;
  const helloRejection =
    getDaemonHelloRejection(error) ??
    client.helloRejection ??
    (legacyAuthFailure
      ? normalizeHelloRejection({ reason: legacyAuthFailure, accepts: ["password"] })
      : null);
  const authFailureReason = deriveAuthFailureReason(helloRejection);
  const message = helloRejection
    ? getHelloRejectionMessage(helloRejection)
    : pickBestReason(reason, lastError);
  void client.close().catch(() => undefined);
  return new DaemonConnectionTestError(message, {
    reason,
    lastError,
    helloRejection,
    authFailureReason,
  });
}

/**
 * Connects `client`, giving up after `timeoutMs` or once `signal` aborts. A client that fails is
 * closed, and the error says why.
 *
 * `signal` counts only until the host admits the client. By then the client has stored the key the
 * host took, in place of the saved one, so the sign-in has to be kept.
 */
export function probeClient(
  client: DaemonProbeClient,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ serverId: string; hostname: string | null }> {
  return new Promise((resolve, reject) => {
    function giveUp(message: string) {
      settle();
      void client.close().catch(() => undefined);
      reject(
        new DaemonConnectionTestError(message, {
          reason: message,
          lastError: client.lastError ?? null,
        }),
      );
    }
    const abort = () => {
      // Server info is the admission; `connect` is about to resolve with it.
      if (client.getLastServerInfoMessage()) return;
      giveUp("Connection attempt ended");
    };
    const timer = setTimeout(() => giveUp("Connection timed out"), timeoutMs);
    function settle() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });

    void client
      .connect()
      .then(() => {
        settle();
        const serverInfo = client.getLastServerInfoMessage();
        if (!serverInfo) {
          giveUp("Missing server info message");
          return;
        }
        resolve({ serverId: serverInfo.serverId, hostname: serverInfo.hostname });
        return;
      })
      .catch((error) => {
        settle();
        reject(closeAndDescribeFailure(client, error));
      });
  });
}

interface ProbeOptions {
  serverId?: string;
  timeoutMs?: number;
  password?: string;
  invite?: string;
  acceptServerId?: DaemonClientConfig["acceptServerId"];
  capabilities?: DaemonClientConfig["capabilities"];
  trace?: DaemonClientConfig["trace"];
  createPluginClientBundleStore?: DaemonClientConfig["createPluginClientBundleStore"];
  createSyncPersistence?: (
    getServerId: () => string | undefined,
  ) => DaemonClientConfig["syncPersistence"];
  /** Ends the sign-in, unless the host has admitted it. See `probeClient`. */
  signal?: AbortSignal;
}

function resolveTimeout(connection: HostConnection, options?: ProbeOptions): number {
  if (options?.timeoutMs) return options.timeoutMs;
  if (connection.type === "relay") return 10_000;
  if (connection.type === "remoteSsh") return 15_000;
  return 6_000;
}

export function connectToDaemon(
  connection: HostConnection,
  options?: ProbeOptions,
): Promise<DaemonProbeResult<DaemonClient>>;
export function connectToDaemon<TClient extends DaemonProbeClient>(
  connection: HostConnection,
  options: ProbeOptions | undefined,
  deps: DaemonConnectionDependencies<TClient>,
): Promise<DaemonProbeResult<TClient>>;
export async function connectToDaemon(
  connection: HostConnection,
  options?: ProbeOptions,
  deps: DaemonConnectionDependencies<DaemonProbeClient> = defaultDaemonConnectionDependencies,
): Promise<DaemonProbeResult<DaemonProbeClient>> {
  const config = await buildClientConfig(connection, options?.serverId, options, deps);
  let serverId = options?.serverId;
  config.logger = deps.createLogger(() => serverId);
  if (options?.createSyncPersistence) {
    config.syncPersistence = options.createSyncPersistence(() => serverId);
  }
  const relaySocket: { state: RelaySocketState | null } = { state: null };
  if (config.e2ee) {
    config.e2ee.onRelaySocket = (state) => {
      relaySocket.state = state;
    };
  }
  const timeoutMs = resolveTimeout(connection, options);
  try {
    const result = await connectAndProbe(config, timeoutMs, deps, options?.signal);
    serverId = result.serverId;
    return result;
  } catch (error) {
    if (error instanceof DaemonConnectionTestError) {
      error.relayConnectFailed = relaySocket.state === "dialing";
    }
    throw error;
  }
}
