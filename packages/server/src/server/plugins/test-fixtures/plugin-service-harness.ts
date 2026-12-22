import path from "node:path";
import pino from "pino";
import { DaemonConfigStore } from "../../daemon-config-store.js";
import { PluginService } from "../index.js";

export type DirectoryPluginConfigs = Record<
  string,
  { source: "directory"; path: string; enabled?: boolean }
>;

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
  const attachPluginSocket: Parameters<
    PluginService["bindPaseoSessionHost"]
  >[0]["attachPluginSocket"] = async (_pluginId, socket) => {
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.on("message", (data) => {
      if (typeof data !== "string") return;
      const message = JSON.parse(data);
      if (message.type !== "hello") return;
      socket.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "plugin-service-test",
              hostname: "plugin-service-test",
              version: "0.4.0",
              features: {},
            },
          },
        }),
      );
    });
    return { closed };
  };
  service.bindPaseoSessionHost({
    describeHost: () => ({ id: "plugin-service-test", label: "plugin-service-test" }),
    sendPluginNotification: () => ({ status: "delivered" }),
    attachPluginSocket,
    attachPluginScopedSocket: (pluginId, _caller, socket) => attachPluginSocket(pluginId, socket),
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
