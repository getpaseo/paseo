import {
  buildConnectionOffer,
  RELAY_ROUTE_ID_PATTERN,
  type ConnectionOffer,
} from "@getpaseo/protocol/connection-offer";
import {
  normalizeHostPort,
  normalizeLoopbackToLocalhost,
  parseHostPort,
  serializeConnectionUri,
  serializeRelayConnectionUri,
  shouldUseTlsForDefaultHostedRelay,
} from "@getpaseo/protocol/daemon-endpoints";
import {
  DirectTcpHostConnectionSchema,
  type DirectTcpHostConnection as WireDirectTcpHostConnection,
} from "@getpaseo/protocol/host-connection-schema";
import {
  DEFAULT_SSH_DAEMON_PORT,
  serializeSshTransportUri,
  validatePort,
  validateSshHost,
} from "@getpaseo/protocol/ssh-transport";
import {
  type HostAppearance,
  defaultHostAppearance,
  HostAppearanceSchema,
} from "@/hosts/appearance";
import { z } from "zod";

export { DirectTcpHostConnectionSchema };
export type DirectTcpHostConnection = Omit<WireDirectTcpHostConnection, "password"> & {
  /** A direct route learned from a paired relay route. */
  learnedFromConnectionId?: string;
  /** Pinned daemon identity; learned routes require protected endpoint security. */
  daemonPublicKeyB64?: string;
};

/** A `local:` id stands in for a host until its daemon reports the real one. */
export function isPlaceholderServerId(serverId: string): boolean {
  return serverId.startsWith("local:");
}

export interface DirectSocketHostConnection {
  id: string;
  type: "directSocket";
  path: string;
}

export interface DirectPipeHostConnection {
  id: string;
  type: "directPipe";
  path: string;
}

export interface RemoteSshHostConnection {
  id: string;
  type: "remoteSsh";
  host: string;
  sshPort?: number;
  daemonPort?: number;
}

export interface RelayHostConnection {
  id: string;
  type: "relay";
  relayEndpoint: string;
  useTls?: boolean;
  daemonPublicKeyB64: string;
  routeId?: string;
  /**
   * Pinned once this daemon identity has negotiated protected endpoint
   * security, or when its pairing offer required it. Never cleared by a
   * connection failure; a new daemon identity is a different connection.
   */
  minimumSecurityMode?: "protected";
}

export interface RoutedHostConnection {
  id: string;
  type: "routed";
  originServerId: string;
}

export type HostConnection =
  | RoutedHostConnection
  | DirectTcpHostConnection
  | DirectSocketHostConnection
  | DirectPipeHostConnection
  | RemoteSshHostConnection
  | RelayHostConnection;

export type HostLifecycle = Record<string, never>;

