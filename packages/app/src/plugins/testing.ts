import appPackage from "../../package.json";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";

export interface TestPluginCatalogEntry {
  id: string;
  clientBundle: string;
  host?: string;
}

export interface InstalledTestPlugins {
  clear: () => void;
}

/**
 * Installs approved plugin bundles into the singleton client registry for tests
 * and returns a handle that removes every registered host on teardown.
 */
export function installTestPlugins(
  entries: readonly TestPluginCatalogEntry[],
  defaultHost = "test-host",
): InstalledTestPlugins {
  const byHost = new Map<string, TestPluginCatalogEntry[]>();
  for (const entry of entries) {
    const host = entry.host ?? defaultHost;
    const list = byHost.get(host) ?? [];
    list.push(entry);
    byHost.set(host, list);
  }
  const hosts: string[] = [];
  for (const [host, hostEntries] of byHost) {
    hosts.push(host);
    for (const entry of hostEntries) {
      pluginExecutionApprovals.setDecision(host, entry.id, "approved");
    }
    pluginRegistry.installCatalog(
      host,
      hostEntries.map((entry) => ({
        id: entry.id,
        clientBundle: entry.clientBundle,
        // The decision above covers whatever code is admitted first, so any stable value serves.
        clientBundleHash: entry.clientBundle,
        requirements: { paseo: `>=${appPackage.version}` },
      })),
      { audio: { play: async () => 0 } },
    );
  }
  return {
    clear: () => {
      for (const host of hosts) {
        pluginRegistry.removeHost(host);
        pluginExecutionApprovals.clearHost(host);
      }
    },
  };
}
