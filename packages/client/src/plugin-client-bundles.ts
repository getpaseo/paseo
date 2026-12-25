import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { Logger } from "./daemon-client-core.js";

export interface PluginClientBundle {
  id: string;
  clientBundleHash: string;
  clientBundle: string;
}

/** Host-scoped storage. load must return only bundles whose contents have been verified. */
export interface PluginClientBundleStore {
  /** The platform's SHA-256, lowercase hex. load verifies with it and the client hashes with it. */
  sha256(contents: string): Promise<string>;
  load(): Promise<PluginClientBundle[]>;
  replace(bundles: PluginClientBundle[]): Promise<void>;
}

type CatalogResponseEntry = Extract<
  SessionOutboundMessage,
  { type: "plugin.catalog.get.response" }
>["payload"]["plugins"][number];

export type PluginCatalogEntry = Omit<CatalogResponseEntry, "clientBundle" | "clientBundleHash"> & {
  clientBundle: string;
  /** SHA-256 of `clientBundle` as computed by this client, never the host's declared value. */
  clientBundleHash: string;
};

interface RetainedBundle {
  clientBundle: string;
  clientBundleHash: string;
  // COMPAT(pluginCatalogBundleHash): introduced by PR #6732; remove after 2027-04-27 once the daemon
  // floor includes bundle hashes. Older hosts cannot leave a bundle out, so theirs are neither
  // advertised nor stored.
  hostSendsHash: boolean;
}

type Sha256 = PluginClientBundleStore["sha256"];

/** For clients with no bundle store; a store brings its platform's digest. */
async function webCryptoSha256(contents: string): Promise<string> {
  const data = new TextEncoder().encode(contents);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function reusableBundles(retained: Map<string, RetainedBundle>): PluginClientBundle[] {
  return [...retained]
    .filter(([, bundle]) => bundle.hostSendsHash)
    .map(([id, { clientBundle, clientBundleHash }]) => ({ id, clientBundleHash, clientBundle }));
}

async function identify(
  { clientBundle: sent, clientBundleHash: declared, ...plugin }: CatalogResponseEntry,
  previous: RetainedBundle | undefined,
  sha256: Sha256,
): Promise<{ entry: PluginCatalogEntry; retained: RetainedBundle }> {
  let clientBundle: string;
  let clientBundleHash: string;
  if (sent === undefined) {
    if (!previous || previous.clientBundleHash !== declared) {
      throw new Error(`Plugin catalog left out the client bundle for ${plugin.id}`);
    }
    ({ clientBundle, clientBundleHash } = previous);
  } else {
    clientBundle = sent;
    // A host resends unchanged contents when it cannot leave them out.
    clientBundleHash =
      previous?.clientBundle === sent ? previous.clientBundleHash : await sha256(sent);
  }
  return {
    entry: { ...plugin, clientBundle, clientBundleHash },
    retained: { clientBundle, clientBundleHash, hostSendsHash: declared !== undefined },
  };
}

/**
 * One client's plugin app code. A bundle is held, stored and advertised only under a SHA-256
 * computed from its contents. Contents unchanged since the previous catalog are not hashed again.
 */
export class PluginClientBundleCache {
  /** The last catalog's bundles by plugin id, so later catalogs can leave them out. */
  private retained = new Map<string, RetainedBundle>();
  private store: PluginClientBundleStore | undefined;
  private loaded: Promise<void> | undefined;
  private pendingWrite: PluginClientBundle[] | undefined;
  private writing = false;

  constructor(
    private readonly openStore: (() => PluginClientBundleStore) | undefined,
    private readonly logger: Pick<Logger, "warn">,
  ) {}

  /** Runs one catalog exchange, filling in the bundles the host left out of its reply. */
  async fetchCatalog(
    request: (
      cachedClientBundles: Array<{ id: string; clientBundleHash: string }>,
    ) => Promise<CatalogResponseEntry[]>,
  ): Promise<PluginCatalogEntry[]> {
    this.store ??= this.openStore?.();
    const store = this.store;
    if (store) {
      this.loaded ??= this.load(store);
      await this.loaded;
    }
    const cached = this.retained;
    const plugins = await request(
      reusableBundles(cached).map(({ id, clientBundleHash }) => ({ id, clientBundleHash })),
    );
    const sha256: Sha256 = store ? (contents) => store.sha256(contents) : webCryptoSha256;
    const identified = await Promise.all(
      plugins.map((plugin) => identify(plugin, cached.get(plugin.id), sha256)),
    );
    this.retained = new Map(identified.map(({ entry, retained }) => [entry.id, retained]));
    if (store) {
      this.pendingWrite = reusableBundles(this.retained);
      void this.persist(store);
    }
    return identified.map(({ entry }) => entry);
  }

  private async load(store: PluginClientBundleStore): Promise<void> {
    try {
      for (const { id, ...bundle } of await store.load()) {
        this.retained.set(id, { ...bundle, hostSendsHash: true });
      }
    } catch (error) {
      this.logger.warn({ err: error }, "Failed to load plugin client bundles");
    }
  }

  private async persist(store: PluginClientBundleStore): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.pendingWrite) {
        const bundles = this.pendingWrite;
        this.pendingWrite = undefined;
        try {
          await store.replace(bundles);
        } catch (error) {
          this.logger.warn({ err: error }, "Failed to persist plugin client bundles");
        }
      }
    } finally {
      this.writing = false;
    }
  }
}