export interface HostProfile {
  serverId: string;
  password?: string;
  label: string;
  appearance: HostAppearance;
  lifecycle: HostLifecycle;
  connections: HostConnection[];
  preferredConnectionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export function defaultLifecycle(): HostLifecycle {
  return {};
}

export function normalizeHostLabel(value: string | null | undefined, serverId: string): string {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : serverId;
}

export function orderHostsLocalFirst<T extends { serverId: string }>(
  hosts: readonly T[],
  localServerId: string | null,
): readonly T[] {
  if (!localServerId) {
    return hosts;
  }
  const localIndex = hosts.findIndex((host) => host.serverId === localServerId);
  if (localIndex <= 0) {
    return hosts;
  }
  const ordered = hosts.slice();
  const [local] = ordered.splice(localIndex, 1);
  if (local) {
    ordered.unshift(local);
  }
  return ordered;
}

/**
 * Resolves which host a settings host section should target: the picker
 * selection, else the local daemon, else the first connected host.
 *
 * Only a serverId that names a currently connected host is used. Both the
 * selection and the local daemon can name a host that isn't connected (a stale
 * selection, or a local daemon whose id persists in storage while it's stopped);
 * using one would resolve the section to an unknown id and render "host not found".
 */
export function resolveActiveHostServerId(params: {
  selectedServerId: string | null;
  localServerId: string | null;
  hosts: readonly { serverId: string }[];
  orderedHosts: readonly { serverId: string }[];
}): string | null {
  const { selectedServerId, localServerId, hosts, orderedHosts } = params;
  const connected = (serverId: string | null): string | null =>
    serverId && hosts.some((host) => host.serverId === serverId) ? serverId : null;
  return (
    connected(selectedServerId) ?? connected(localServerId) ?? orderedHosts[0]?.serverId ?? null
  );
}

function hostConnectionEquals(left: HostConnection, right: HostConnection): boolean {
  if (left.type !== right.type || left.id !== right.id) {
    return false;
  }

  if (left.type === "routed" && right.type === "routed")
    return left.originServerId === right.originServerId;
  if (left.type === "directTcp" && right.type === "directTcp")
    return directTcpConnectionEquals(left, right);
  if (left.type === "directSocket" && right.type === "directSocket") {
    return left.path === right.path;
  }
  if (left.type === "directPipe" && right.type === "directPipe") {
    return left.path === right.path;
  }
  if (left.type === "remoteSsh" && right.type === "remoteSsh") {
    return remoteSshConnectionEquals(left, right);
  }
  if (left.type === "relay" && right.type === "relay") {
    return relayHostConnectionEquals(left, right);
  }

  return false;
}

function directTcpConnectionEquals(
  left: DirectTcpHostConnection,
  right: DirectTcpHostConnection,
): boolean {
  return (
    left.endpoint === right.endpoint &&
    (left.useTls ?? false) === (right.useTls ?? false) &&
    left.learnedFromConnectionId === right.learnedFromConnectionId &&
    left.daemonPublicKeyB64 === right.daemonPublicKeyB64
  );
}

function relayHostConnectionEquals(left: RelayHostConnection, right: RelayHostConnection): boolean {
  return (
    left.relayEndpoint === right.relayEndpoint &&
    left.useTls === right.useTls &&
    left.daemonPublicKeyB64 === right.daemonPublicKeyB64 &&
    left.routeId === right.routeId
  );
}

function remoteSshConnectionEquals(
  left: RemoteSshHostConnection,
  right: RemoteSshHostConnection,
): boolean {
  return (
    left.host === right.host &&
    left.sshPort === right.sshPort &&
    left.daemonPort === right.daemonPort
  );
}

function hostLifecycleEquals(left: HostLifecycle, right: HostLifecycle): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function upsertHostConnectionById(
  connections: HostConnection[],
  connection: HostConnection,
): HostConnection[] {
  const next: HostConnection[] = [];
  let replaced = false;
  for (const existing of connections) {
    if (existing.id !== connection.id) {
      next.push(existing);
      continue;
    }

    if (replaced) continue;
    next.push(connection);
    replaced = true;
  }
  if (!replaced) next.push(connection);
  // A pin is never lost: the replaced record counts as much as the incoming one.
  return shareRelaySecurityPin(next, [...connections, connection]);
}

/**
 * The security pin belongs to the daemon identity, not to one relay address.
 * Once any relay route to a key is pinned, by a strict offer or a learned
 * handshake, every route to that key is pinned.
 */
function shareRelaySecurityPin(
  connections: HostConnection[],
  pinSources: HostConnection[],
): HostConnection[] {
  const pinnedKeys = new Set<string>();
  for (const connection of pinSources) {
    if (connection.type === "relay" && connection.minimumSecurityMode === "protected") {
      pinnedKeys.add(connection.daemonPublicKeyB64);
    }
  }
  return connections.map((connection) =>
    connection.type === "relay" &&
    connection.minimumSecurityMode !== "protected" &&
    pinnedKeys.has(connection.daemonPublicKeyB64)
      ? { ...connection, minimumSecurityMode: "protected" as const }
      : connection,
  );
}

function relaySecurityPinEquals(left: HostConnection, right: HostConnection): boolean {
  const pinOf = (connection: HostConnection) =>
    connection.type === "relay" ? connection.minimumSecurityMode : undefined;
  return pinOf(left) === pinOf(right);
}

/**
 * Records that the relay daemon identity `daemonPublicKeyB64` negotiated
 * protected endpoint security. Every relay route to that identity is pinned.
 * Returns the same array when nothing changes.
 */
export function pinRelayProtectedSecurityInProfiles(input: {
  profiles: HostProfile[];
  serverId: string;
  daemonPublicKeyB64: string;
  now?: string;
}): HostProfile[] {
  const now = input.now ?? new Date().toISOString();
  let changed = false;
  const next = input.profiles.map((host) => {
    if (host.serverId !== input.serverId) return host;
    const connections = host.connections.map((connection) => {
      if (
        connection.type !== "relay" ||
        connection.daemonPublicKeyB64 !== input.daemonPublicKeyB64 ||
        connection.minimumSecurityMode === "protected"
      ) {
        return connection;
      }
      changed = true;
      return { ...connection, minimumSecurityMode: "protected" as const };
    });
    return changed ? { ...host, connections, updatedAt: now } : host;
  });
  return changed ? next : input.profiles;
}

function hasProfileChanged(input: {
  matchingCount: number;
  previous: HostProfile;
  serverId: string;
  password?: string;
  createdAt: string;
  label: string;
  preferredConnectionId: string;
  lifecycle: HostLifecycle;
  connections: HostConnection[];
}): boolean {
  const { previous, connections } = input;
  return (
    input.matchingCount > 1 ||
    previous.serverId !== input.serverId ||
    input.password !== previous.password ||
    input.createdAt !== previous.createdAt ||
    input.label !== previous.label ||
    input.preferredConnectionId !== previous.preferredConnectionId ||
    !hostLifecycleEquals(previous.lifecycle, input.lifecycle) ||
    connections.length !== previous.connections.length ||
    connections.some((candidate, index) => {
      const old = previous.connections[index];
      // Identity equality decides profile matching; the pin is policy on top of it.
      return (
        !old || !hostConnectionEquals(candidate, old) || !relaySecurityPinEquals(candidate, old)
      );
    })
  );
}

export interface UpsertHostConnectionResult {
  profiles: HostProfile[];
  /**
   * True when inserting the connection replaced a previously saved relay daemon key,
   * indicating a new cryptographic daemon identity for that host.
   */
  identityReplaced: boolean;
}

function resolveUpsertedHostPassword(input: {
  password?: string;
  savedPassword?: string;
  identityReplaced: boolean;
}): string | undefined {
  return input.password || (input.identityReplaced ? undefined : input.savedPassword);
}

export function upsertHostConnectionInProfiles(input: {
  profiles: HostProfile[];
  serverId: string;
  label?: string;
  connection: HostConnection;
  preferConnection?: boolean;
  password?: string;
  now?: string;
}): UpsertHostConnectionResult {
  const serverId = input.serverId.trim();
  if (!serverId) {
    throw new Error("serverId is required");
  }

  const now = input.now ?? new Date().toISOString();
  const password = input.password;
  const normalizedConnection = input.connection;
  const labelTrimmed = input.label?.trim() ?? "";
  const derivedLabel = labelTrimmed || serverId;
  const existing = input.profiles;
  const matchingIndexes = existing.reduce<number[]>((matches, daemon, index) => {
    if (
      daemon.serverId === serverId ||
      // A routed candidate names its origin; its destination belongs to the host profile.
      (normalizedConnection.type !== "routed" &&
        daemon.connections.some((existingConnection) =>
          hostConnectionEquals(existingConnection, normalizedConnection),
        ))
    ) {
      matches.push(index);
    }
    return matches;
  }, []);

  if (matchingIndexes.length === 0) {
    const profile: HostProfile = {
      serverId,
      ...(password ? { password } : {}),
      label: derivedLabel,
      appearance: defaultHostAppearance(),
      lifecycle: defaultLifecycle(),
      connections: [normalizedConnection],
      preferredConnectionId: normalizedConnection.id,
      createdAt: now,
      updatedAt: now,
    };
    return { profiles: [...existing, profile], identityReplaced: false };
  }

  const matchedProfiles = matchingIndexes.map((index) => existing[index]);
  const prev = matchedProfiles.find((daemon) => daemon.serverId === serverId) ?? matchedProfiles[0];
  const savedConnections = matchedProfiles.flatMap((daemon) => daemon.connections);
  // A host has one daemon identity. A relay connection with another key
  // replaces it: routes to the old key go, and so does the password saved for
  // the old daemon, so it is never sent to the new one.
  const identityReplaced =
    normalizedConnection.type === "relay" &&
    findReplacedRelayKey(savedConnections, normalizedConnection.daemonPublicKeyB64) !== null;
  const isRandomWindowsOwnerPipe =
    normalizedConnection.type === "directPipe" &&
    normalizedConnection.path.startsWith("\\\\.\\pipe\\paseo-owner-");
  const keptConnections = (
    identityReplaced
      ? savedConnections.filter(
          (connection) =>
            connection.type !== "relay" &&
            (connection.type !== "directTcp" || !connection.learnedFromConnectionId),
        )
      : savedConnections
  ).filter(
    (connection) =>
      !isRandomWindowsOwnerPipe ||
      connection.type !== "directPipe" ||
      !connection.path.startsWith("\\\\.\\pipe\\paseo-owner-") ||
      connection.id === normalizedConnection.id,
  );
  const nextConnections = upsertHostConnectionById(keptConnections, normalizedConnection);
  const { password: savedPassword, ...prevWithoutPassword } = prev;
  const nextPassword = resolveUpsertedHostPassword({
    password,
    savedPassword,
    identityReplaced,
  });
  const nextLifecycle = prev.lifecycle;
  const nextLabel = prev.label === prev.serverId ? derivedLabel : prev.label;
  const keepsPreviousPreference =
    !input.preferConnection &&
    Boolean(prev.preferredConnectionId) &&
    nextConnections.some((connection) => connection.id === prev.preferredConnectionId);
  const nextPreferredConnectionId = keepsPreviousPreference
    ? prev.preferredConnectionId!
    : normalizedConnection.id;
  const nextCreatedAt = matchedProfiles.reduce(
    (earliest, daemon) => (daemon.createdAt < earliest ? daemon.createdAt : earliest),
    prev.createdAt,
  );
  const changed = hasProfileChanged({
    matchingCount: matchingIndexes.length,
    previous: prev,
    serverId,
    password: nextPassword,
    createdAt: nextCreatedAt,
    label: nextLabel,
    preferredConnectionId: nextPreferredConnectionId,
    lifecycle: nextLifecycle,
    connections: nextConnections,
  });

  if (!changed) {
    return { profiles: existing, identityReplaced };
  }

  const nextProfile: HostProfile = {
    ...prevWithoutPassword,
    ...(nextPassword ? { password: nextPassword } : {}),
    serverId,
    label: nextLabel,
    lifecycle: nextLifecycle,
    connections: nextConnections,
    preferredConnectionId: nextPreferredConnectionId,
    createdAt: nextCreatedAt,
    updatedAt: now,
  };

  const firstIndex = matchingIndexes[0];
  const matchingIndexSet = new Set(matchingIndexes);
  const next = existing.filter((_daemon, index) => !matchingIndexSet.has(index));
  next.splice(firstIndex, 0, nextProfile);
  return { profiles: next, identityReplaced };
}

export function reconcileLearnedDirectConnections(input: {
  host: HostProfile;
  sourceConnectionId: string;
  daemonPublicKeyB64: string;
  endpoints: readonly string[];
}): HostProfile {
  const isSupersededLearnedConnection = (connection: HostConnection): boolean =>
    connection.type === "directTcp" &&
    Boolean(connection.learnedFromConnectionId) &&
    (connection.learnedFromConnectionId === input.sourceConnectionId ||
      connection.daemonPublicKeyB64 === input.daemonPublicKeyB64);
  const otherEndpoints = new Set(
    input.host.connections.flatMap((connection) =>
      connection.type === "directTcp" && !isSupersededLearnedConnection(connection)
        ? [connection.endpoint]
        : [],
    ),
  );
  const learned = [...new Set(input.endpoints)].flatMap((endpoint): DirectTcpHostConnection[] => {
    try {
      const normalized = normalizeHostPort(endpoint);
      if (otherEndpoints.has(normalized)) return [];
      return [
        {
          id: `direct:${normalized}`,
          type: "directTcp",
          endpoint: normalized,
          useTls: false,
          learnedFromConnectionId: input.sourceConnectionId,
          daemonPublicKeyB64: input.daemonPublicKeyB64,
        },
      ];
    } catch {
      return [];
    }
  });
  const connections = [
    ...input.host.connections.filter((connection) => !isSupersededLearnedConnection(connection)),
    ...learned,
  ];
  if (JSON.stringify(connections) === JSON.stringify(input.host.connections)) return input.host;
  return { ...input.host, connections, updatedAt: new Date().toISOString() };
}

export function connectionFromListen(listen: string): HostConnection | null {
  const normalizedListen = listen.trim();
  if (!normalizedListen) {
    return null;
  }

  if (normalizedListen.startsWith("pipe://")) {
    const path = normalizedListen.slice("pipe://".length).trim();
    return path ? { id: `pipe:${path}`, type: "directPipe", path } : null;
  }

  if (normalizedListen.startsWith("unix://")) {
    const path = normalizedListen.slice("unix://".length).trim();
    return path ? { id: `socket:${path}`, type: "directSocket", path } : null;
  }

  if (normalizedListen.startsWith("\\\\.\\pipe\\")) {
    return {
      id: `pipe:${normalizedListen}`,
      type: "directPipe",
      path: normalizedListen,
    };
  }

  if (normalizedListen.startsWith("/")) {
    return {
      id: `socket:${normalizedListen}`,
      type: "directSocket",
      path: normalizedListen,
    };
  }

  try {
    const endpoint = normalizeLoopbackToLocalhost(normalizeHostPort(normalizedListen));
    return {
      id: `direct:${endpoint}`,
      type: "directTcp",
      endpoint,
    };
  } catch {
    return null;
  }
}

/**
 * The host connection string (`@getpaseo/protocol/host-target` grammar) that dials
 * this connection, or null for a routed connection, which has no address of its own.
 */
export function hostConnectionUri(connection: HostConnection, serverId: string): string | null {
  switch (connection.type) {
    case "directTcp":
      return serializeConnectionUri({
        ...parseHostPort(connection.endpoint),
        useTls: connection.useTls ?? false,
        ...(connection.daemonPublicKeyB64
          ? { daemonPublicKeyB64: connection.daemonPublicKeyB64 }
          : {}),
      });
    case "directSocket":
      return `unix://${connection.path}`;
    case "directPipe":
      return `pipe://${connection.path}`;
    case "remoteSsh":
      return serializeSshTransportUri(connection);
    case "relay": {
      if (!serverId || !connection.daemonPublicKeyB64) return null;
      return serializeRelayConnectionUri({
        offer: buildConnectionOffer({
          serverId,
          daemonPublicKeyB64: connection.daemonPublicKeyB64,
          endpoint: connection.relayEndpoint,
          useTls: connection.useTls ?? shouldUseTlsForDefaultHostedRelay(connection.relayEndpoint),
          routeId: connection.routeId,
          minimumSecurityMode: connection.minimumSecurityMode,
        }),
      });
    }
    case "routed":
      return null;
  }
}

export function relayConnectionFromOffer(offer: ConnectionOffer): RelayHostConnection {
  // COMPAT(oldRelayOfferTls): added in v0.1.73, remove after 2026-11-10.
  const useTls = offer.relay.useTls ?? shouldUseTlsForDefaultHostedRelay(offer.relay.endpoint);
  const relayEndpoint = normalizeHostPort(offer.relay.endpoint);
  return {
    id: useTls ? `relay:wss:${relayEndpoint}` : `relay:${relayEndpoint}`,
    type: "relay",
    relayEndpoint,
    useTls,
    daemonPublicKeyB64: offer.daemonPublicKeyB64.trim(),
    ...(offer.v === 3 ? { routeId: offer.relay.routeId } : {}),
    ...(offer.minimumSecurityMode ? { minimumSecurityMode: offer.minimumSecurityMode } : {}),
  };
}

export function createRemoteSshHostConnection(input: {
  host: string;
  sshPort?: number;
  daemonPort?: number;
}): RemoteSshHostConnection {
  const host = validateSshHost(input.host);
  const sshPort = input.sshPort === undefined ? undefined : validatePort(input.sshPort, "SSH port");

  const daemonPort =
    input.daemonPort === undefined || input.daemonPort === DEFAULT_SSH_DAEMON_PORT
      ? undefined
      : validatePort(input.daemonPort, "Daemon port");

  const id = [
    "ssh",
    encodeURIComponent(host),
    sshPort === undefined ? "" : String(sshPort),
    daemonPort === undefined ? "" : String(daemonPort),
  ].join(":");

  return {
    id,
    type: "remoteSsh",
    host,
    ...(sshPort !== undefined ? { sshPort } : {}),
    ...(daemonPort !== undefined ? { daemonPort } : {}),
  };
}

const StoredHostConnectionSchema = z.discriminatedUnion("type", [
  z.strictObject({ id: z.string(), type: z.literal("routed"), originServerId: z.string().min(1) }),
  z.strictObject({
    id: z.string().optional(),
    type: z.literal("directTcp"),
    endpoint: z.string(),
    useTls: z.boolean().optional(),
    password: z.string().optional(),
    learnedFromConnectionId: z.string().optional(),
    daemonPublicKeyB64: z.string().optional(),
  }),
  z.strictObject({
    id: z.string().optional(),
    type: z.literal("directSocket"),
    path: z.string(),
  }),
  z.strictObject({
    id: z.string().optional(),
    type: z.literal("directPipe"),
    path: z.string(),
  }),
  z.strictObject({
    id: z.string().optional(),
    type: z.literal("remoteSsh"),
    host: z.string(),
    sshPort: z.number().optional(),
    daemonPort: z.number().optional(),
  }),
  z.strictObject({
    id: z.string().optional(),
    type: z.literal("relay"),
    relayEndpoint: z.string(),
    useTls: z.boolean().optional(),
    daemonPublicKeyB64: z.string(),
    routeId: z.string().regex(RELAY_ROUTE_ID_PATTERN).optional(),
    minimumSecurityMode: z.literal("protected").optional(),
  }),
]);
const StoredHostProfileSchema = z.strictObject({
  serverId: z.string().trim().min(1),
  password: z.string().optional(),
  label: z.string().optional(),
  appearance: HostAppearanceSchema.optional(),
  lifecycle: z.strictObject({}).optional(),
  // Read one by one, so a connection kind another build wrote skips only that connection.
  connections: z.array(z.unknown()).min(1),
  preferredConnectionId: z.string().nullable().optional(),
  createdAt: z.string().datetime({ offset: true }).optional(),
  updatedAt: z.string().datetime({ offset: true }).optional(),
});
type StoredHostConnection = z.infer<typeof StoredHostConnectionSchema>;

function normalizeStoredConnection(connection: StoredHostConnection): HostConnection | null {
  if (connection.type === "routed") return connection;
  if (connection.type === "directTcp") return normalizeStoredDirectTcpConnection(connection);
  if (connection.type === "directSocket") {
    const path = connection.path.trim();
    return path ? { id: `socket:${path}`, type: "directSocket", path } : null;
  }
  if (connection.type === "directPipe") {
    const path = connection.path.trim();
    return path ? { id: `pipe:${path}`, type: "directPipe", path } : null;
  }
  if (connection.type === "remoteSsh") {
    try {
      return createRemoteSshHostConnection({
        host: connection.host,
        ...(connection.sshPort !== undefined ? { sshPort: connection.sshPort } : {}),
        ...(connection.daemonPort !== undefined ? { daemonPort: connection.daemonPort } : {}),
      });
    } catch {
      return null;
    }
  }
  if (connection.type === "relay") {
    try {
      const relayEndpoint = normalizeHostPort(connection.relayEndpoint);
      const daemonPublicKeyB64 = connection.daemonPublicKeyB64.trim();
      if (!daemonPublicKeyB64) return null;
      const useTls = connection.useTls;
      return {
        id: useTls === true ? `relay:wss:${relayEndpoint}` : `relay:${relayEndpoint}`,
        type: "relay",
        relayEndpoint,
        ...(useTls !== undefined ? { useTls } : {}),
        daemonPublicKeyB64,
        ...(connection.routeId ? { routeId: connection.routeId } : {}),
        ...(connection.minimumSecurityMode
          ? { minimumSecurityMode: connection.minimumSecurityMode }
          : {}),
      };
    } catch {
      return null;
    }
  }

  return null;
}

function normalizeStoredDirectTcpConnection(
  connection: Extract<StoredHostConnection, { type: "directTcp" }>,
): DirectTcpHostConnection | null {
  try {
    if (Boolean(connection.learnedFromConnectionId) !== Boolean(connection.daemonPublicKeyB64))
      return null;
    const endpoint = normalizeLoopbackToLocalhost(normalizeHostPort(connection.endpoint));
    const parsed = DirectTcpHostConnectionSchema.parse({
      id: `direct:${endpoint}`,
      type: "directTcp",
      endpoint,
      useTls: connection.useTls,
    });
    return {
      id: parsed.id,
      type: parsed.type,
      endpoint: parsed.endpoint,
      useTls: parsed.useTls,
      ...(connection.learnedFromConnectionId && connection.daemonPublicKeyB64
        ? {
            learnedFromConnectionId: connection.learnedFromConnectionId,
            daemonPublicKeyB64: connection.daemonPublicKeyB64,
          }
        : {}),
    };
  } catch {
    return null;
  }
}

export function normalizeStoredHostProfile(entry: unknown): HostProfile | null {
  return readStoredHost(entry)?.profile ?? null;
}

interface StoredHostRead {
  profile: HostProfile;
  unreadableConnections: unknown[];
  movedConnectionPassword: boolean;
}

function readStoredHost(entry: unknown): StoredHostRead | null {
  const result = StoredHostProfileSchema.safeParse(entry);
  if (!result.success) {
    return null;
  }
  const record = result.data;
  const serverId = record.serverId;
  const storedConnections: StoredHostConnection[] = [];
  const unreadableConnections: unknown[] = [];
  for (const stored of record.connections) {
    const parsed = StoredHostConnectionSchema.safeParse(stored);
    if (parsed.success) storedConnections.push(parsed.data);
    else unreadableConnections.push(stored);
  }
  // COMPAT(connectionPassword): added in v0.9.1, remove after 2027-03-24 once stored direct passwords have migrated.
  const legacyPassword = storedConnections.find(
    (connection) => connection.type === "directTcp" && connection.password,
  );
  const password =
    record.password ?? (legacyPassword?.type === "directTcp" ? legacyPassword.password : undefined);

  const normalizedConnections = storedConnections
    .map((connection) => normalizeStoredConnection(connection))
    .filter((connection): connection is HostConnection => connection !== null);
  const connections = normalizedConnections.filter(
    (connection) =>
      connection.type !== "directTcp" ||
      !connection.learnedFromConnectionId ||
      normalizedConnections.some(
        (source) =>
          source.id === connection.learnedFromConnectionId &&
          source.type === "relay" &&
          source.daemonPublicKeyB64 === connection.daemonPublicKeyB64,
      ),
  );
  if (connections.length === 0) {
    return null;
  }

  const now = new Date().toISOString();
  const label = normalizeHostLabel(record.label, serverId);
  const preferredConnectionId =
    record.preferredConnectionId !== null &&
    record.preferredConnectionId !== undefined &&
    connections.some((connection) => connection.id === record.preferredConnectionId)
      ? record.preferredConnectionId
      : (connections[0]?.id ?? null);

  return {
    profile: {
      serverId,
      ...(password ? { password } : {}),
      label,
      appearance: record.appearance ?? defaultHostAppearance(),
      lifecycle: defaultLifecycle(),
      connections,
      preferredConnectionId,
      createdAt: record.createdAt ?? now,
      updatedAt: record.updatedAt ?? now,
    },
    unreadableConnections,
    movedConnectionPassword: legacyPassword !== undefined,
  };
}

/**
 * Stored registry entries this build can't read, such as a connection kind added by a newer
 * build. `writeHostRegistry` writes them back so that build still finds them.
 */
export interface UnreadableHostEntries {
  hosts: unknown[];
  connectionsByServerId: Map<string, unknown[]>;
}

export function readHostRegistry(stored: unknown[]): {
  hosts: HostProfile[];
  unreadable: UnreadableHostEntries;
  // COMPAT(connectionPassword): added in v0.9.1, remove after 2027-03-24 with stored-password migration.
  movedConnectionPassword: boolean;
} {
  const hosts: HostProfile[] = [];
  const unreadable: UnreadableHostEntries = { hosts: [], connectionsByServerId: new Map() };
  let movedConnectionPassword = false;
  for (const entry of stored) {
    const read = readStoredHost(entry);
    if (!read) {
      unreadable.hosts.push(entry);
      continue;
    }
    hosts.push(read.profile);
    if (read.unreadableConnections.length > 0) {
      unreadable.connectionsByServerId.set(read.profile.serverId, read.unreadableConnections);
    }
    movedConnectionPassword ||= read.movedConnectionPassword;
  }
  return { hosts, unreadable, movedConnectionPassword };
}

export function writeHostRegistry(
  hosts: HostProfile[],
  unreadable: UnreadableHostEntries,
): unknown[] {
  const savedServerIds = new Set(hosts.map((host) => host.serverId));
  const written: unknown[] = hosts.map((host) => {
    const kept = unreadable.connectionsByServerId.get(host.serverId);
    return kept ? { ...host, connections: [...host.connections, ...kept] } : host;
  });
  for (const entry of unreadable.hosts) {
    // A host this build saved again replaces the entry it couldn't read.
    const serverId = readStoredServerId(entry);
    if (serverId === null || !savedServerIds.has(serverId)) written.push(entry);
  }
  return written;
}

/** Drops the entries this build couldn't read for a host you removed. */
export function forgetUnreadableHost(
  unreadable: UnreadableHostEntries,
  serverId: string,
): UnreadableHostEntries {
  const connectionsByServerId = new Map(unreadable.connectionsByServerId);
  connectionsByServerId.delete(serverId);
  return {
    hosts: unreadable.hosts.filter((entry) => readStoredServerId(entry) !== serverId),
    connectionsByServerId,
  };
}

function readStoredServerId(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null || !("serverId" in entry)) return null;
  return typeof entry.serverId === "string" ? entry.serverId.trim() : null;
}

/**
 * The saved relay daemon key that `daemonPublicKeyB64` would replace, or null
 * when every saved relay connection already uses that key (or there is none).
 */
export function findReplacedRelayKey(
  connections: readonly HostConnection[],
  daemonPublicKeyB64: string,
): string | null {
  for (const connection of connections) {
    if (connection.type === "relay" && connection.daemonPublicKeyB64 !== daemonPublicKeyB64) {
      return connection.daemonPublicKeyB64;
    }
  }
  return null;
}

export function hostHasConnection(host: HostProfile, connection: HostConnection): boolean {
  return host.connections.some((existing) => hostConnectionEquals(existing, connection));
}

export function registryHasConnection(hosts: HostProfile[], connection: HostConnection): boolean {
  return hosts.some((host) => hostHasConnection(host, connection));
}
