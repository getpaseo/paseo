import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient } from "@tanstack/react-query";
import type { InstalledPlugin } from "@/plugins/types";
import { emptyPluginContributions } from "@/plugins/empty-contributions";

export function createInstalledPlugin(serverId: string): InstalledPlugin {
  return {
    ...emptyPluginContributions(),
    id: "dashboard",
    serverId,
    clientBundle: "",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: "plugin-markdown-test",
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => ({}),
    subscribe: () =>
      Object.assign(() => undefined, {
        ready: Promise.resolve(),
        release: () => Promise.resolve(),
      }),
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    cleanup: () => undefined,
  };
}

export async function disposeInstalledPlugin(plugin: InstalledPlugin): Promise<void> {
  plugin.lifetime.abort();
  try {
    await plugin.paseo.dispose();
  } finally {
    plugin.queryClient.clear();
  }
}
