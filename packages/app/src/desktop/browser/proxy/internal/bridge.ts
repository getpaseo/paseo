import { getIsElectron } from "@/constants/platform";
import { DEFAULT_BROWSER_PROFILE_SLUG } from "@/desktop/browser/profiles";
import {
  getDesktopHost,
  type DesktopBrowserProxyStatusSnapshot,
  type DesktopBrowserProxyTicketRequestEvent,
} from "@/desktop/host";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  classifyHostBrowserRouting,
  routedOriginServerId,
  shouldOpenUrlInProxiedWorkspaceBrowser,
  toBrowserRoutingHost,
  type BrowserRoutingHost,
  type ClassifyHostBrowserRoutingInput,
  type HostBrowserRouting,
} from "./classify";

type SupportedTarget = Extract<HostBrowserRouting, { support: "supported" }>["target"];

const statusByServerId = new Map<string, DesktopBrowserProxyStatusSnapshot>();
const statusListenersByServerId = new Map<string, Set<() => void>>();
const trackedHostIds = new Set<string>();
const lastTunnelPathStatus = new Map<string, string>();
const lastSentTargetKey = new Map<string, string>();
const routingSnapshots = new Map<string, { key: string; routing: HostBrowserRouting }>();
let bridgeInstalled = false;

function notifyStatusListeners(serverId: string): void {
  const listeners = statusListenersByServerId.get(serverId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function hasSameProfilePartitions(a: Record<string, string>, b: Record<string, string>): boolean {
  const slugs = Object.keys(a);
  return slugs.length === Object.keys(b).length && slugs.every((slug) => a[slug] === b[slug]);
}

function setCachedStatus(snapshot: DesktopBrowserProxyStatusSnapshot): void {
  const existing = statusByServerId.get(snapshot.serverId);
  if (
    existing &&
    existing.status === snapshot.status &&
    existing.error === snapshot.error &&
    hasSameProfilePartitions(existing.profilePartitions, snapshot.profilePartitions) &&
    existing.socksPort === snapshot.socksPort
  ) {
    return;
  }
  statusByServerId.set(snapshot.serverId, snapshot);
  notifyStatusListeners(snapshot.serverId);
}

function isStatusSnapshot(value: unknown): value is DesktopBrowserProxyStatusSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const profilePartitions = record.profilePartitions;
  return (
    typeof record.serverId === "string" &&
    typeof profilePartitions === "object" &&
    profilePartitions !== null &&
    Object.values(profilePartitions).every((partition) => typeof partition === "string") &&
    typeof record.status === "string"
  );
}

function isTicketRequestEvent(value: unknown): value is DesktopBrowserProxyTicketRequestEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.requestId === "string" && typeof record.serverId === "string";
}

async function handleTicketRequest(event: DesktopBrowserProxyTicketRequestEvent): Promise<void> {
  const deliver = getDesktopHost()?.browser?.deliverProxyTicket;
  if (typeof deliver !== "function") return;

  const snapshot = getHostRuntimeStore().getSnapshot(event.serverId);
  const client = snapshot?.client ?? null;
  if (!client || snapshot?.connectionStatus !== "online") {
    await deliver({
      requestId: event.requestId,
      error: i18n.t("workspace.terminal.hostDisconnected"),
    }).catch(() => {});
    return;
  }

  try {
    const result = await client.createNetworkTunnelTicket();
    await deliver({ requestId: event.requestId, ticket: result.ticket });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await deliver({ requestId: event.requestId, error: message }).catch(() => {});
  }
}

