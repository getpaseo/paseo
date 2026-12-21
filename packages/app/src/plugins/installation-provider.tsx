import { getPluginClientApi } from "./client-state/api";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  PaseoApiProvider,
  PluginClientStateProvider,
  PluginComposersProvider,
  PluginRpcProvider,
  PluginTranslationProvider,
  PluginWorkspaceLayoutProvider,
  type PluginClientStateSource,
} from "@getpaseo/plugin/client/host";
import React, { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import {
  MarkdownOccurrenceContext,
  useMarkdownOccurrenceContext,
} from "@/components/markdown/occurrence-context";
import { createPluginClientStateSource } from "./client-state/source";
import { pluginComposersSource } from "./composer-items/source";
import type { InstalledPlugin } from "./types";
import { pluginWorkspaceLayoutSource } from "./workspace-layout";

const PluginInstallationServerIdContext = createContext<string | undefined>(undefined);

/** Host server ID for the enclosing plugin installation, or undefined outside a plugin surface. */
export function usePluginInstallationServerId(): string | undefined {
  return useContext(PluginInstallationServerIdContext);
}

/** Rebuilds the plugin installation's host server ID across React Native portals. */
export function usePluginInstallationServerIdBridge() {
  const serverId = usePluginInstallationServerId();
  return useCallback(
    (children: ReactNode) => (
      <PluginInstallationServerIdContext.Provider value={serverId}>
        {children}
      </PluginInstallationServerIdContext.Provider>
    ),
    [serverId],
  );
}

/** Where the handle hooks, such as `useComposer` and `useWorkspaceLayout`, get their handles. */
function PluginHandleSources({
  plugin,
  children,
}: {
  plugin: InstalledPlugin;
  children: ReactNode;
}) {
  return (
    <PluginComposersProvider source={pluginComposersSource(plugin)}>
      <PluginWorkspaceLayoutProvider source={pluginWorkspaceLayoutSource(plugin)}>
        {children}
      </PluginWorkspaceLayoutProvider>
    </PluginComposersProvider>
  );
}

/**
 * Every plugin surface renders under its installation: one query cache, one Paseo client, RPCs,
 * and the state the plugin state hooks read. That state is scoped to the installation's host
 * unless the surface passes its own, as a sidebar view does to span every connected host.
 */
function PluginRuntimeProviders({
  plugin,
  state,
  children,
}: {
  plugin: InstalledPlugin;
  state: PluginClientStateSource;
  children: ReactNode;
}) {
  return (
    <PluginRpcProvider
      invoke={plugin.invoke}
      invokeOnHost={plugin.invokeOnHost}
      subscribe={plugin.subscribe}
    >
      <PluginTranslationProvider runtime={plugin.i18n}>
        <PluginHandleSources plugin={plugin}>
          <PluginClientStateProvider source={state}>{children}</PluginClientStateProvider>
        </PluginHandleSources>
      </PluginTranslationProvider>
    </PluginRpcProvider>
  );
}

export function PluginInstallationProvider({
  plugin,
  state: surfaceState,
  children,
}: {
  plugin: InstalledPlugin;
  state?: PluginClientStateSource;
  children: ReactNode;
}) {
  const state = useMemo(
    () => surfaceState ?? createPluginClientStateSource(plugin.serverId),
    [plugin.serverId, surfaceState],
  );
  const outerOccurrence = useMarkdownOccurrenceContext();
  const occurrenceContext = useMemo(
    () =>
      outerOccurrence.occurrenceKey
        ? outerOccurrence
        : { occurrenceKey: `plugin:${plugin.serverId}:${plugin.id}`, ephemeral: true },
    [outerOccurrence, plugin.id, plugin.serverId],
  );
  return (
    <PluginInstallationServerIdContext.Provider value={plugin.serverId}>
      <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
        <QueryClientProvider client={plugin.queryClient}>
          <PaseoApiProvider paseo={getPluginClientApi(plugin).paseo}>
            <PluginRuntimeProviders plugin={plugin} state={state}>
              {children}
            </PluginRuntimeProviders>
          </PaseoApiProvider>
        </QueryClientProvider>
      </MarkdownOccurrenceContext.Provider>
    </PluginInstallationServerIdContext.Provider>
  );
}
