import { CancelledError } from "@tanstack/react-query";
import type { AudioEngine } from "@/audio";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { fetchProvidersSnapshot } from "@/data/providers-snapshot";
import type { PluginExecutionApprovals } from "./execution-approval/store";
import type { PluginRegistry } from "./registry";
import type { ServerChannel } from "./server-channel";
import { pluginSettingsKey, pluginSettingsPrefix } from "./settings/query";

type CatalogPlugin = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>[number];

/** The last catalog this client saw for a host, so its plugins can still load offline. */
export interface PluginCatalogCache {
  load(): Promise<CatalogPlugin[]>;
  save(catalog: readonly CatalogPlugin[]): Promise<void>;
}

interface CatalogSyncInput {
  serverId: string;
  client: DaemonClient | null;
  channel?: ServerChannel;
  audio: Pick<AudioEngine, "play">;
  connected: boolean;
  /** `null` while `server_info` has not yet arrived for this host. */
  supported: boolean | null;
  supportsProviderSnapshots?: boolean;
  pluginManagementSupported?: boolean;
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
  catalogCache?: PluginCatalogCache;
  onCatalogChanged?: () => void;
}

export function syncPluginCatalog({
  serverId,
  client,
  channel,
  audio,
  connected,
  supported,
  supportsProviderSnapshots = false,
  pluginManagementSupported = false,
  registry,
  approvals,
  catalogCache,
  onCatalogChanged,
}: CatalogSyncInput): () => void {
  if (supported === false) {
    approvals?.clearHostPending(serverId);
    registry.removeHost(serverId);
    registry.setCatalogStatus(serverId, "ready");
    return () => {};
  }
  if (!connected || !client) {
    return restoreCachedCatalog({ serverId, channel, audio, registry, approvals, catalogCache });
  }
  if (supported === null) {
    // Plugin support is unknown until `server_info` arrives; keep status "loading" so cold-launch
    // plugin notification taps wait instead of falling back prematurely.
    return () => {};
  }
  if (registry.getCatalogStatus?.(serverId) !== "ready") {
    registry.setCatalogStatus(serverId, "loading");
  }
  const activeClient = client;
  const installationOptions = { client: activeClient, channel, audio };
  let cancelled = false;
  const abortController = new AbortController();
  let latestCatalog: CatalogPlugin[] | null = null;
  let applying = false;
  let refreshQueue = Promise.resolve();
  async function prepareProviderIcons() {
    if (!supportsProviderSnapshots) return;
    try {
      await fetchProvidersSnapshot({
        client: activeClient,
        serverId,
        cwd: null,
        signal: abortController.signal,
      });
    } catch (error) {
      if (!cancelled && !(error instanceof CancelledError)) {
        console.warn(`[Plugins] Failed to load provider icons for ${serverId}`, error);
      }
    }
  }
  function applyCatalog(replacePluginId?: string) {
    if (cancelled || !latestCatalog || applying) return;
    applying = true;
    try {
      if (approvals) {
        const runnable = latestCatalog.filter(
          (entry) => Boolean(entry.clientBundle) && (registry.isCompatible?.(entry) ?? true),
        );
        approvals.reconcileHostPlugins(serverId, runnable);
      }
      registry.installCatalog(serverId, latestCatalog, { ...installationOptions, replacePluginId });
    } finally {
      applying = false;
    }
  }
  function refresh(replacePluginId?: string) {
    refreshQueue = refreshQueue.then(async () => {
      if (cancelled) return undefined;
      if (registry.getCatalogStatus?.(serverId) !== "ready") {
        registry.setCatalogStatus(serverId, "loading");
      }
      await prepareProviderIcons();
      if (cancelled) return undefined;
      try {
        const [catalog] = await Promise.all([activeClient.getPluginCatalog(), approvals?.load()]);
        if (cancelled) return undefined;
        if (
          approvals?.getDecidedPluginIds &&
          approvals.pruneHostPlugins &&
          pluginManagementSupported
        ) {
          const catalogIds = new Set(catalog.map((entry) => entry.id));
          const missingDecided = approvals
            .getDecidedPluginIds(serverId)
            .some((id) => !catalogIds.has(id));
          if (missingDecided) {
            const installed = await activeClient.listPlugins().catch(() => null);
            if (cancelled) return undefined;
            if (installed !== null) {
              approvals.pruneHostPlugins(
                serverId,
                installed.map((item) => item.id),
              );
            }
          }
        }
        latestCatalog = catalog;
        applyCatalog(replacePluginId);
        registry.setCatalogStatus(serverId, "ready");
        await saveCachedCatalog(catalogCache, serverId, catalog);
      } catch (error) {
        if (!cancelled) {
          if (registry.getCatalogStatus?.(serverId) !== "ready") {
            registry.setCatalogStatus(serverId, "error");
          }
          console.warn(`[Plugins] Failed to load catalog for ${serverId}`, error);
        }
      }
      return undefined;
    });
    return refreshQueue;
  }
  const unsubscribeApprovals = approvals?.subscribe(() => {
    if (cancelled) return;
    if (latestCatalog) {
      applyCatalog();
      return;
    }
    registry.pruneDisallowed?.(serverId);
  });
  const observation = activeClient.observeEvents([
    "status.plugin_catalog_changed",
    "status.plugin_settings_changed",
  ]);
  observation.subscribe({
    snapshot: () => {
      void refresh().then(() => {
        if (cancelled) return undefined;
        // Retained replicas miss offline writes and do not refetch when a screen mounts.
        for (const plugin of registry.getSnapshot()) {
          if (plugin.serverId !== serverId) continue;
          void plugin.queryClient.invalidateQueries({
            queryKey: pluginSettingsPrefix,
            refetchType: "all",
          });
        }
        return undefined;
      });
    },
    update: (message) => {
      if (message.type !== "status") return;
      if (message.payload.status === "plugin_settings_changed") {
        const { pluginId, settingsId } = message.payload;
        if (typeof settingsId === "string") {
          const plugin = registry
            .getSnapshot()
            .find((item) => item.serverId === serverId && item.id === pluginId);
          void plugin?.queryClient.invalidateQueries({ queryKey: pluginSettingsKey(settingsId) });
        }
      }
      if (message.payload.status === "plugin_catalog_changed") {
        onCatalogChanged?.();
        const pluginId = message.payload.pluginId;
        if (typeof pluginId === "string") void refresh(pluginId);
      }
    },
  });
  return () => {
    cancelled = true;
    abortController.abort();
    unsubscribeApprovals?.();
    void observation
      .release()
      .catch((error) => console.warn("[Plugins] Failed to release catalog", error));
  };
}

