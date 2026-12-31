import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { loadCachedPluginCatalog, saveCachedPluginCatalog } from "./catalog-cache";
import { createPluginClientBundleStore, type PluginBundleFiles } from "./store";

const sha256 = async (contents: string) => createHash("sha256").update(contents).digest("hex");

class BundleFiles implements PluginBundleFiles {
  readonly contents = new Map<string, string>();
  async list() {
    return [...this.contents.keys()];
  }
  async read(name: string) {
    const contents = this.contents.get(name);
    if (contents === undefined) throw new Error("File disappeared");
    return contents;
  }
  async writeAtomic(name: string, contents: string) {
    this.contents.set(name, contents);
  }
  async remove(name: string) {
    this.contents.delete(name);
  }
}

async function entry(id: string, bundle: string, requirements?: { paseo?: string }) {
  return { id, clientBundle: bundle, clientBundleHash: await sha256(bundle), requirements };
}

test("restores the last verified catalog offline and keeps it across bundle pruning", async () => {
  const files = new BundleFiles();
  const store = createPluginClientBundleStore(files, sha256);
  const alpha = await entry("alpha", "alpha code", { paseo: ">=0.23.2" });
  const beta = await entry("beta", "beta code");
  await store.replace([alpha, beta]);
  await saveCachedPluginCatalog(store, [alpha, beta]);

  // A cold store rebuilds the catalog with requirements and verified bundle contents.
  const cold = createPluginClientBundleStore(files, sha256);
  expect(await loadCachedPluginCatalog(cold)).toEqual([alpha, beta]);

  // Pruning bundles for removed plugins also drops them from the restored catalog.
  await cold.replace([beta]);
  expect(await loadCachedPluginCatalog(cold)).toEqual([beta]);
});

test("drops catalog entries whose verified bundle is missing or changed", async () => {
  const files = new BundleFiles();
  const store = createPluginClientBundleStore(files, sha256);
  const alpha = await entry("alpha", "alpha code");
  const beta = await entry("beta", "beta code");
  await store.replace([alpha, beta]);
  await saveCachedPluginCatalog(store, [alpha, beta]);

  // Same-length tampering fails content verification.
  files.contents.set(`alpha.${alpha.clientBundleHash}.js`, "alpha CODE");
  // A stored bundle under another hash is not the code the catalog recorded.
  files.contents.delete(`beta.${beta.clientBundleHash}.js`);
  const other = await entry("beta", "other code");
  await files.writeAtomic(`beta.${other.clientBundleHash}.js`, other.clientBundle);
  expect(await loadCachedPluginCatalog(createPluginClientBundleStore(files, sha256))).toEqual([]);
});

test("an absent or corrupt catalog metadata file is a cache miss", async () => {
  const files = new BundleFiles();
  const store = createPluginClientBundleStore(files, sha256);
  expect(await store.loadCatalogMetadata()).toBeNull();
  files.contents.set("catalog.json", "{not json");
  expect(await store.loadCatalogMetadata()).toBeNull();
  files.contents.set("catalog.json", JSON.stringify([{ id: "alpha" }]));
  expect(await store.loadCatalogMetadata()).toBeNull();
});
