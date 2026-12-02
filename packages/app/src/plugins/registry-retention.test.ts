import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "vitest";
import type { createPluginClientRuntime } from "./client-runtime";
import { PluginRegistry } from "./registry";

setFlagsFromString("--expose_gc");
const collectGarbage: () => void = runInNewContext("gc");
setFlagsFromString("--no-expose_gc");

const audio = { play: async () => 0 };
const PLUGIN = {
  id: "deploys",
  requirements: { paseo: ">=0.8.0" },
  clientBundle: "(function() { return { default: function() { return function() {}; } }; })",
};

function hostClient(): DaemonClient {
  return { invokePluginRpc: async () => null } as unknown as DaemonClient;
}

function registry(): PluginRegistry {
  return new PluginRegistry({
    localeSource: { getLocale: () => "en", subscribe: () => () => {} },
    version: "0.8.0",
    createRuntime: () => ({}) as ReturnType<typeof createPluginClientRuntime>,
  });
}

/** Watches the installation's RPC closure, which every snapshot copy shares with the original. */
function watchInstallation(plugins: PluginRegistry): WeakRef<object> {
  const [installation] = plugins.getSnapshot();
  return new WeakRef(installation.invoke);
}

async function settleAndCollect(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await setImmediate();
    collectGarbage();
  }
}

test("a reconnect releases the installations it replaced", async () => {
  const plugins = registry();
  plugins.installCatalog("host", [PLUGIN], { client: hostClient(), audio });
  const replaced = watchInstallation(plugins);

  plugins.installCatalog("host", [PLUGIN], { client: hostClient(), audio });
  await settleAndCollect();

  expect(plugins.getSnapshot()).toHaveLength(1);
  expect(replaced.deref()).toBeUndefined();
});

test("a plugin reload releases the installation it replaced", async () => {
  const plugins = registry();
  const client = hostClient();
  plugins.installCatalog("host", [PLUGIN], { client, audio });
  const replaced = watchInstallation(plugins);

  plugins.installCatalog("host", [PLUGIN], { client, audio, replacePluginId: PLUGIN.id });
  await settleAndCollect();

  expect(plugins.getSnapshot()).toHaveLength(1);
  expect(replaced.deref()).toBeUndefined();
});
