import net, { type AddressInfo, type Server, type Socket } from "node:net";
import {
  DEFAULT_BROWSER_PROFILE_SLUG,
  getBrowserPartition,
  parseBrowserPartition,
} from "../../browser-partition.js";
import { createOsSocketOwnerVerifier, type SocketOwnerVerifier } from "./socket-owner.js";
import {
  performSocks5Handshake,
  Socks5Error,
  Socks5ReplyCode,
  socks5ReplyForTunnelCloseReason,
  writeSocks5Reply,
} from "./socks5.js";
import { TunnelMuxClient } from "./tunnel-mux.js";
import type { HostTransportSpec } from "@getpaseo/protocol/host-target";
import { targetsEqual } from "./target.js";
import type { TunnelWireConnection } from "./tunnel-transport.js";

export type BrowserProxyStatus = "idle" | "connecting" | "ready" | "reconnecting" | "error";

export interface BrowserProxyStatusSnapshot {
  serverId: string;
  /** Profile slug -> partition, for every profile session bound and verified on this host. */
  profilePartitions: Record<string, string>;
  status: BrowserProxyStatus;
  error: string | null;
  socksPort: number | null;
}

export interface BrowserProxySessionLike {
  setProxy(config: {
    mode: "fixed_servers";
    proxyRules: string;
    proxyBypassRules: string;
  }): Promise<void>;
  closeAllConnections(): Promise<void>;
  resolveProxy(url: string): Promise<string>;
}

export interface BrowserProxyManagerDeps {
  requestTicket: (serverId: string) => Promise<string>;
  getSessionForPartition: (partition: string) => BrowserProxySessionLike;
  verifySocketOwner?: SocketOwnerVerifier;
  openTunnelWire?: (input: {
    target: HostTransportSpec;
    ticket: string;
  }) => Promise<TunnelWireConnection>;
  onStatusChange?: (status: BrowserProxyStatusSnapshot) => void;
  log?: {
    info: (message: string, details?: Record<string, unknown>) => void;
    warn: (message: string, details?: Record<string, unknown>) => void;
  };
}

export interface EnsureHostProxyInput {
  serverId: string;
  target: HostTransportSpec;
  /** The browser profile whose session to bind to the host proxy. Defaults to `default`. */
  profileSlug?: string;
  forceReconnect?: boolean;
}

export interface BrowserProxyManager {
  ensureHostProxy(input: EnsureHostProxyInput): Promise<BrowserProxyStatusSnapshot>;
  updateHostProxyTarget(input: { serverId: string; target: HostTransportSpec }): void;
  getHostProxyStatus(serverId: string): BrowserProxyStatusSnapshot | null;
  isAllowedHostPartition(partition: string): boolean;
  isProxiedSession(session: object): boolean;
  listKnownPartitions(): string[];
  releaseProfile(profileSlug: string): void;
  releaseHostProxy(serverId: string): Promise<void>;
  disposeAll(): Promise<void>;
}

interface ConnectAttempt {
  readonly promise: Promise<TunnelMuxClient>;
  superseded: boolean;
  supersede: () => void;
}

/**
 * One host route: one loopback SOCKS5 server and one tunnel. Every profile session
 * on the host points `setProxy` at the same SOCKS5 port.
 */
interface HostProxyEntry {
  readonly serverId: string;
  target: HostTransportSpec;
  status: BrowserProxyStatus;
  error: string | null;
  socksServer: Server | null;
  socksPort: number | null;
  /** Profile slug -> bound partition and Chromium session. */
  boundPartitions: Map<string, { partition: string; session: BrowserProxySessionLike }>;
  bindPromises: Map<string, Promise<boolean>>;
  mux: TunnelMuxClient | null;
  connectAttempt: ConnectAttempt | null;
  socksPromise: Promise<number> | null;
  activeSockets: Set<Socket>;
  disposed: boolean;
}

function isLoopbackRemoteAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::ffff:127.0.0.1";
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isExpectedResolvedProxy(resolved: string, socksPort: number): boolean {
  const normalized = resolved.trim().toUpperCase();
  const expected = `SOCKS5 127.0.0.1:${socksPort}`;
  return normalized.includes(expected);
}

