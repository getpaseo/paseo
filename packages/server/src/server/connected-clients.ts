import { isIP } from "node:net";
import type {
  DaemonClientsSnapshot,
  DaemonPermission,
  DaemonSessionIpSource,
  DaemonSessionSummary,
  DaemonSessionTransport,
  HelloClientInfo,
  HelloClientPlatform,
  WSClientType,
} from "@getpaseo/protocol/messages";

export interface ConnectedClientIdentity {
  transport: "direct" | "relay" | "hub";
  peer: "loopback" | "local_ipc" | "external";
  userAgent?: string;
  remoteAddress?: string;
  localEndpoint?: string;
}

export interface ConnectedClientRecord {
  sessionId: string;
  clientId?: string;
  principalId: string;
  accountId?: string;
  accountLabel?: string;
  credentialId?: string | null;
  authMethod?: string | null;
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
  hostDisplayName?: string;
  includeInternal?: boolean;
  isTailscaleEndpoint?: (localEndpoint: string) => boolean;
}

const BIDI_CONTROL_PATTERN = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const WHITESPACE_CONTROL_PATTERN = /[\t\n\v\f\r]/g;

function stripAsciiControlChars(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x20 && code !== 0x7f) {
      result += value[index];
    }
  }
  return result;
}

export function sanitizeClientDisplayText(
  value: string | null | undefined,
  maxLength: number,
): string | null {
  if (typeof value !== "string") return null;
  const withoutBidi = value
    .replace(BIDI_CONTROL_PATTERN, "")
    .replace(WHITESPACE_CONTROL_PATTERN, " ");
  const cleaned = stripAsciiControlChars(withoutBidi).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLength);
}

export function normalizeObservedRemoteIp(raw: string | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  const zoneIndex = candidate.indexOf("%");
  if (zoneIndex !== -1) {
    candidate = candidate.slice(0, zoneIndex);
  }
  if (candidate.toLowerCase().startsWith("::ffff:")) {
    const ipv4 = candidate.slice("::ffff:".length);
    if (isIP(ipv4) === 4) {
      return ipv4;
    }
  }
  return isIP(candidate) !== 0 ? candidate : null;
}

