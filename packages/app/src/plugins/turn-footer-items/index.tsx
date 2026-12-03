import { useMemo } from "react";
import type { PluginHostProps, PluginTurnFooterItemProps } from "@getpaseo/plugin/client";
import { withUnistyles } from "react-native-unistyles";
import { pluginThemeMapping, renderNothing, usePluginItemHost } from "../item-host";
import { PluginEnvironmentProvider } from "../popover";
import { useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin } from "../types";

function useTurnFooterPlugins(serverId: string | null): InstalledPlugin[] {
  const installed = useInstalledPlugins();
  return useMemo(
    () =>
      serverId === null
        ? []
        : installed.filter(
            (plugin) => plugin.serverId === serverId && plugin.turnFooterItems.length > 0,
          ),
    [installed, serverId],
  );
}

/** How many turn footer items the host's plugins registered. */
export function usePluginTurnFooterItemCount(serverId: string | null): number {
  const plugins = useTurnFooterPlugins(serverId);
  return plugins.reduce((count, plugin) => count + plugin.turnFooterItems.length, 0);
}

export interface PluginTurnFooterItemsProps {
  serverId: string | null;
  agentId: string;
  getContent?: () => string;
  completedAt?: Date;
  durationMs?: number;
}

/**
 * Inline plugin actions rendered inside a completed assistant turn's footer row beside Copy and
 * Fork. Scoped strictly to the agent's host and isolated per item behind an error boundary.
 */
export function PluginTurnFooterItems({
  serverId,
  agentId,
  getContent,
  completedAt,
  durationMs,
}: PluginTurnFooterItemsProps) {
  const plugins = useTurnFooterPlugins(serverId);
  if (serverId === null || plugins.length === 0) return null;
  return (
    <>
      {plugins.map((plugin) => (
        <ThemedPluginTurnFooterItems
          key={plugin.id}
          plugin={plugin}
          agentId={agentId}
          getContent={getContent}
          completedAt={completedAt}
          durationMs={durationMs}
          uniProps={pluginThemeMapping}
        />
      ))}
    </>
  );
}

function PluginTurnFooterItemsHost({
  plugin,
  theme,
  agentId,
  getContent,
  completedAt,
  durationMs,
}: {
  plugin: InstalledPlugin;
  theme: PluginHostProps["theme"];
  agentId: string;
  getContent?: () => string;
  completedAt?: Date;
  durationMs?: number;
}) {
  const { environment, props } = usePluginItemHost(plugin, theme);
  const itemProps = useMemo<PluginTurnFooterItemProps>(
    () => ({
      ...props,
      agentId,
      ...(getContent ? { getContent } : {}),
      ...(completedAt ? { completedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    }),
    [agentId, completedAt, durationMs, getContent, props],
  );
  return (
    <PluginEnvironmentProvider environment={environment}>
      {plugin.turnFooterItems.map(({ id, Component }) => (
        <SurfaceErrorBoundary
          key={id}
          installation={plugin}
          Surface={Component}
          renderError={renderNothing}
        >
          <Component {...itemProps} />
        </SurfaceErrorBoundary>
      ))}
    </PluginEnvironmentProvider>
  );
}

const ThemedPluginTurnFooterItems = withUnistyles(PluginTurnFooterItemsHost);
