import path from "node:path";
import pino from "pino";
import { DaemonConfigStore, type MutableDaemonConfig } from "../../daemon-config-store.js";
import { PluginService } from "../index.js";
import { createTestSessionHost } from "./test-session-host.js";

export type DirectoryPluginConfigs = NonNullable<MutableDaemonConfig["plugins"]>;

/**
 * Creates a DaemonConfigStore with plugin-test defaults in `home`.
 */
export function createPluginTestStore(
  home: string,
  plugins: DirectoryPluginConfigs = {},
): DaemonConfigStore {
  return new DaemonConfigStore(home, {
    mcp: { injectIntoAgents: true },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    pluginsEnabled: true,
    plugins,
  });
}

/**
 * Binds an in-memory Paseo session host responder onto `service` for plugin tests.
 */
export function bindTestSessionHost(service: PluginService): PluginService {
  const host = createTestSessionHost("0.4.0");
  service.bindPaseoSessionHost({
    ...host,
    attachPluginScopedSocket: (pluginId, _caller, socket) =>
      host.attachPluginSocket(pluginId, socket),
  });
  return service;
}

/**
 * Creates a PluginService over `store` that keeps its plugin data in `home`.
 */
export function createPluginTestServiceForStore({
  home,
  store,
  daemonVersion = "0.4.0",
  ...dependencies
}: Partial<ConstructorParameters<typeof PluginService>[3]> & {
  home: string;
  store: DaemonConfigStore;
  daemonVersion?: string;
}): PluginService {
  return new PluginService(pino({ level: "silent" }), store, daemonVersion, {
    dataDirectory: path.join(home, "plugin-data"),
    ...dependencies,
  });
}

/**
 * Creates a PluginService configured for directory plugins with a bound test session host.
 */
export function createPluginTestService(
  home: string,
  plugins: DirectoryPluginConfigs = {},
  dependencies: Partial<ConstructorParameters<typeof PluginService>[3]> = {},
): PluginService {
  const store = createPluginTestStore(home, plugins);
  return bindTestSessionHost(createPluginTestServiceForStore({ home, store, ...dependencies }));
}