export function installBrowserProxyRendererBridge(): void {
  if (bridgeInstalled || !getIsElectron()) {
    return;
  }
  const desktop = getDesktopHost();
  if (!desktop?.events?.on || !desktop.browser?.ensureHostProxy) {
    return;
  }
  bridgeInstalled = true;

  void desktop.events.on("browser-proxy-ticket-request", (payload) => {
    if (isTicketRequestEvent(payload)) {
      void handleTicketRequest(payload);
    }
  });

  void desktop.events.on("browser-proxy-status", (payload) => {
    if (isStatusSnapshot(payload)) {
      setCachedStatus(payload);
    }
  });

  const store = getHostRuntimeStore();
  const reconcileTrackedHosts = () => {
    const currentHosts = new Set(store.getHosts().map((host) => host.serverId));
    for (const serverId of trackedHostIds) {
      if (!currentHosts.has(serverId)) {
        trackedHostIds.delete(serverId);
        lastTunnelPathStatus.delete(serverId);
        lastSentTargetKey.delete(serverId);
        routingSnapshots.delete(serverId);
        statusByServerId.delete(serverId);
        notifyStatusListeners(serverId);
        void desktop.browser?.releaseHostProxy?.(serverId).catch(() => {});
        continue;
      }
      const nextPathStatus = readTunnelPathStatus(serverId);
      const prevPathStatus = lastTunnelPathStatus.get(serverId);
      lastTunnelPathStatus.set(serverId, nextPathStatus);

      const routing = readHostBrowserRouting(serverId);
      if (routing.kind !== "remote" || routing.support !== "supported") continue;
      if (prevPathStatus !== undefined && prevPathStatus !== "online") {
        // The tunnel path (the host, and its origin when routed) just recovered after a
        // drop; replace any half-open tunnel while keeping the fixed local SOCKS5 port
        // and mounted webview intact.
        void ensureHostBrowserProxy({
          serverId,
          target: routing.target,
          forceReconnect: true,
        }).catch(() => {});
        continue;
      }
      const targetKey = JSON.stringify(routing.target);
      if (lastSentTargetKey.get(serverId) === targetKey) continue;
      lastSentTargetKey.set(serverId, targetKey);
      void desktop.browser
        ?.updateHostProxyTarget?.({ serverId, target: routing.target })
        .catch(() => {});
    }
  };
  subscribeRoutingInputs(() => trackedHostIds, reconcileTrackedHosts);
}

