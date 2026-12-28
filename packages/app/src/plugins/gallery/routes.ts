/** An installed plugin's page on one host. Its settings screens open at `buildPluginSettingsRoute`. */
export function buildPluginPageRoute(serverId: string, pluginId: string) {
  return {
    pathname: "/plugins/hosts/[serverId]/[pluginId]" as const,
    params: { serverId, pluginId },
  };
}

/**
 * A directory listing's page, by its `owner/slug` ID. Hosts can list different plugins under one ID,
 * so a link from a host's directory names the host. Without one, the first that lists it answers.
 */
export function buildPluginListingRoute(listingId: string, serverId?: string) {
  const [owner = "", slug = ""] = listingId.split("/");
  return {
    pathname: "/plugins/directory/[owner]/[slug]" as const,
    params: serverId ? { owner, slug, serverId } : { owner, slug },
  };
}
