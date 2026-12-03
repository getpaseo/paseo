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
import { createPluginClientStateSource } from "./client-state/source";
import { pluginComposersSource } from "./composer-items/source";
import type { InstalledPlugin } from "./types";
import { pluginWorkspaceLayoutSource } from "./workspace-layout";

const PluginInstallationContext = createContext<InstalledPlugin | null>(null);

/** The installation whose surface is rendering, for host UI that acts on the plugin's host. */
export function usePluginInstallation(): InstalledPlugin {
  const plugin = useContext(PluginInstallationContext);
  if (!plugin) throw new Error("Plugin host UI must render inside a plugin surface");
  return plugin;
}

const PluginInstallationServerIdContext = createContext<string | undefined>(undefined);

/** Host server ID for the enclosing plugin installation, or undefined outside a plugin surface. */
export function usePluginInstallationServerId(): string | undefined {
  return useContext(PluginInstallationServerIdContext);
}

/** Every installation context host UI reads. The portal bridge rebuilds all of them from here. */
function provideInstallation(
  plugin: InstalledPlugin | null,
  serverId: string | undefined,
  children: ReactNode,
) {
  return (
    <PluginInstallationContext.Provider value={plugin}>
      <PluginInstallationServerIdContext.Provider value={serverId}>
        {children}
      </PluginInstallationServerIdContext.Provider>
    </PluginInstallationContext.Provider>
  );
}

/** Rebuilds the plugin installation and its host server ID across React Native portals. */
export function usePluginInstallationBridge() {
  const plugin = useContext(PluginInstallationContext);
  const serverId = usePluginInstallationServerId();
  return useCallback(
    (children: ReactNode) => provideInstallation(plugin, serverId, children),
    [plugin, serverId],
  );
}

/** The installation and its host server ID, for host UI rendered inside a plugin surface. */
function InstallationContexts({
  plugin,
  children,
}: {
  plugin: InstalledPlugin;
  children: ReactNode;
}) {
  return provideInstallation(plugin, plugin.serverId, children);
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
  return (
    <InstallationContexts plugin={plugin}>
      <QueryClientProvider client={plugin.queryClient}>
        <PaseoApiProvider paseo={getPluginClientApi(plugin).paseo}>
          <PluginRpcProvider invoke={plugin.invoke} subscribe={plugin.subscribe}>
            <PluginTranslationProvider runtime={plugin.i18n}>
              <PluginHandleSources plugin={plugin}>
                <PluginClientStateProvider source={state}>{children}</PluginClientStateProvider>
              </PluginHandleSources>
            </PluginTranslationProvider>
          </PluginRpcProvider>
        </PaseoApiProvider>
      </QueryClientProvider>
    </InstallationContexts>
  );
}
