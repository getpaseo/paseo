/** An installed plugin's page on one host. Its settings screens open at `buildPluginSettingsRoute`. */
export function buildPluginPageRoute(serverId: string, pluginId: string) {
  return {
    pathname: "/plugins/hosts/[serverId]/[pluginId]" as const,
    params: { serverId, pluginId },
  };
}

/** A directory listing's page, by its `owner/slug` ID. */
export function buildPluginListingRoute(listingId: string) {
  const [owner = "", slug = ""] = listingId.split("/");
  return {
    pathname: "/plugins/directory/[owner]/[slug]" as const,
    params: { owner, slug },
  };
}
