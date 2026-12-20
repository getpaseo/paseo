import { useMemo, useSyncExternalStore } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { PluginComposerProvider } from "@getpaseo/plugin/client/host";
import { withUnistyles } from "react-native-unistyles";
import {
  ComposerControlSurfaceProvider,
  type ComposerControlSurface,
} from "@/composer/agent-controls/composer-control";
import { useComposerModel } from "@/composer/model";
import { PluginItemList, pluginThemeMapping, usePluginItemHost } from "../item-host";
import { PluginEnvironmentProvider } from "../popover";
import { useInstalledPlugins } from "../registry";
import type { InstalledPlugin } from "../types";
import { toPluginComposer } from "./model";

function useServerPlugins(serverId: string | null): InstalledPlugin[] {
  const installed = useInstalledPlugins();
  return useMemo(
    () =>
      serverId === null
        ? []
        : installed.filter(
            (plugin) => plugin.serverId === serverId && plugin.composerItems.length > 0,
          ),
    [installed, serverId],
  );
}

/** How many composer items the host's plugins registered, whether or not each renders anything. */
export function usePluginComposerItemCount(serverId: string | null): number {
  const plugins = useServerPlugins(serverId);
  return plugins.reduce((count, plugin) => count + plugin.composerItems.length, 0);
}

/**
 * The host's plugin composer items. They read and command the composer they are mounted in, so
 * they render only where a composer provides its input and agent.
 */
export function PluginComposerItems({
  serverId,
  surface,
}: {
  serverId: string | null;
  surface: ComposerControlSurface;
}) {
  const plugins = useServerPlugins(serverId);
  if (serverId === null || plugins.length === 0) return null;
  return (
    <ComposerControlSurfaceProvider value={surface}>
      {plugins.map((plugin) => (
        <ThemedPluginComposerItems key={plugin.id} plugin={plugin} uniProps={pluginThemeMapping} />
      ))}
    </ComposerControlSurfaceProvider>
  );
}

/** The draft owns these effects even when compact mode unmounts its visible composer items. */
export function PluginComposerModelAvailability({ serverId }: { serverId: string | null }) {
  const plugins = useServerPlugins(serverId);
  return plugins
    .filter((plugin) => plugin.composerItems.some((item) => item.ModelAvailability))
    .map((plugin) => (
      <ThemedPluginComposerItems
        key={plugin.id}
        plugin={plugin}
        availabilityOnly
        uniProps={pluginThemeMapping}
      />
    ));
}

function PluginComposerItemsHost({
  plugin,
  theme,
  availabilityOnly = false,
}: {
  plugin: InstalledPlugin;
  theme: PluginHostProps["theme"];
  availabilityOnly?: boolean;
}) {
  const model = useComposerModel();
  const { environment, props } = usePluginItemHost(plugin, theme);
  const state = useSyncExternalStore(
    model?.subscribe ?? subscribeNothing,
    model ? model.getState : noState,
    model ? model.getState : noState,
  );
  const composer = useMemo(
    () => (model && state ? toPluginComposer({ plugin, model, state }) : null),
    [model, plugin, state],
  );
  const items = useMemo(
    () =>
      availabilityOnly
        ? plugin.composerItems.flatMap(({ id, ModelAvailability }) =>
            ModelAvailability ? [{ id, Component: ModelAvailability }] : [],
          )
        : plugin.composerItems,
    [availabilityOnly, plugin.composerItems],
  );
  if (!composer) return null;
  return (
    <PluginEnvironmentProvider environment={environment}>
      <PluginComposerProvider composer={composer}>
        <PluginItemList plugin={plugin} items={items} props={props} />
      </PluginComposerProvider>
    </PluginEnvironmentProvider>
  );
}

const ThemedPluginComposerItems = withUnistyles(PluginComposerItemsHost);

function subscribeNothing() {
  return () => undefined;
}

function noState(): null {
  return null;
}
