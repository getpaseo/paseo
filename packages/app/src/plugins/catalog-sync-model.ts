import { CancelledError } from "@tanstack/react-query";
import type { AudioEngine } from "@/audio";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { fetchProvidersSnapshot } from "@/data/providers-snapshot";
import type { PluginExecutionApprovals } from "./execution-approval/store";
import type { PluginRegistry } from "./registry";
import { pluginSettingsKey, pluginSettingsPrefix } from "./settings/query";

type CatalogPlugin = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>[number];

interface CatalogSyncInput {
  serverId: string;
  client: DaemonClient;
  audio: Pick<AudioEngine, "play"> | null;
  connected: boolean;
  /** `null` while `server_info` has not yet arrived for this host. */
  supported: boolean | null;
  supportsProviderSnapshots?: boolean;
  pluginManagementSupported?: boolean;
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
  onCatalogChanged?: () => void;
}

export function syncPluginCatalog({
  serverId,
  client,
  audio,
  connected,
  supported,
  supportsProviderSnapshots = false,
  pluginManagementSupported = false,
  registry,
  approvals,
  onCatalogChanged,
}: CatalogSyncInput): () => void {
  if (supported === null) {
    // Plugin support is unknown until `server_info` arrives; keep status "loading" so cold-launch
    // plugin notification taps wait instead of falling back prematurely.
    return () => {};
  }
  if (!supported || !audio) {
    approvals?.clearHostPending(serverId);
    registry.removeHost(serverId);
    registry.setCatalogStatus(serverId, "ready");
    return () => {};
  }
  // A dropped socket reconnects on the same client, so installations keep rendering offline.
  // Keep enforcing local block decisions immediately while disconnected.
  if (!connected) {
    approvals?.clearHostPending(serverId);
    return (
      approvals?.subscribe(() => {
        registry.pruneDisallowed?.(serverId);
      }) ?? (() => {})
    );
  }
  registry.setCatalogStatus(serverId, "loading");
  const installationOptions = { client, audio };
  let cancelled = false;
  const abortController = new AbortController();
  let latestCatalog: CatalogPlugin[] | null = null;
  let applying = false;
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
  function refresh(replacePluginId?: string) {
    refreshQueue = refreshQueue.then(async () => {
      if (cancelled) return undefined;
      registry.setCatalogStatus(serverId, "loading");
      await prepareProviderIcons();
      if (cancelled) return undefined;
      try {
        const [catalog] = await Promise.all([client.getPluginCatalog(), approvals?.load()]);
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
            const installed = await client.listPlugins().catch(() => null);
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
      } catch (error) {
        if (!cancelled) {
          registry.setCatalogStatus(serverId, "error");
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
  return () => {
    cancelled = true;
    abortController.abort();
    unsubscribeApprovals?.();
    approvals?.clearHostPending(serverId);
    void observation
      .release()
      .catch((error) => console.warn("[Plugins] Failed to release catalog", error));
  };
}
