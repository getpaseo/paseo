import type {
  WorkspacePortForwardRequest,
  WorkspacePortForwardResponse,
  WorkspacePortForwardScope,
  WorkspacePortForwardEndpoint,
} from "@getpaseo/protocol/workspace-port-forward";
import net, { type AddressInfo, type Server, type Socket } from "node:net";
import type {
  TunnelMuxClient,
  LocalForward,
  SocketOwnerVerifier,
} from "@getpaseo/client/internal/node-network-tunnel";
import {
  DEFAULT_BROWSER_PROFILE_SLUG,
  getBrowserPartition,
  parseBrowserPartition,
} from "../../browser-partition.js";
import {
  performSocks5Handshake,
  Socks5Error,
  Socks5ReplyCode,
  socks5ReplyForTunnelCloseReason,
  writeSocks5Reply,
} from "./socks5.js";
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
  workspacePortForward(
    owner: number,
    request: WorkspacePortForwardRequest,
  ): Promise<WorkspacePortForwardResponse>;
  closeWorkspaceForwardsForOwner(owner: number): Promise<void>;
}

interface ForwardEntry extends WorkspacePortForwardScope, WorkspacePortForwardEndpoint {
  owner: number;
  listener: Promise<LocalForward>;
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
  connectPromise: Promise<TunnelMuxClient> | null;
  routePromise: Promise<number> | null;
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
  let socketOwnerVerifier: Promise<SocketOwnerVerifier> | undefined;
  function getSocketOwnerVerifier(): Promise<SocketOwnerVerifier> {
    socketOwnerVerifier ??= deps.verifySocketOwner
      ? Promise.resolve(deps.verifySocketOwner)
      : import("@getpaseo/client/internal/node-network-tunnel").then(
          ({ createOsSocketOwnerVerifier }) => createOsSocketOwnerVerifier(),
        );
    return socketOwnerVerifier;
  }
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
  const forwards = new Map<string, ForwardEntry>();

  async function releaseUnusedForwardHost(serverId: string): Promise<void> {
    const entry = entriesByServerId.get(serverId);
    if (!entry || entry.socksServer || entry.routePromise) return;
    if (![...forwards.values()].some((forward) => forward.serverId === serverId))
      await disposeEntry(entry);
  }

  async function closeForwards(predicate: (forward: ForwardEntry) => boolean): Promise<void> {
    const closing: Promise<void>[] = [];
    const hosts = new Set<string>();
    for (const [key, entry] of forwards) {
      if (!predicate(entry)) continue;
      forwards.delete(key);
      hosts.add(entry.serverId);
      closing.push(
        entry.listener.then(
          (listener) => listener.close(),
          () => {},
        ),
      );
    }
    await Promise.all(closing);
    await Promise.all([...hosts].map(releaseUnusedForwardHost));
  }

  async function workspacePortForward(
    owner: number,
    request: WorkspacePortForwardRequest,
  ): Promise<WorkspacePortForwardResponse> {
    const { serverId, workspaceId } = request;
    if (request.action === "prune") {
      const live = new Set(
        request.endpoints.map(({ terminalId, port }) => JSON.stringify([terminalId, port])),
      );
      await closeForwards(
        (forward) =>
          forward.owner === owner &&
          forward.serverId === serverId &&
          forward.workspaceId === workspaceId &&
          !live.has(JSON.stringify([forward.terminalId, forward.port])),
      );
      return null;
    }
    const { terminalId, port } = request;
    const key = JSON.stringify([owner, serverId, workspaceId, terminalId, port]);
    const existing = forwards.get(key);
    if (request.action === "get") return existing ? (await existing.listener).port : null;
    if (request.action === "stop") {
      if (existing) await closeForwards((forward) => forward === existing);
      return null;
    }
    if (existing) return (await existing.listener).port;
    if (forwards.size >= 32) throw new Error("Too many local forwards. Stop one to continue.");
    const host = getOrCreateEntry(serverId, request.target);
    // Starting the forward is an explicit opt-in, independent of any tab's routing preference.
    const listener = ensureTunnelConnected(host).then(async (mux) => {
      const { startLocalForward } = await import("@getpaseo/client/internal/node-network-tunnel");
      return startLocalForward({
        remotePort: port,
        verifyOwner: await getSocketOwnerVerifier(),
        mux,
      });
    });
    const entry = { owner, serverId, workspaceId, terminalId, port, listener };
    forwards.set(key, entry);
    try {
      const bound = await listener;
      if (forwards.get(key) !== entry) throw new Error("The local forward was closed.");
      return bound.port;
    } catch (error) {
      if (forwards.get(key) === entry) {
        forwards.delete(key);
        await releaseUnusedForwardHost(serverId);
      }
      throw error;
    }
  }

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

