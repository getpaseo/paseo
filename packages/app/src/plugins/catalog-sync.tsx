import { useVoiceAudioEngineOptional } from "@/contexts/voice-context";
import { useQueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useEffect, useRef } from "react";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { readCachedPluginCatalog, writeCachedPluginCatalog } from "./catalog-cache";
import { syncPluginCatalog, type CachedPluginCatalogStore } from "./catalog-sync-model";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginListQueryKey } from "./plugin-list";
import { pluginRegistry } from "./registry";
import {
  beginPluginCatalogLoad,
  beginPluginTimelineExpectationHydration,
  markPluginCatalogReady,
  rememberPluginTimelineExpectation,
  resetPluginCatalog,
  usePluginsFeature,
} from "./timeline-paint";
import { pluginTimelineExpectationStorage } from "./timeline-paint-storage";

const cachedPluginCatalogStore: CachedPluginCatalogStore = {
  read: readCachedPluginCatalog,
  write: writeCachedPluginCatalog,
};

function hostHasTimelineTransformers(serverId: string): boolean {
  return pluginRegistry
    .getSnapshot()
    .some((plugin) => plugin.serverId === serverId && plugin.timelineTransformers.length > 0);
}

export function PluginCatalogSync({
  serverId,
  client,
}: {
  serverId: string;
  client: DaemonClient | null;
}) {
  const audio = useVoiceAudioEngineOptional();
  const connected = useHostRuntimeIsConnected(serverId);
  const supportsProviderSnapshots = useHostFeature(serverId, "providersSnapshot");
  const pluginManagementSupported = useHostFeature(serverId, "pluginManagement");
  const queryClient = useQueryClient();
  const pluginsFeature = usePluginsFeature(serverId);
  const retention = useRef<{ serverId: string; client: DaemonClient | null }>({
    serverId: "",
    client: null,
  });
  const featureMemory = useRef<{ serverId: string; feature: boolean | null }>({
    serverId: "",
    feature: null,
  });

  useEffect(() => {
    beginPluginTimelineExpectationHydration(pluginTimelineExpectationStorage);
    const previousRetention = retention.current;
    const sameServer = previousRetention.serverId === serverId;
    const clientChanged =
      sameServer &&
      previousRetention.client !== null &&
      client !== null &&
      previousRetention.client !== client;
    retention.current = {
      serverId,
      client: client ?? (sameServer ? previousRetention.client : null),
    };
    const featureBecameEnabled =
      featureMemory.current.serverId === serverId &&
      featureMemory.current.feature === false &&
      pluginsFeature === true;
    featureMemory.current = { serverId, feature: pluginsFeature };

    // The socket object is what the installation closes over. A missing client is a
    // blip; a different client is a new connection and has to evaluate again.
    if (clientChanged || featureBecameEnabled) {
      pluginExecutionApprovals.clearHostPending(serverId);
      pluginRegistry.removeHost(serverId);
      resetPluginCatalog(serverId);
    }

    if (pluginsFeature === false) {
      pluginExecutionApprovals.clearHostPending(serverId);
      pluginRegistry.removeHost(serverId);
      pluginRegistry.setCatalogStatus(serverId, "ready");
      rememberPluginTimelineExpectation(serverId, false, pluginTimelineExpectationStorage);
      markPluginCatalogReady(serverId);
      return;
    }

    if (!client) {
      // Keep enforcing local block decisions immediately while disconnected without a client.
      pluginExecutionApprovals.clearHostPending(serverId);
      return pluginExecutionApprovals.subscribe(() => {
        pluginRegistry.pruneDisallowed(serverId);
      });
    }

    return syncPluginCatalog({
      serverId,
      client,
      audio,
      connected,
      supported: pluginsFeature,
      supportsProviderSnapshots,
      pluginManagementSupported,
      registry: pluginRegistry,
      approvals: pluginExecutionApprovals,
      onCatalogChanged: () => {
        void queryClient.invalidateQueries({ queryKey: pluginListQueryKey(serverId) });
      },
      cachedCatalog: cachedPluginCatalogStore,
      prepare: () => {
        beginPluginCatalogLoad(serverId, {
          hasTransformers: hostHasTimelineTransformers(serverId),
          forceWait: clientChanged || featureBecameEnabled,
        });
      },
      onCatalogInstalled: () => {
        rememberPluginTimelineExpectation(
          serverId,
          hostHasTimelineTransformers(serverId),
          pluginTimelineExpectationStorage,
        );
        markPluginCatalogReady(serverId);
      },
      onCatalogFailed: () => {
        markPluginCatalogReady(serverId);
      },
    });
  }, [
    audio,
    client,
    connected,
    pluginManagementSupported,
    pluginsFeature,
    queryClient,
    serverId,
    supportsProviderSnapshots,
  ]);

  useEffect(
    () => () => {
      pluginExecutionApprovals.clearHostPending(serverId);
      pluginRegistry.removeHost(serverId);
      resetPluginCatalog(serverId);
    },
    [serverId],
  );
  return null;
}