export function createBrowserProxyManager(deps: BrowserProxyManagerDeps): BrowserProxyManager {
  const verifySocketOwner =
    deps.verifySocketOwner ?? createOsSocketOwnerVerifier({ log: deps.log });
  const openTunnelWire =
    deps.openTunnelWire ??
    (async (input) => {
      const { openTunnelWireConnection } = await import("./tunnel-transport.js");
      return openTunnelWireConnection({ target: input.target, ticket: input.ticket });
    });

  const entriesByServerId = new Map<string, HostProxyEntry>();
  const allowedPartitions = new Set<string>();
  const knownPartitions = new Set<string>();
  const proxiedSessions = new WeakSet<object>();
  const profileReleaseGeneration = new Map<string, number>();

  function snapshotOf(entry: HostProxyEntry): BrowserProxyStatusSnapshot {
    return {
      serverId: entry.serverId,
      profilePartitions: Object.fromEntries(
        Array.from(entry.boundPartitions, ([slug, bound]) => [slug, bound.partition]),
      ),
      status: entry.status,
      error: entry.error,
      // Only expose socksPort once a Chromium session proxy has been configured and
      // verified via resolveProxy so renderers never mount an unverified partition.
      socksPort: hasBoundSession(entry) ? entry.socksPort : null,
    };
  }

  function hasBoundSession(entry: HostProxyEntry): boolean {
    return entry.boundPartitions.size > 0;
  }

  function publishReadyIfUsable(entry: HostProxyEntry): void {
    if (!entry.disposed && hasBoundSession(entry) && entry.mux && !entry.mux.isClosed()) {
      setEntryStatus(entry, "ready", null);
    }
  }

  function setEntryStatus(
    entry: HostProxyEntry,
    status: BrowserProxyStatus,
    error: string | null = null,
  ): void {
    if (entry.status === status && entry.error === error) {
      return;
    }
    entry.status = status;
    entry.error = error;
    deps.onStatusChange?.(snapshotOf(entry));
  }

  async function startSocksServer(entry: HostProxyEntry): Promise<number> {
    const server = net.createServer((socket) => {
      void handleAcceptedSocksSocket(entry, socket);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === "string" || address.port <= 0) {
      server.close();
      throw new Error("Failed to bind local loopback SOCKS5 port");
    }
    if (entry.disposed) {
      server.close();
      throw new Error("Host browser proxy was disposed");
    }

    entry.socksServer = server;
    entry.socksPort = address.port;
    server.on("error", (error) => {
      deps.log?.warn("[browser-proxy] socks5 server error", {
        serverId: entry.serverId,
        error: formatError(error),
      });
    });

    return address.port;
  }

  async function ensureSocksServer(entry: HostProxyEntry): Promise<number> {
    if (entry.disposed) {
      throw new Error("Host browser proxy was disposed");
    }
    if (entry.socksServer && entry.socksPort !== null) {
      return entry.socksPort;
    }
    if (entry.socksPromise) {
      return await entry.socksPromise;
    }

    const socksTask = startSocksServer(entry);
    entry.socksPromise = socksTask;
    const settled = () => {
      if (entry.socksPromise === socksTask) {
        entry.socksPromise = null;
      }
    };
    socksTask.then(settled, settled);
    return await socksTask;
  }

  async function bindSession(
    entry: HostProxyEntry,
    profileSlug: string,
    partition: string,
    socksPort: number,
    releaseGeneration: number,
  ): Promise<boolean> {
    if ((profileReleaseGeneration.get(profileSlug) ?? 0) !== releaseGeneration) {
      return false;
    }
    if (entry.boundPartitions.has(profileSlug)) {
      return true;
    }
    let bindTask = entry.bindPromises.get(profileSlug);
    if (!bindTask) {
      bindTask = (async () => {
        const session = await configureSession(partition, socksPort);
        if (entry.disposed) {
          throw new Error("Host browser proxy was disposed");
        }
        if ((profileReleaseGeneration.get(profileSlug) ?? 0) !== releaseGeneration) {
          if (!entry.bindPromises.has(profileSlug) && !entry.boundPartitions.has(profileSlug)) {
            knownPartitions.delete(partition);
          }
          return false;
        }
        entry.boundPartitions.set(profileSlug, { partition, session });
        allowedPartitions.add(partition);
        knownPartitions.add(partition);
        proxiedSessions.add(session);
        deps.onStatusChange?.(snapshotOf(entry));
        return true;
      })();
      entry.bindPromises.set(profileSlug, bindTask);
      const settled = () => {
        if (entry.bindPromises.get(profileSlug) === bindTask) {
          entry.bindPromises.delete(profileSlug);
        }
      };
      bindTask.then(settled, settled);
    }
    return await bindTask;
  }

  async function configureSession(
    partition: string,
    socksPort: number,
  ): Promise<BrowserProxySessionLike> {
    knownPartitions.add(partition);
    const hostSession = deps.getSessionForPartition(partition);
    await hostSession.setProxy({
      mode: "fixed_servers",
      proxyRules: `socks5://127.0.0.1:${socksPort}`,
      proxyBypassRules: "<-loopback>",
    });
    await hostSession.closeAllConnections();

    // Verify that both hostname loopback and IP loopback actually resolve to our SOCKS5 proxy.
    const [resolvedLocalhost, resolvedLoopbackIp] = await Promise.all([
      hostSession.resolveProxy("http://localhost:80/"),
      hostSession.resolveProxy("http://127.0.0.1:80/"),
    ]);

    if (
      !isExpectedResolvedProxy(resolvedLocalhost, socksPort) ||
      !isExpectedResolvedProxy(resolvedLoopbackIp, socksPort)
    ) {
      throw new Error(
        `Session resolveProxy verification failed (localhost="${resolvedLocalhost}", 127.0.0.1="${resolvedLoopbackIp}")`,
      );
    }
    return hostSession;
  }

  /** The host route: its fixed SOCKS5 port and a connected tunnel, shared by every profile. */
  async function ensureRoute(entry: HostProxyEntry): Promise<number> {
    const socksPort = await ensureSocksServer(entry);
    await ensureTunnelConnected(entry);
    return socksPort;
  }

  /** Drops the current tunnel and supersedes any dial in flight. */
  function invalidateTunnel(entry: HostProxyEntry): void {
    const inFlight = entry.connectAttempt;
    entry.connectAttempt = null;
    inFlight?.supersede();
    entry.mux?.close();
    entry.mux = null;
  }

  async function dialTunnel(
    entry: HostProxyEntry,
    isCurrent: () => boolean,
  ): Promise<TunnelMuxClient> {
    if (entry.disposed || !isCurrent()) {
      throw new Error("Host browser proxy dial was superseded");
    }
    const target = entry.target;
    const ticket = await deps.requestTicket(entry.serverId);
    if (entry.disposed || !isCurrent()) {
      throw new Error("Host browser proxy dial was superseded");
    }
    const wire = await openTunnelWire({
      target,
      ticket,
    });
    if (entry.disposed || !isCurrent()) {
      wire.close();
      throw new Error("Host browser proxy dial was superseded");
    }

    const mux = new TunnelMuxClient(wire);
    entry.mux = mux;
    mux.onClose(() => {
      if (entry.mux === mux) {
        entry.mux = null;
        if (!entry.disposed && hasBoundSession(entry)) {
          setEntryStatus(entry, "reconnecting", null);
        }
      }
    });

    publishReadyIfUsable(entry);
    return mux;
  }

  function startConnectAttempt(entry: HostProxyEntry): ConnectAttempt {
    const nextStatus: BrowserProxyStatus =
      hasBoundSession(entry) || entry.status === "ready" || entry.status === "reconnecting"
        ? "reconnecting"
        : "connecting";
    setEntryStatus(entry, nextStatus, null);

    let triggerSupersede: (() => void) | null = null;
    const supersededSignal = new Promise<never>((_resolve, reject) => {
      triggerSupersede = () => reject(new Error("Host browser proxy dial was superseded"));
    });
    supersededSignal.catch(() => {});

    const attempt: ConnectAttempt = {
      superseded: false,
      supersede: () => {
        if (attempt.superseded) return;
        attempt.superseded = true;
        triggerSupersede?.();
      },
      promise: Promise.race([
        Promise.resolve()
          .then(() => dialTunnel(entry, () => !attempt.superseded))
          .catch((error) => {
            if (!entry.disposed && !attempt.superseded) {
              setEntryStatus(entry, "error", formatError(error));
            }
            throw error;
          }),
        supersededSignal,
      ]),
    };

    const settled = () => {
      if (entry.connectAttempt === attempt) {
        entry.connectAttempt = null;
      }
    };
    attempt.promise.then(settled, settled);
    entry.connectAttempt = attempt;
    return attempt;
  }

  async function ensureTunnelConnected(entry: HostProxyEntry): Promise<TunnelMuxClient> {
    if (entry.disposed) {
      throw new Error("Host browser proxy was disposed");
    }
    if (entry.mux && !entry.mux.isClosed()) {
      return entry.mux;
    }

    const attempt = entry.connectAttempt ?? startConnectAttempt(entry);
    try {
      return await attempt.promise;
    } catch (error) {
      if (entry.disposed) {
        throw new Error("Host browser proxy was disposed", { cause: error });
      }
      if (attempt.superseded) {
        return await ensureTunnelConnected(entry);
      }
      throw error;
    }
  }

  async function handleAcceptedSocksSocket(entry: HostProxyEntry, socket: Socket): Promise<void> {
    socket.pause();
    entry.activeSockets.add(socket);
    socket.once("close", () => {
      entry.activeSockets.delete(socket);
    });
    socket.on("error", () => {
      // Handled by stream/close cleanup.
    });

    if (entry.disposed || entry.socksPort === null) {
      socket.destroy();
      return;
    }

    const clientPort = socket.remotePort;
    if (!isLoopbackRemoteAddress(socket.remoteAddress) || !clientPort) {
      socket.destroy();
      return;
    }

    let ownerAllowed = false;
    try {
      ownerAllowed = await verifySocketOwner({
        clientPort,
        serverPort: entry.socksPort,
      });
    } catch {
      ownerAllowed = false;
    }

    if (!ownerAllowed || socket.destroyed || entry.disposed) {
      deps.log?.warn("[browser-proxy] rejected unauthorized local SOCKS5 connection", {
        serverId: entry.serverId,
        remoteAddress: socket.remoteAddress,
        clientPort,
      });
      socket.destroy();
      return;
    }

    socket.resume();

    let request: { host: string; port: number; leftover: Buffer };
    try {
      request = await performSocks5Handshake(socket);
    } catch (error) {
      if (!(error instanceof Socks5Error) || error.replyCode === null) {
        socket.destroy();
      } else {
        socket.end();
      }
      return;
    }

    let mux: TunnelMuxClient;
    try {
      mux = await ensureTunnelConnected(entry);
    } catch {
      writeSocks5Reply(socket, Socks5ReplyCode.NetworkUnreachable);
      socket.end();
      return;
    }

    const result = await mux.openStream({
      host: request.host,
      port: request.port,
      socket,
      initialData: request.leftover,
      onOpened: () => {
        writeSocks5Reply(socket, Socks5ReplyCode.Succeeded);
      },
    });

    if (!result.ok) {
      writeSocks5Reply(socket, socks5ReplyForTunnelCloseReason(result.reason));
      socket.end();
    }
  }

  function getOrCreateEntry(serverId: string, target: HostTransportSpec): HostProxyEntry {
    const existing = entriesByServerId.get(serverId);
    if (existing && !existing.disposed) {
      if (!targetsEqual(existing.target, target)) {
        existing.target = target;
        // Close existing tunnel and supersede any in-flight dial so the next connect
        // uses the updated target while keeping the fixed local SOCKS5 port intact.
        invalidateTunnel(existing);
      }
      return existing;
    }

    const entry: HostProxyEntry = {
      serverId,
      target,
      status: "idle",
      error: null,
      socksServer: null,
      socksPort: null,
      boundPartitions: new Map(),
      bindPromises: new Map(),
      mux: null,
      connectAttempt: null,
      socksPromise: null,
      activeSockets: new Set(),
      disposed: false,
    };
    entriesByServerId.set(serverId, entry);
    return entry;
  }

  async function ensureHostProxy(input: EnsureHostProxyInput): Promise<BrowserProxyStatusSnapshot> {
    const serverId = input.serverId.trim();
    if (!serverId) {
      throw new Error("Host serverId is required");
    }
    const profileSlug = input.profileSlug ?? DEFAULT_BROWSER_PROFILE_SLUG;
    const releaseGeneration = profileReleaseGeneration.get(profileSlug) ?? 0;
    const partition = getBrowserPartition({ kind: "host", serverId }, profileSlug);

    const entry = getOrCreateEntry(serverId, input.target);
    if (input.forceReconnect) {
      invalidateTunnel(entry);
    }

    try {
      if (entry.status !== "ready") {
        setEntryStatus(entry, hasBoundSession(entry) ? "reconnecting" : "connecting", null);
      }
      const socksPort = await ensureRoute(entry);
      if ((profileReleaseGeneration.get(profileSlug) ?? 0) !== releaseGeneration) {
        return snapshotOf(entry);
      }
      const bound = await bindSession(entry, profileSlug, partition, socksPort, releaseGeneration);
      if (bound) {
        await ensureTunnelConnected(entry);
        publishReadyIfUsable(entry);
      }
    } catch (error) {
      if (!entry.disposed) {
        setEntryStatus(entry, "error", formatError(error));
      }
    }
    return snapshotOf(entry);
  }

  function updateHostProxyTarget(input: { serverId: string; target: HostTransportSpec }): void {
    const entry = entriesByServerId.get(input.serverId.trim());
    if (!entry || entry.disposed) return;
    if (!targetsEqual(entry.target, input.target)) {
      entry.target = input.target;
      invalidateTunnel(entry);
      if (hasBoundSession(entry)) {
        setEntryStatus(entry, "reconnecting", null);
      }
    }
  }

  function getHostProxyStatus(serverId: string): BrowserProxyStatusSnapshot | null {
    const entry = entriesByServerId.get(serverId.trim());
    return entry && !entry.disposed ? snapshotOf(entry) : null;
  }

  function isAllowedHostPartition(partition: string): boolean {
    return parseBrowserPartition(partition)?.route === "host" && allowedPartitions.has(partition);
  }

  function isProxiedSession(session: object): boolean {
    return proxiedSessions.has(session);
  }

  function listKnownPartitions(): string[] {
    return [...knownPartitions];
  }

  function releaseProfile(profileSlug: string): void {
    const normalized = profileSlug.trim();
    if (!normalized || normalized === DEFAULT_BROWSER_PROFILE_SLUG) {
      return;
    }
    profileReleaseGeneration.set(normalized, (profileReleaseGeneration.get(normalized) ?? 0) + 1);

    for (const partition of knownPartitions) {
      const parsed = parseBrowserPartition(partition);
      if (parsed?.route === "host" && parsed.profileSlug === normalized) {
        knownPartitions.delete(partition);
        allowedPartitions.delete(partition);
      }
    }

    for (const entry of entriesByServerId.values()) {
      if (entry.disposed) continue;
      entry.bindPromises.delete(normalized);
      const bound = entry.boundPartitions.get(normalized);
      if (!bound) continue;
      entry.boundPartitions.delete(normalized);
      allowedPartitions.delete(bound.partition);
      knownPartitions.delete(bound.partition);
      proxiedSessions.delete(bound.session);
      deps.onStatusChange?.(snapshotOf(entry));
    }
  }

  async function disposeEntry(entry: HostProxyEntry): Promise<void> {
    if (entry.disposed) return;
    entry.disposed = true;
    entriesByServerId.delete(entry.serverId);
    for (const { partition, session } of entry.boundPartitions.values()) {
      allowedPartitions.delete(partition);
      proxiedSessions.delete(session);
    }
    entry.boundPartitions.clear();
    entry.bindPromises.clear();

    invalidateTunnel(entry);

    for (const socket of entry.activeSockets) {
      socket.destroy();
    }
    entry.activeSockets.clear();

    const server = entry.socksServer;
    entry.socksServer = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  async function releaseHostProxy(serverId: string): Promise<void> {
    const entry = entriesByServerId.get(serverId.trim());
    if (!entry) return;
    await disposeEntry(entry);
  }

  async function disposeAll(): Promise<void> {
    const entries = [...entriesByServerId.values()];
    await Promise.all(entries.map((entry) => disposeEntry(entry)));
    verifySocketOwner.dispose?.();
  }

  return {
    ensureHostProxy,
    updateHostProxyTarget,
    getHostProxyStatus,
    isAllowedHostPartition,
    isProxiedSession,
    listKnownPartitions,
    releaseProfile,
    releaseHostProxy,
    disposeAll,
  };
}
