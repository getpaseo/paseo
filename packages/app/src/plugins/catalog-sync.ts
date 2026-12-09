import type { AudioEngine } from "@/audio";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { hostSupportsFeature } from "@/runtime/host-features";
import { isHostRuntimeConnected, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { DaemonServerInfo } from "@/stores/session-store";
import { syncPluginCatalog } from "./catalog-sync-model";
import type { PluginExecutionApprovals } from "./execution-approval/store";
import type { PluginRegistry } from "./registry";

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
    Partial<Pick<PluginRegistry, "isCompatible" | "pruneDisallowed">>;
  approvals?: Pick<
    PluginExecutionApprovals,
    "load" | "reconcileHostPlugins" | "clearHostPending" | "subscribe"
  > &
    Partial<Pick<PluginExecutionApprovals, "getDecidedPluginIds" | "pruneHostPlugins">>;
  onCatalogChanged(serverId: string): void;
}

interface HostSyncInput {
  client: DaemonClient;
  connected: boolean;
  supported: boolean | null;
  supportsProviderSnapshots: boolean;
  pluginManagementSupported: boolean;
}

interface ActiveHostSync {
  input: HostSyncInput;
  stop: () => void;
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
 * Owns plugin catalog sync and host teardown lifetimes outside React so route transitions
 * and root tree remounts never dispose active plugin clients.
 */
export function startPluginCatalogSync(deps: PluginCatalogSyncDeps): () => void {
  const existingStop = activeSyncsByRegistry.get(deps.registry);
  if (existingStop) {
    return existingStop;
  }

  let stopped = false;
  const active = new Map<string, ActiveHostSync>();
  const lastServerInfoByHost = new Map<string, DaemonServerInfo | null>();

  function syncHost(serverId: string): void {
    if (stopped) return;
    const client = deps.hosts.getClient(serverId);
    const serverInfo = deps.features.get(serverId);
    lastServerInfoByHost.set(serverId, serverInfo);

    if (!client) {
      const existing = active.get(serverId);
      if (existing) {
        active.delete(serverId);
        existing.stop();
        deps.approvals?.clearHostPending(serverId);
        deps.registry.removeHost(serverId);
      }
      return;
    }

    const nextInput: HostSyncInput = {
      client,
      connected: isHostRuntimeConnected(deps.hosts.getSnapshot(serverId)),
      supported: serverInfo ? hostSupportsFeature(serverInfo, "plugins") : null,
      supportsProviderSnapshots: hostSupportsFeature(serverInfo, "providersSnapshot"),
      pluginManagementSupported: hostSupportsFeature(serverInfo, "pluginManagement"),
    };

    const existing = active.get(serverId);
    if (existing && sameHostSyncInput(existing.input, nextInput)) {
      return;
    }

    if (existing) {
      existing.stop();
    }

    const stop = syncPluginCatalog({
      serverId,
      client: nextInput.client,
      audio: deps.audio,
      connected: nextInput.connected,
      supported: nextInput.supported,
      supportsProviderSnapshots: nextInput.supportsProviderSnapshots,
      pluginManagementSupported: nextInput.pluginManagementSupported,
      registry: deps.registry,
      approvals: deps.approvals,
      onCatalogChanged: () => deps.onCatalogChanged(serverId),
    });
    active.set(serverId, { input: nextInput, stop });
  }

  function reconcileHosts(): void {
    if (stopped) return;
    const hosts = deps.hosts.getHosts();
    const currentIds = new Set(hosts.map((host) => host.serverId));

    for (const [serverId, entry] of active) {
      if (currentIds.has(serverId)) continue;
      active.delete(serverId);
      lastServerInfoByHost.delete(serverId);
      entry.stop();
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
    for (const entry of active.values()) {
      entry.stop();
    }
    active.clear();
    lastServerInfoByHost.clear();
  };

  activeSyncsByRegistry.set(deps.registry, stop);

  const unsubscribeHostList = deps.hosts.subscribeHostList(reconcileHosts);
  const unsubscribeAll = deps.hosts.subscribeAll(reconcileHosts);
  const unsubscribeFeatures = deps.features.subscribe(reconcileFeatures);

  reconcileHosts();

  return stop;
}