  async function ensureSocksServer(entry: HostProxyEntry): Promise<number> {
    if (entry.socksServer && entry.socksPort !== null) {
      return entry.socksPort;
    }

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

    if (entry.disposed) {
      server.close();
      throw new Error("Host browser proxy was disposed");
    }

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === "string" || address.port <= 0) {
      server.close();
      throw new Error("Failed to bind local loopback SOCKS5 port");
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
    if (!entry.routePromise) {
      const routeTask = (async () => {
        const socksPort = await ensureSocksServer(entry);
        await ensureTunnelConnected(entry);
        return socksPort;
      })();
      entry.routePromise = routeTask;
      const settled = () => {
        if (entry.routePromise === routeTask) {
          entry.routePromise = null;
        }
      };
      routeTask.then(settled, settled);
    }
    return await entry.routePromise;
  }

  async function ensureTunnelConnected(entry: HostProxyEntry): Promise<TunnelMuxClient> {
    if (entry.disposed) {
      throw new Error("Host browser proxy was disposed");
    }
    if (entry.mux && !entry.mux.isClosed()) {
      return entry.mux;
    }
    if (entry.connectPromise) {
      return await entry.connectPromise;
    }

    const nextStatus: BrowserProxyStatus =
      hasBoundSession(entry) || entry.status === "ready" || entry.status === "reconnecting"
        ? "reconnecting"
        : "connecting";
    setEntryStatus(entry, nextStatus, null);

    const connectTask = (async () => {
      const [{ TunnelMuxClient }, ticket] = await Promise.all([
        import("@getpaseo/client/internal/node-network-tunnel"),
        deps.requestTicket(entry.serverId),
      ]);
      if (entry.disposed) {
        throw new Error("Host browser proxy was disposed");
      }
      const wire = await openTunnelWire({
        target: entry.target,
        ticket,
      });
      if (entry.disposed) {
        wire.close();
        throw new Error("Host browser proxy was disposed");
      }

      const mux = new TunnelMuxClient(wire);
      entry.mux = mux;
      mux.onClose(() => {
        if (entry.mux === mux) {
          void closeForwards((forward) => forward.serverId === entry.serverId);
          entry.mux = null;
          if (!entry.disposed && hasBoundSession(entry)) {
            setEntryStatus(entry, "reconnecting", null);
          }
        }
      });

      if (hasBoundSession(entry)) {
        setEntryStatus(entry, "ready", null);
      }
      return mux;
    })();

    entry.connectPromise = connectTask;
    try {
      return await connectTask;
    } catch (error) {
      if (!entry.disposed) {
        setEntryStatus(entry, "error", formatError(error));
      }
      throw error;
    } finally {
      if (entry.connectPromise === connectTask) {
        entry.connectPromise = null;
      }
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
      const verifySocketOwner = await getSocketOwnerVerifier();
      if (socket.destroyed || entry.disposed) return;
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
        // Close existing tunnel so the next connect uses the updated target
        // while keeping the fixed local SOCKS5 port intact!
        existing.mux?.close();
        existing.mux = null;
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
      connectPromise: null,
      routePromise: null,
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
    if (input.forceReconnect && entry.mux) {
      entry.mux.close();
      entry.mux = null;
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
        setEntryStatus(entry, "ready", null);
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
      entry.mux?.close();
      entry.mux = null;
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
    const closingForwards = closeForwards((forward) => forward.serverId === entry.serverId);

    entry.mux?.close();
    entry.mux = null;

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
    await closingForwards;
  }

  async function releaseHostProxy(serverId: string): Promise<void> {
    const entry = entriesByServerId.get(serverId.trim());
    if (!entry) return;
    await disposeEntry(entry);
  }

  async function disposeAll(): Promise<void> {
    const entries = [...entriesByServerId.values()];
    await Promise.all(entries.map((entry) => disposeEntry(entry)));
    const verifier = await socketOwnerVerifier?.catch(() => undefined);
    (verifier ?? deps.verifySocketOwner)?.dispose?.();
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
    workspacePortForward,
    closeWorkspaceForwardsForOwner: (owner) => closeForwards((forward) => forward.owner === owner),
  };
}
