import type {
  PluginCatalogEntry,
  PluginClientBundle,
  PluginClientBundleStore,
} from "@getpaseo/client/internal/daemon-client";
import { PluginRequirementsSchema } from "@getpaseo/protocol/plugin-config";
import { z } from "zod";

/** Each adapter is scoped to one host. Writes publish a complete file/record atomically. */
export interface PluginBundleFiles {
  list(): Promise<string[]>;
  read(name: string): Promise<string>;
  writeAtomic(name: string, contents: string): Promise<void>;
  remove(name: string): Promise<void>;
}

/** The catalog fields that stay useful without the bundle contents stored next to them. */
export type PluginCatalogMetadataEntry = Omit<PluginCatalogEntry, "clientBundle">;

/**
 * Bundle storage plus the metadata needed to restore the last catalog offline. A store without a
 * catalog is still enough to reuse bundles online; with one, the app can rebuild the installed
 * plugin surfaces before the host connects.
 */
export interface HostPluginClientBundleStore extends PluginClientBundleStore {
  loadCatalogMetadata(): Promise<PluginCatalogMetadataEntry[] | null>;
  replaceCatalogMetadata(entries: readonly PluginCatalogMetadataEntry[]): Promise<void>;
}

const CATALOG_FILE = "catalog.json";

const CachedPluginCatalogSchema = z.array(
  z.strictObject({
    id: z.string().min(1),
    clientBundleHash: z.string().regex(/^[a-f0-9]{64}$/),
    requirements: PluginRequirementsSchema.optional(),
  }),
);

export function createPluginClientBundleStore(
  files: PluginBundleFiles,
  sha256: (contents: string) => Promise<string>,
): HostPluginClientBundleStore {
  const verified = new Set<string>();
  const filename = (bundle: PluginClientBundle) =>
    `${encodeURIComponent(bundle.id)}.${bundle.clientBundleHash}.js`;
  return {
    sha256,
    async load() {
      const bundles: PluginClientBundle[] = [];
      for (const name of await files.list()) {
        try {
          const match = /^(.*)\.([a-f0-9]{64})\.js$/.exec(name);
          if (!match) continue;
          const id = decodeURIComponent(match[1]!);
          const clientBundleHash = match[2]!;
          const clientBundle = await files.read(name);
          if ((await sha256(clientBundle)) !== clientBundleHash) continue;
          verified.add(name);
          bundles.push({ id, clientBundleHash, clientBundle });
        } catch {
          // Missing, unreadable or corrupt files are cache misses, never executable code.
        }
      }
      return bundles;
    },
    async replace(bundles) {
      const retained = new Set<string>();
      for (const bundle of bundles) {
        const name = filename(bundle);
        retained.add(name);
        if (verified.has(name)) continue;
        await files.writeAtomic(name, bundle.clientBundle);
        verified.add(name);
      }
      for (const name of await files.list()) {
        if (retained.has(name) || name === CATALOG_FILE) continue;
        await files.remove(name);
        verified.delete(name);
      }
    },
    async loadCatalogMetadata() {
      try {
        const parsed = CachedPluginCatalogSchema.safeParse(
          JSON.parse(await files.read(CATALOG_FILE)),
        );
        // A corrupt catalog is a cache miss; the next online catalog replaces it.
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    async replaceCatalogMetadata(entries) {
      await files.writeAtomic(CATALOG_FILE, JSON.stringify(entries));
    },
  };
}
