export function buildPluginSettingsRoute(serverId: string, pluginId: string, screenId: string) {
  return {
    pathname: "/plugins/hosts/[serverId]/[pluginId]/[screenId]" as const,
    params: { serverId, pluginId, screenId },
  };
}
