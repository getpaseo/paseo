import { CancelledError } from "@tanstack/react-query";
import type { AudioEngine } from "@/audio";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { fetchProvidersSnapshot } from "@/data/providers-snapshot";
import type { PluginExecutionApprovals } from "./execution-approval/store";
import type { PluginRegistry } from "./registry";
import type { ServerChannel } from "./server-channel";
import { pluginSettingsKey, pluginSettingsPrefix } from "./settings/query";

type CatalogPlugin = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>[number];
type PluginCatalog = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>;

export interface CachedPluginCatalogStore {
  read(serverId: string): Promise<PluginCatalog | null>;
  write(serverId: string, catalog: PluginCatalog): Promise<void>;
}

interface CatalogSyncInput {
  serverId: string;
  client: DaemonClient;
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
  onCatalogChanged?: () => void;
  cachedCatalog?: CachedPluginCatalogStore;
  // Runs once before the first catalog request. Timeline paint restores a cached
  // catalog here so the chat does not wait on the network.
  prepare?: () => Promise<void> | void;
  onCatalogInstalled?: (catalog: PluginCatalog) => void;
  onCatalogFailed?: () => void;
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
  onCatalogChanged,
  cachedCatalog,
  prepare,
  onCatalogInstalled,
  onCatalogFailed,
}: CatalogSyncInput): () => void {
  if (supported === null) {
    // Plugin support is unknown until `server_info` arrives; keep status "loading" so cold-launch
    // plugin notification taps wait instead of falling back prematurely.
    return () => {};
  }
  if (!supported) {
    approvals?.clearHostPending(serverId);
    registry.removeHost(serverId);
    registry.setCatalogStatus(serverId, "ready");
    return () => {};
  }
  // A dropped socket reconnects or fails over to a new client, so installations and pending
  // approvals stay intact offline. Keep enforcing local block decisions immediately.
  if (!connected) {
    return (
      approvals?.subscribe(() => {
        registry.pruneDisallowed?.(serverId);
      }) ?? (() => {})
    );
  }
  if (registry.getCatalogStatus?.(serverId) !== "ready") {
    registry.setCatalogStatus(serverId, "loading");
  }
  const installationOptions = { client, channel, audio };
  let cancelled = false;
  const abortController = new AbortController();
  let latestCatalog: CatalogPlugin[] | null = null;
  let applying = false;
  let prepared = false;
  let fullRefreshPending = false;
  let refreshQueue = Promise.resolve();
  async function prepareProviderIcons() {
    if (!supportsProviderSnapshots) return;
    try {
      await fetchProvidersSnapshot({
        client,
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
        const promptableIds = latestCatalog
          .filter(
            (entry) => Boolean(entry.clientBundle) && (registry.isCompatible?.(entry) ?? true),
          )
          .map((entry) => entry.id);
        approvals.reconcileHostPlugins(serverId, promptableIds);
      }
      registry.installCatalog(serverId, latestCatalog, { ...installationOptions, replacePluginId });
    } finally {
      applying = false;
    }
  }
  async function restoreCachedCatalog(): Promise<void> {
    prepared = true;
    const hasInstallation = registry
      .getSnapshot()
      .some((plugin) => plugin.serverId === serverId);
    if (!hasInstallation && cachedCatalog) {
      const cached = await cachedCatalog.read(serverId);
      if (cancelled) return;
      // installCatalog rechecks compatibility, so an app upgrade does not skip a bundle
      // that the new host can no longer evaluate. An identical network catalog then
      // preserves this installation instead of evaluating it again.
      if (cached) registry.installCatalog(serverId, cached, installationOptions);
    }
    if (cancelled) return;
    await prepare?.();
  }
  async function pruneMissingDecidedPlugins(catalog: CatalogPlugin[]): Promise<void> {
    if (
      !approvals?.getDecidedPluginIds ||
      !approvals.pruneHostPlugins ||
      !pluginManagementSupported
    ) {
      return;
    }
    const catalogIds = new Set(catalog.map((entry) => entry.id));
    const missingDecided = approvals
      .getDecidedPluginIds(serverId)
      .some((id) => !catalogIds.has(id));
    if (!missingDecided) return;
    const installed = await client.listPlugins().catch(() => null);
    if (cancelled || installed === null) return;
    approvals.pruneHostPlugins(
      serverId,
      installed.map((item) => item.id),
    );
  }
  function refresh(replacePluginId?: string) {
    // The subscription snapshot and the eager first fetch are the same catalog read.
    // Coalesce them so a sync snapshot does not download the bundle twice.
    if (replacePluginId === undefined && fullRefreshPending) return refreshQueue;
    const fullRefresh = replacePluginId === undefined;
    if (fullRefresh) fullRefreshPending = true;
    refreshQueue = refreshQueue.then(async () => {
      try {
        if (!prepared) {
          await restoreCachedCatalog();
          if (cancelled) return undefined;
        }
        if (cancelled) return undefined;
        if (registry.getCatalogStatus?.(serverId) !== "ready") {
          registry.setCatalogStatus(serverId, "loading");
        }
        await prepareProviderIcons();
        if (cancelled) return undefined;
        try {
          const [catalog] = await Promise.all([client.getPluginCatalog(), approvals?.load()]);
          if (cancelled) return undefined;
          await pruneMissingDecidedPlugins(catalog);
          if (cancelled) return undefined;
          latestCatalog = catalog;
          applyCatalog(replacePluginId);
          registry.setCatalogStatus(serverId, "ready");
          void cachedCatalog?.write(serverId, catalog);
          onCatalogInstalled?.(catalog);
        } catch (error) {
          if (!cancelled) {
            if (registry.getCatalogStatus?.(serverId) !== "ready") {
              registry.setCatalogStatus(serverId, "error");
            }
            console.warn(`[Plugins] Failed to load catalog for ${serverId}`, error);
            onCatalogFailed?.();
          }
        }
        return undefined;
      } finally {
        if (fullRefresh) fullRefreshPending = false;
      }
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
  const observation = client.observeEvents([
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
  // The subscription snapshot used to be the only fetch, so the bundle waited out
  // an extra round trip before the chat could leave its native rows.
  void refresh();
  return () => {
    cancelled = true;
    abortController.abort();
    unsubscribeApprovals?.();
    void observation
      .release()
      .catch((error) => console.warn("[Plugins] Failed to release catalog", error));
  };
}
