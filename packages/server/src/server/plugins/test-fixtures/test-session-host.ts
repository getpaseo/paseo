import type { PluginPaseoSessionHost } from "../runtime.js";

/**
 * A Paseo session host that only greets: enough for a plugin's SDK client to
 * connect, which every plugin has to do before it counts as started.
 */
export function createTestSessionHost(daemonVersion: string): PluginPaseoSessionHost {
  const attachPluginSocket: PluginPaseoSessionHost["attachPluginSocket"] = async (
    _pluginId,
    socket,
  ) => {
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
              serverId: "plugin-test",
              hostname: "plugin-test",
              version: daemonVersion,
              features: {},
            },
          },
        }),
      );
    });
    return { closed };
  };
  return {
    describeHost: () => ({ id: "plugin-test", label: "plugin-test" }),
    sendPluginNotification: async () => ({ status: "delivered" }),
    getClientPresence: () => ({ userPresent: false, clients: [] }),
    attachPluginSocket,
  };
}