/** Calls `listener` when the routing input of any host in `serverIds()` may have changed. */
function subscribeRoutingInputs(
  serverIds: () => Iterable<string>,
  listener: () => void,
): () => void {
  const store = getHostRuntimeStore();
  const routingHostIds = (serverId: string) => {
    const originServerId = routedOriginServerId(
      store.getSnapshot(serverId)?.activeConnection ?? null,
    );
    return originServerId ? [serverId, originServerId] : [serverId];
  };
  const unsubscribes = [
    // Status and active connection of every host, including origins.
    store.subscribeAll(listener),
    // Saved connections and passwords.
    store.subscribeHostList(listener),
    // server_info features gate the tunnel.
    useSessionStore.subscribe((state, previous) => {
      for (const serverId of serverIds()) {
        for (const id of routingHostIds(serverId)) {
          if (state.sessions[id]?.serverInfo !== previous.sessions[id]?.serverInfo) {
            listener();
            return;
          }
        }
      }
    }),
  ];
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

function readBrowserRoutingHost(serverId: string): BrowserRoutingHost {
  const runtimeStore = getHostRuntimeStore();
  return toBrowserRoutingHost({
    serverId,
    profile: runtimeStore.getHosts().find((entry) => entry.serverId === serverId) ?? null,
    snapshot: runtimeStore.getSnapshot(serverId),
    serverInfo: useSessionStore.getState().sessions[serverId]?.serverInfo ?? null,
  });
}

/** A host and, when it is routed, the origin host its tunnel runs through. */
function readBrowserRoutingInput(serverId: string): ClassifyHostBrowserRoutingInput {
  const host = readBrowserRoutingHost(serverId);
  const originServerId = routedOriginServerId(host.activeConnection);
  return { ...host, origin: originServerId ? readBrowserRoutingHost(originServerId) : null };
}

export function readHostBrowserRouting(serverId: string): HostBrowserRouting {
  return classifyHostBrowserRouting(readBrowserRoutingInput(serverId));
}

/** {@link readHostBrowserRouting}, keeping its identity while the routing is unchanged. */
export function getHostBrowserRoutingSnapshot(serverId: string): HostBrowserRouting {
  const routing = readHostBrowserRouting(serverId);
  const key = JSON.stringify(routing);
  const cached = routingSnapshots.get(serverId);
  if (cached?.key === key) return cached.routing;
  routingSnapshots.set(serverId, { key, routing });
  return routing;
}

export function subscribeHostBrowserRouting(serverId: string, listener: () => void): () => void {
  return subscribeRoutingInputs(() => [serverId], listener);
}

/** "online" when the host, and its origin when routed, are both online. */
function readTunnelPathStatus(serverId: string): string {
  const { connectionStatus: status, origin } = readBrowserRoutingInput(serverId);
  const originStatus = origin?.connectionStatus ?? "online";
  return status === "online" && originStatus === "online" ? "online" : `${status}/${originStatus}`;
}

export function shouldRouteWorkspaceUrlToProxiedBrowser(input: {
  serverId: string;
  url: string;
}): boolean {
  if (!getIsElectron()) {
    return false;
  }
  const routing = readHostBrowserRouting(input.serverId);
  return shouldOpenUrlInProxiedWorkspaceBrowser({
    isElectron: true,
    url: input.url,
    routing,
  });
}

export function getCachedBrowserProxyStatus(
  serverId: string,
): DesktopBrowserProxyStatusSnapshot | null {
  return statusByServerId.get(serverId) ?? null;
}

export function subscribeBrowserProxyStatus(serverId: string, listener: () => void): () => void {
  let listeners = statusListenersByServerId.get(serverId);
  if (!listeners) {
    listeners = new Set();
    statusListenersByServerId.set(serverId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      statusListenersByServerId.delete(serverId);
    }
  };
}

export async function ensureHostBrowserProxy(input: {
  serverId: string;
  target: SupportedTarget;
  profileSlug?: string;
  forceReconnect?: boolean;
}): Promise<DesktopBrowserProxyStatusSnapshot | null> {
  installBrowserProxyRendererBridge();
  const ensureHostProxy = getDesktopHost()?.browser?.ensureHostProxy;
  if (typeof ensureHostProxy !== "function") {
    return null;
  }
  trackedHostIds.add(input.serverId);
  lastTunnelPathStatus.set(input.serverId, readTunnelPathStatus(input.serverId));
  lastSentTargetKey.set(input.serverId, JSON.stringify(input.target));
  const snapshot = await ensureHostProxy(input);
  setCachedStatus(snapshot);
  return snapshot;
}

export type PrepareHostBrowserPartitionResult =
  | { ok: true; partition: string; isRemoteHost: boolean }
  | {
      ok: false;
      reason: "daemon_update_required" | "host_offline" | "host_connecting" | "proxy_error";
      message: string;
    };

export async function prepareHostBrowserPartition(
  serverId: string,
  options?: { forceReconnect?: boolean; profileSlug?: string },
): Promise<PrepareHostBrowserPartitionResult> {
  const desktop = getDesktopHost();
  const localPartition = desktop?.browser?.profilePartition;
  if (!localPartition) {
    return {
      ok: false,
      reason: "proxy_error",
      message: "Electron browser profile bridge is unavailable",
    };
  }

  const routing = readHostBrowserRouting(serverId);
  if (routing.kind === "local") {
    return { ok: true, partition: localPartition, isRemoteHost: false };
  }

  if (routing.support === "daemon_update_required") {
    return {
      ok: false,
      reason: "daemon_update_required",
      message: "Update this host daemon to browse through the host proxy.",
    };
  }
  if (routing.support === "host_connecting") {
    return {
      ok: false,
      reason: "host_connecting",
      message: "Host is still connecting.",
    };
  }
  if (routing.support === "host_offline") {
    return {
      ok: false,
      reason: "host_offline",
      message: "Host is offline.",
    };
  }

  const profileSlug = options?.profileSlug ?? DEFAULT_BROWSER_PROFILE_SLUG;
  try {
    const status = await ensureHostBrowserProxy({
      serverId,
      target: routing.target,
      profileSlug,
      forceReconnect: options?.forceReconnect,
    });
    if (!status) {
      return {
        ok: false,
        reason: "proxy_error",
        message: "Browser proxy bridge is unavailable in this desktop build.",
      };
    }
    const partition = status.profilePartitions[profileSlug];
    if (status.status !== "ready" || !partition) {
      return {
        ok: false,
        reason: "proxy_error",
        message: status.error ?? "Unable to connect browser proxy.",
      };
    }
    return { ok: true, partition, isRemoteHost: true };
  } catch (error) {
    return {
      ok: false,
      reason: "proxy_error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
