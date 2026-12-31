import type { AudioEngine } from "@/audio";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { hostSupportsFeature } from "@/runtime/host-features";
import { isHostRuntimeConnected, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { DaemonServerInfo } from "@/stores/session-store";
import { syncPluginCatalog, type PluginCatalogCache } from "./catalog-sync-model";
import type { PluginExecutionApprovals } from "./execution-approval/store";
import type { PluginRegistry } from "./registry";
import { createHostServerChannel, type ServerChannel } from "./server-channel";

export interface PluginCatalogSyncDeps {
  hosts: {
    getHosts(): readonly { serverId: string }[];
    subscribeHostList(listener: () => void): () => void;
    subscribeAll(listener: () => void): () => void;
    getClient(serverId: string): DaemonClient | null;
    getSnapshot(serverId: string): HostRuntimeSnapshot | null;
  };
  features: {
    get(serverId: string): DaemonServerInfo | null;
    subscribe(listener: () => void): () => void;
  };
  audio: Pick<AudioEngine, "play">;
  registry: Pick<
    PluginRegistry,
    "installCatalog" | "getSnapshot" | "removeHost" | "setCatalogStatus"
  > &
    Partial<Pick<PluginRegistry, "getCatalogStatus" | "isCompatible" | "pruneDisallowed">>;
  approvals?: Pick<
    PluginExecutionApprovals,
    "load" | "reconcileHostPlugins" | "clearHostPending" | "subscribe"
  > &
    Partial<Pick<PluginExecutionApprovals, "getDecidedPluginIds" | "pruneHostPlugins">>;
  /** Last verified catalog per host, restored while the host is unreachable. */
  catalogCache?(serverId: string): PluginCatalogCache;
  onCatalogChanged(serverId: string): void;
}

interface HostSyncInput {
  client: DaemonClient | null;
  connected: boolean;
  supported: boolean | null;
  supportsProviderSnapshots: boolean;
  pluginManagementSupported: boolean;
}

interface ActiveHostSync {
  input: HostSyncInput;
  stop: () => void;
}

interface HostEntry {
  channel: ServerChannel;
  sync: ActiveHostSync | null;
  catalogCache: PluginCatalogCache | undefined;
  unsupported: boolean;
}

const activeSyncsByRegistry = new WeakMap<PluginCatalogSyncDeps["registry"], () => void>();

function sameHostSyncInput(left: HostSyncInput, right: HostSyncInput): boolean {
  return (
    left.client === right.client &&
    left.connected === right.connected &&
    left.supported === right.supported &&
    left.supportsProviderSnapshots === right.supportsProviderSnapshots &&
    left.pluginManagementSupported === right.pluginManagementSupported
  );
}

/**
 * Owns plugin catalog sync and host teardown lifetimes outside React so route transitions,
 * root tree remounts, and transient DaemonClient failovers/swaps never dispose active plugins.
 */
export function startPluginCatalogSync(deps: PluginCatalogSyncDeps): () => void {
  const existingStop = activeSyncsByRegistry.get(deps.registry);
  if (existingStop) {
    return existingStop;
  }

  let stopped = false;
  const hostEntries = new Map<string, HostEntry>();
  const lastServerInfoByHost = new Map<string, DaemonServerInfo | null>();

  function getOrCreateHostEntry(serverId: string): HostEntry {
    let entry = hostEntries.get(serverId);
    if (!entry) {
      entry = {
        channel: createHostServerChannel(deps.hosts, serverId),
        sync: null,
        catalogCache: deps.catalogCache?.(serverId),
        unsupported: false,
      };
      hostEntries.set(serverId, entry);
    }
    return entry;
  }

  function stopHostObservation(entry: HostEntry): void {
    if (entry.sync) {
      entry.sync.stop();
      entry.sync = null;
    }
  }

  function syncHost(serverId: string): void {
    if (stopped) return;
    const entry = getOrCreateHostEntry(serverId);
    const client = deps.hosts.getClient(serverId);
    const serverInfo = deps.features.get(serverId);
    lastServerInfoByHost.set(serverId, serverInfo);

    const supported = serverInfo ? hostSupportsFeature(serverInfo, "plugins") : null;
    if (supported === false) {
      if (!entry.unsupported) {
        entry.unsupported = true;
        stopHostObservation(entry);
        deps.approvals?.clearHostPending(serverId);
        deps.registry.removeHost(serverId);
        deps.registry.setCatalogStatus(serverId, "ready");
      }
      return;
    }
    entry.unsupported = false;

    // A missing client (cold start offline or failover) only pauses catalog observation. Never
    // call removeHost or clearHostPending, and keep the last installation and catalog status.
    const nextInput: HostSyncInput = {
      client,
      connected: client ? isHostRuntimeConnected(deps.hosts.getSnapshot(serverId)) : false,
      supported,
      supportsProviderSnapshots: hostSupportsFeature(serverInfo, "providersSnapshot"),
      pluginManagementSupported: hostSupportsFeature(serverInfo, "pluginManagement"),
    };

    if (entry.sync && sameHostSyncInput(entry.sync.input, nextInput)) {
      return;
    }

    stopHostObservation(entry);

    const stop = syncPluginCatalog({
      serverId,
      client: nextInput.client,
      channel: entry.channel,
      audio: deps.audio,
      connected: nextInput.connected,
      supported: nextInput.supported,
      supportsProviderSnapshots: nextInput.supportsProviderSnapshots,
      pluginManagementSupported: nextInput.pluginManagementSupported,
      registry: deps.registry,
      approvals: deps.approvals,
      catalogCache: entry.catalogCache,
      onCatalogChanged: () => deps.onCatalogChanged(serverId),
    });
    entry.sync = { input: nextInput, stop };
  }

  function reconcileHosts(): void {
    if (stopped) return;
    const hosts = deps.hosts.getHosts();
    const currentIds = new Set(hosts.map((host) => host.serverId));

    for (const [serverId, entry] of hostEntries) {
      if (currentIds.has(serverId)) continue;
      hostEntries.delete(serverId);
      lastServerInfoByHost.delete(serverId);
      stopHostObservation(entry);
      deps.approvals?.clearHostPending(serverId);
      deps.registry.removeHost(serverId);
    }

    for (const serverId of lastServerInfoByHost.keys()) {
      if (!currentIds.has(serverId)) {
        lastServerInfoByHost.delete(serverId);
      }
    }

    for (const serverId of currentIds) {
      syncHost(serverId);
    }
  }

  function reconcileFeatures(): void {
    if (stopped) return;
    for (const host of deps.hosts.getHosts()) {
      const serverId = host.serverId;
      const nextServerInfo = deps.features.get(serverId);
      if (
        lastServerInfoByHost.has(serverId) &&
        lastServerInfoByHost.get(serverId) === nextServerInfo
      ) {
        continue;
      }
      syncHost(serverId);
    }
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (activeSyncsByRegistry.get(deps.registry) === stop) {
      activeSyncsByRegistry.delete(deps.registry);
    }
    unsubscribeHostList();
    unsubscribeAll();
    unsubscribeFeatures();
    for (const entry of hostEntries.values()) {
      stopHostObservation(entry);
    }
    hostEntries.clear();
    lastServerInfoByHost.clear();
  };

  activeSyncsByRegistry.set(deps.registry, stop);

  const unsubscribeHostList = deps.hosts.subscribeHostList(reconcileHosts);
  const unsubscribeAll = deps.hosts.subscribeAll(reconcileHosts);
  const unsubscribeFeatures = deps.features.subscribe(reconcileFeatures);

  reconcileHosts();

  return stop;
}