interface RestoreCachedCatalogInput {
  serverId: string;
  channel?: ServerChannel;
  audio: Pick<AudioEngine, "play">;
  registry: CatalogSyncInput["registry"];
  approvals?: CatalogSyncInput["approvals"];
  catalogCache?: PluginCatalogCache;
}

// A dropped socket reconnects or fails over to a new client, so existing installations and
// pending approvals stay intact offline. When nothing is installed yet (cold start offline or a
// reload while disconnected), restore the last verified catalog so cached plugin surfaces can
// still open. Keep enforcing local block decisions immediately.
function restoreCachedCatalog({
  serverId,
  channel,
  audio,
  registry,
  approvals,
  catalogCache,
}: RestoreCachedCatalogInput): () => void {
  let cancelled = false;
  let restored: CatalogPlugin[] | null = null;
  const applyRestored = () => {
    if (cancelled || !restored?.length) return;
    registry.installCatalog(serverId, restored, { channel, audio });
    registry.setCatalogStatus(serverId, "ready");
  };
  async function restore() {
    if (!catalogCache) return;
    try {
      await approvals?.load();
      if (cancelled) return;
      const entries = await catalogCache.load();
      if (cancelled || entries.length === 0) return;
      restored = entries;
      applyRestored();
    } catch (error) {
      if (!cancelled) {
        console.warn(`[Plugins] Failed to load cached catalog for ${serverId}`, error);
      }
    }
  }
  void restore();
  const unsubscribe = approvals?.subscribe(() => {
    if (cancelled) return;
    if (restored) applyRestored();
    else registry.pruneDisallowed?.(serverId);
  });
  return () => {
    cancelled = true;
    unsubscribe?.();
  };
}

async function saveCachedCatalog(
  catalogCache: PluginCatalogCache | undefined,
  serverId: string,
  catalog: readonly CatalogPlugin[],
): Promise<void> {
  if (!catalogCache) return;
  try {
    await catalogCache.save(catalog);
  } catch (error) {
    console.warn(`[Plugins] Failed to cache catalog for ${serverId}`, error);
  }
}
