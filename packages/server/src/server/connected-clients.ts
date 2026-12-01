import type {
  DaemonClientsSnapshot,
  DaemonPermission,
  DaemonSessionSummary,
  DaemonSessionTransport,
  HelloClientInfo,
  WSClientType,
} from "@getpaseo/protocol/messages";

export interface ConnectedClientIdentity {
  transport: "direct" | "relay" | "hub";
  peer: "loopback" | "local_ipc" | "external";
  userAgent?: string;
  localEndpoint?: string;
}

export interface ConnectedClientRecord {
  sessionId: string;
  principalId: string;
  clientType: WSClientType;
  clientInfo: HelloClientInfo | null;
  appVersion: string | null;
  permissions: readonly DaemonPermission[];
  connectedAt: string;
  socketCount: number;
  isCurrentSession: boolean;
  isEphemeralPlugin: boolean;
  pluginId: string | null;
  viaSessionId: string | null;
  /** True when this session currently owns an active `DaemonLinkEndpoint`. */
  servesHostLink: boolean;
  identity: ConnectedClientIdentity | null;
}

export interface BuildConnectedClientsOptions {
  includeInternal?: boolean;
  isTailscaleEndpoint?: (localEndpoint: string) => boolean;
}

function parseBrowserName(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  if (/Edg\//.test(userAgent)) return "Edge";
  if (/Firefox\//.test(userAgent)) return "Firefox";
  if (/Chrome\//.test(userAgent) && !/Edg\//.test(userAgent)) return "Chrome";
  if (/Safari\//.test(userAgent) && !/Chrome\//.test(userAgent)) return "Safari";
  return null;
}

function resolveSessionName(record: ConnectedClientRecord): string | null {
  const explicit = record.clientInfo?.name?.trim();
  if (explicit) return explicit;
  if (record.pluginId) return record.pluginId;
  if (record.clientType === "hub") return "Paseo Hub";
  if (record.clientType === "browser") return parseBrowserName(record.identity?.userAgent);
  return null;
}

function resolveTransport(
  record: ConnectedClientRecord,
  isTailscaleEndpoint?: (localEndpoint: string) => boolean,
): DaemonSessionTransport {
  if (record.viaSessionId) return "via";
  const identity = record.identity;
  if (!identity) return "direct";
  if (identity.transport === "relay") return "relay";
  if (identity.transport === "hub") return "hub";
  if (identity.peer === "local_ipc") return "local_ipc";
  if (identity.peer === "loopback") return "local";
  if (identity.localEndpoint && isTailscaleEndpoint?.(identity.localEndpoint)) {
    return "tailscale";
  }
  return "direct";
}

function isInternalSession(record: ConnectedClientRecord): boolean {
  return record.isEphemeralPlugin || record.clientType === "cli" || record.clientType === "mcp";
}

function toSessionSummary(
  record: ConnectedClientRecord,
  isTailscaleEndpoint?: (localEndpoint: string) => boolean,
): DaemonSessionSummary {
  const transport = resolveTransport(record, isTailscaleEndpoint);
  return {
    sessionId: record.sessionId,
    principalId: record.principalId,
    isCurrentSession: record.isCurrentSession,
    name: resolveSessionName(record),
    platform: record.clientInfo?.platform ?? null,
    clientType: record.clientType,
    appVersion: record.appVersion,
    transport,
    ...(record.viaSessionId ? { viaSessionId: record.viaSessionId } : {}),
    ...(record.servesHostLink ? { servesHostLink: true } : {}),
    permissions: [...record.permissions],
    connectedAt: record.connectedAt,
    socketCount: record.socketCount,
  };
}

function compareSessions(a: DaemonSessionSummary, b: DaemonSessionSummary): number {
  if (a.isCurrentSession !== b.isCurrentSession) return a.isCurrentSession ? -1 : 1;
  const aLive = a.socketCount > 0 ? 1 : 0;
  const bLive = b.socketCount > 0 ? 1 : 0;
  if (aLive !== bLive) return bLive - aLive;
  return a.connectedAt.localeCompare(b.connectedAt);
}

export function buildConnectedClientsSnapshot(
  records: readonly ConnectedClientRecord[],
  options: BuildConnectedClientsOptions = {},
): DaemonClientsSnapshot {
  const includeInternal = options.includeInternal === true;
  const sessions: DaemonSessionSummary[] = [];

  for (const record of records) {
    if (
      !includeInternal &&
      !record.isCurrentSession &&
      !record.servesHostLink &&
      isInternalSession(record)
    ) {
      continue;
    }

    sessions.push(toSessionSummary(record, options.isTailscaleEndpoint));
  }

  sessions.sort(compareSessions);

  return { sessions };
}

export function createConnectedClientsNotifier(debounceMs = 100): {
  observe(listener: () => void): () => void;
  notify(): void;
  close(): void;
} {
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  return {
    observe(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify() {
      if (closed || listeners.size === 0) return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (closed) return;
        for (const listener of listeners) {
          listener();
        }
      }, debounceMs);
      timer.unref?.();
    },
    close() {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      listeners.clear();
    },
  };
}
