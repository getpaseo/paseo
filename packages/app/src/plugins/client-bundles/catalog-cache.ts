import type { PluginCatalogEntry } from "@getpaseo/client/internal/daemon-client";
import type { HostPluginClientBundleStore, PluginCatalogMetadataEntry } from "./store";

/**
 * Rebuilds the last catalog from stored bundles and its metadata. A bundle that is missing or no
 * longer matches the recorded hash is dropped, so an offline catalog only ever points at code the
 * store verified.
 */
export async function loadCachedPluginCatalog(
  store: HostPluginClientBundleStore,
): Promise<PluginCatalogEntry[]> {
  const [bundles, metadata] = await Promise.all([store.load(), store.loadCatalogMetadata()]);
  if (!metadata?.length) return [];
  const byId = new Map(bundles.map((bundle) => [bundle.id, bundle]));
  return metadata.flatMap((entry) => {
    const bundle = byId.get(entry.id);
    if (!bundle || bundle.clientBundleHash !== entry.clientBundleHash) return [];
    return [{ ...entry, clientBundle: bundle.clientBundle }];
  });
}

export async function saveCachedPluginCatalog(
  store: HostPluginClientBundleStore,
  catalog: readonly PluginCatalogEntry[],
): Promise<void> {
  const entries: PluginCatalogMetadataEntry[] = catalog.map(
    ({ id, clientBundleHash, requirements }) => ({ id, clientBundleHash, requirements }),
  );
  await store.replaceCatalogMetadata(entries);
}
