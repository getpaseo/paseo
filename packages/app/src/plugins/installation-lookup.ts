import type { PluginCatalogStatus } from "./registry";
import type { InstalledPlugin } from "./types";

const CATALOG_TIMEOUT_MS = 8_000;

export interface PluginInstallationRegistry {
  getSnapshot(): readonly InstalledPlugin[];
  getCatalogStatus(serverId: string): PluginCatalogStatus;
  subscribe(listener: () => void): () => void;
}

export function findInstalledPlugin(
  registry: PluginInstallationRegistry,
  serverId: string,
  pluginId: string,
): InstalledPlugin | null {
  return (
    registry
      .getSnapshot()
      .find((plugin) => plugin.serverId === serverId && plugin.id === pluginId) ?? null
  );
}

export async function waitForPluginInstallation(
  registry: PluginInstallationRegistry,
  serverId: string,
  pluginId: string,
  timeoutMs = CATALOG_TIMEOUT_MS,
): Promise<InstalledPlugin | null> {
  const existing = findInstalledPlugin(registry, serverId, pluginId);
  if (existing) {
    return existing;
  }
  if (registry.getCatalogStatus(serverId) !== "loading" || timeoutMs <= 0) {
    return null;
  }

  let resolvePromise!: (plugin: InstalledPlugin | null) => void;
  const promise = new Promise<InstalledPlugin | null>((resolve) => {
    resolvePromise = resolve;
  });
  let settled = false;
  let unsubscribe = () => {};
  const finish = (plugin: InstalledPlugin | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    unsubscribe();
    resolvePromise(plugin);
  };
  const check = () => {
    const found = findInstalledPlugin(registry, serverId, pluginId);
    if (found) {
      finish(found);
      return;
    }
    if (registry.getCatalogStatus(serverId) !== "loading") {
      finish(null);
    }
  };
  const timer = setTimeout(() => {
    finish(findInstalledPlugin(registry, serverId, pluginId));
  }, timeoutMs);
  unsubscribe = registry.subscribe(check);
  check();
  return promise;
}
