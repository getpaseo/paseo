import type { PluginListing, PluginListingIndex } from "@getpaseo/protocol/plugin-registry";

/** One host's directory. After a failed refresh it has both the error and what it listed before. */
export interface HostDirectory {
  serverId: string;
  pending: boolean;
  index?: PluginListingIndex;
  error?: string;
}

/** The host to read a listing from, with what its directory has. */
export interface ListingReader {
  serverId: string;
  /** Undefined when no directory lists it, so only the host itself can say. */
  listing?: PluginListing;
  registry?: PluginListingIndex["registry"];
}

function firstByKey<Item>(items: readonly Item[], key: (item: Item) => string): Item[] {
  const byKey = new Map<string, Item>();
  for (const item of items) if (!byKey.has(key(item))) byKey.set(key(item), item);
  return [...byKey.values()];
}

/** What hosts' directories list, without the registry each reads it from. */
export type PluginDirectory = Pick<PluginListingIndex, "plugins" | "categories" | "featured">;

/**
 * Several hosts' directories as one. A host can point at its own registry, so two can have different
 * plugins under one ID; the first host's stands for it, and installing checks each host's own.
 */
export function mergeDirectories(
  indexes: readonly PluginListingIndex[],
): PluginDirectory | undefined {
  if (indexes.length < 2) return indexes[0];
  return {
    plugins: firstByKey(
      indexes.flatMap((index) => index.plugins),
      (listing) => listing.id,
    ),
    categories: firstByKey(
      indexes.flatMap((index) => index.categories),
      (category) => category.slug,
    ),
    featured: [...new Set(indexes.flatMap((index) => index.featured))],
  };
}

/**
 * The directories to merge: those before the first that is still loading. A later one's copy of a
 * listing could still be replaced, and `directoryReader` does not know its host yet either.
 */
export function knownIndexes(directories: readonly HostDirectory[]): PluginListingIndex[] {
  const loading = directories.findIndex(({ pending }) => pending);
  const known = loading === -1 ? directories : directories.slice(0, loading);
  return known.flatMap(({ index }) => index ?? []);
}

/** The hosts whose directory could not be read, or could not be refreshed. */
export function directoryFailures(directories: readonly HostDirectory[]) {
  return directories.flatMap(({ serverId, error }) =>
    error === undefined ? [] : [{ serverId, error }],
  );
}

/**
 * The host to read a listing from: the one whose copy the merged directory shows. An installed
 * plugin prefers the host it is on, whose registry its page reads too. Undefined while an earlier
 * host may still turn out to list it, so the answer never changes.
 */
export function directoryReader(
  directories: readonly HostDirectory[],
  listingId: string,
  preferredHost?: string,
): ListingReader | undefined {
  const preferred = directories.filter(({ serverId }) => serverId === preferredHost);
  for (const { serverId, pending, index } of [...preferred, ...directories]) {
    if (pending) return undefined;
    const listing = index?.plugins.find(({ id }) => id === listingId);
    if (listing) return { serverId, listing, registry: index?.registry };
  }
  const [first] = directories;
  return first && { serverId: first.serverId, registry: first.index?.registry };
}