function parseBrowserName(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  if (/Edg(?:A|iOS)?\//.test(userAgent)) return "Edge";
  if (/OPR\//.test(userAgent)) return "Opera";
  if (/(?:Firefox|FxiOS)\//.test(userAgent)) return "Firefox";
  if (/(?:Chrome|CriOS)\//.test(userAgent) && !/Edg(?:A|iOS)?\//.test(userAgent)) return "Chrome";
  if (/Safari\//.test(userAgent) && !/(?:Chrome|CriOS)\//.test(userAgent)) return "Safari";
  return null;
}

function parseOsFromUserAgent(
  userAgent: string | undefined,
): { platform: HelloClientPlatform; osName: string } | null {
  if (!userAgent) return null;
  if (/iPhone|iPad|iPod/.test(userAgent)) return { platform: "ios", osName: "iOS" };
  if (/Android/.test(userAgent)) return { platform: "android", osName: "Android" };
  if (/CrOS/.test(userAgent)) return { platform: "web", osName: "ChromeOS" };
  if (/Windows NT|Win64|WOW64/.test(userAgent)) return { platform: "windows", osName: "Windows" };
  if (/Macintosh|Mac OS X/.test(userAgent)) return { platform: "macos", osName: "macOS" };
  if (/Linux|X11/.test(userAgent)) return { platform: "linux", osName: "Linux" };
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

function resolveObservedIp(
  record: ConnectedClientRecord,
  transport: DaemonSessionTransport,
): { remoteIp: string | null; ipSource: DaemonSessionIpSource | null } {
  if (transport !== "direct" && transport !== "tailscale" && transport !== "local") {
    return { remoteIp: null, ipSource: null };
  }
  const remoteIp = normalizeObservedRemoteIp(record.identity?.remoteAddress);
  return {
    remoteIp,
    ipSource: remoteIp ? "direct" : null,
  };
}

function resolveDefaultAppKind(record: ConnectedClientRecord): string | null {
  if (record.clientType === "hub") return "hub";
  if (record.pluginId) return "plugin";
  if (record.servesHostLink) return "daemon";
  if (record.clientType === "cli") return "cli";
  if (record.clientType === "mcp") return "mcp";
  return null;
}

interface ResolvedClientMetadata {
  name: string | null;
  platform: HelloClientPlatform | null;
  appKind: string | null;
  osName: string | null;
  osVersion: string | null;
  deviceModel: string | null;
  browserName: string | null;
}

function applyUserAgentFallback(
  metadata: ResolvedClientMetadata,
  clientType: WSClientType,
  userAgent: string | undefined,
): void {
  if (!userAgent) return;
  const parsedOs = parseOsFromUserAgent(userAgent);
  if (/Electron\//.test(userAgent)) {
    // COMPAT(legacyElectronUserAgent): added in v0.19.x for 0.18.x Electron desktop clients that
    // connected directly with clientType: "mobile" and no clientInfo; remove after 2027-06-15.
    metadata.appKind ??= "desktop";
    if (parsedOs) {
      metadata.platform ??= parsedOs.platform;
      metadata.osName ??= parsedOs.osName;
    }
    return;
  }
  if (clientType !== "browser") return;
  const parsedBrowser = parseBrowserName(userAgent);
  metadata.appKind ??= "web";
  metadata.browserName ??= parsedBrowser;
  metadata.osName ??= parsedOs?.osName ?? null;
  if (!metadata.name && parsedBrowser) {
    metadata.name = metadata.osName ? `${parsedBrowser} on ${metadata.osName}` : parsedBrowser;
  }
}

function resolveFallbackName(record: ConnectedClientRecord): string | null {
  if (record.pluginId) return sanitizeClientDisplayText(record.pluginId, 128);
  if (record.clientType === "hub") return "Paseo Hub";
  return null;
}

function resolveClientMetadata(record: ConnectedClientRecord): ResolvedClientMetadata {
  const metadata: ResolvedClientMetadata = {
    name: sanitizeClientDisplayText(record.clientInfo?.name, 128),
    platform: record.clientInfo?.platform ?? null,
    appKind: sanitizeClientDisplayText(record.clientInfo?.appKind, 32),
    osName: sanitizeClientDisplayText(record.clientInfo?.osName, 48),
    osVersion: sanitizeClientDisplayText(record.clientInfo?.osVersion, 48),
    deviceModel: sanitizeClientDisplayText(record.clientInfo?.deviceModel, 96),
    browserName: sanitizeClientDisplayText(record.clientInfo?.browserName, 48),
  };

  applyUserAgentFallback(metadata, record.clientType, record.identity?.userAgent);
  metadata.name ??= resolveFallbackName(record);
  metadata.appKind ??= resolveDefaultAppKind(record);
  return metadata;
}

function isInternalSession(record: ConnectedClientRecord): boolean {
  return record.isEphemeralPlugin || record.clientType === "cli" || record.clientType === "mcp";
}

function toSessionSummary(
  record: ConnectedClientRecord,
  options: BuildConnectedClientsOptions,
): DaemonSessionSummary {
  const transport = resolveTransport(record, options.isTailscaleEndpoint);
  const metadata = resolveClientMetadata(record);
  const localDesktop =
    metadata.appKind === "desktop" && (transport === "local_ipc" || transport === "local");
  if (localDesktop && options.hostDisplayName) metadata.name = options.hostDisplayName;
  const { remoteIp, ipSource } = resolveObservedIp(record, transport);
  const deviceKey = record.clientId ? `client:${record.principalId}:${record.clientId}` : undefined;
  return {
    sessionId: record.sessionId,
    ...(deviceKey ? { deviceKey } : {}),
    principalId: record.principalId,
    ...(record.accountId !== undefined ? { accountId: record.accountId } : {}),
    ...(record.accountLabel !== undefined ? { accountLabel: record.accountLabel } : {}),
    ...(record.credentialId !== undefined ? { credentialId: record.credentialId } : {}),
    isCurrentSession: record.isCurrentSession,
    name: metadata.name,
    platform: metadata.platform,
    clientType: record.clientType,
    appKind: metadata.appKind,
    osName: metadata.osName,
    osVersion: metadata.osVersion,
    deviceModel: metadata.deviceModel,
    browserName: metadata.browserName,
    appVersion: sanitizeClientDisplayText(record.appVersion, 64),
    transport,
    remoteIp,
    ipSource,
    authMethod: record.authMethod ?? null,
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

    sessions.push(toSessionSummary(record, options));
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
