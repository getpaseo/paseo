/**
 * The server ids whose projects the sidebar may show.
 *
 * The Host page's selection is an allowlist. When the registry has settled and every pinned host
 * is gone, the sidebar falls back to every host rather than going blank. Active-only is applied
 * after that fallback, so an empty active set stays empty instead of resurrecting the hosts the
 * filter is meant to hide.
 */
export interface SidebarVisibleHostsInput {
  allServerIds: string[];
  selectedServerIds: readonly string[];
  activeServerIds: ReadonlySet<string>;
  hostRegistryLoaded: boolean;
  activeHostsOnly: boolean;
}

export function resolveSidebarVisibleServerIds(input: SidebarVisibleHostsInput): string[] {
  const selectedServerIds = resolveSelectedServerIds(input);
  if (!input.activeHostsOnly) {
    return selectedServerIds;
  }
  return selectedServerIds.filter((serverId) => input.activeServerIds.has(serverId));
}

function resolveSelectedServerIds(input: SidebarVisibleHostsInput): string[] {
  const { allServerIds, selectedServerIds, hostRegistryLoaded } = input;
  if (selectedServerIds.length === 0) {
    return allServerIds;
  }
  const selected = new Set(selectedServerIds);
  const matched = allServerIds.filter((serverId) => selected.has(serverId));
  if (hostRegistryLoaded && matched.length === 0) {
    return allServerIds;
  }
  return matched;
}
